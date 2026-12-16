#!/usr/bin/env node
// Agent Tracker ACP runner: runs on your Mac and drives Claude Code / Codex headlessly over the Agent Client Protocol.
//
// What it replaces: opening a Terminal window for a session the manager starts, and the Stop-hook trick that slips the
// next instruction into a running window. Here the runner owns the agent process, so the manager's next instruction is
// simply the next `session/prompt`, and every permission request arrives as `session/request_permission`.
//
// It talks to the hub exactly like the hooks do (same /events payloads, same approvals API, same judge), so the dashboard,
// the rules, the goal and the journal need no changes. Sessions you start yourself in a terminal still use the hooks.
//
// Safety: it only starts a session in a folder inside AGENT_CAL_MANAGER_ROOTS (it checks itself, whatever the hub says),
// it passes your own login through (no API key is read or stored), and every permission request goes through the hub's
// rules / judge / you; with nobody answering, the request is refused.
import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { readFileSync, realpathSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { client, methods, ndJsonStream } from '@agentclientprotocol/sdk';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOME_DIR = process.env.AGENT_CAL_HOME || join(homedir(), '.agent-tracker');
const SCRIPT = process.env.AGENT_CAL_SCRIPT || join(HOME_DIR, 'agent-cal.sh');
const MARK_DIR = join(HOME_DIR, 'acp-sessions');       // codex-sync skips the sessions listed here (the runner reports them itself)

// ───────────── config: the same file the hooks use, environment wins ─────────────
function readConfig() {
  const out = {};
  try {
    for (const line of readFileSync(join(HOME_DIR, 'config'), 'utf8').split('\n')) {
      const m = /^\s*(?:export\s+)?(AGENT_CAL_[A-Z_]+)=(.*)$/.exec(line);
      if (m) out[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch { /* no config yet */ }
  for (const [k, v] of Object.entries(process.env)) if (k.startsWith('AGENT_CAL_') && v) out[k] = v;
  return out;
}
const cfg = readConfig();
const URL_ = (cfg.AGENT_CAL_URL || 'http://127.0.0.1:4577').replace(/\/+$/, '');
const TOKEN = cfg.AGENT_CAL_TOKEN || '';
const ROOTS = String(cfg.AGENT_CAL_MANAGER_ROOTS || '').split(':').map((r) => r.trim().replace(/^~/, homedir())).filter(Boolean)
  .map((r) => { try { return realpathSync(r); } catch { return null; } }).filter(Boolean);
const MANAGER_ON = cfg.AGENT_CAL_MANAGER === 'on';
const APPROVE_WAIT_S = Math.min(Math.max(Number(cfg.AGENT_CAL_ACP_APPROVE_WAIT) || 1800, 5), 6 * 3600);   // nobody answers in this time: refuse
const IDLE_MS = (Number(cfg.AGENT_CAL_ACP_IDLE_MIN) || 90) * 60_000;
const CLAIM_WAIT_S = Number(cfg.AGENT_CAL_ACP_POLL_S) || 15;
const ADAPTERS = {
  claude: cfg.AGENT_CAL_ACP_CLAUDE_BIN || join(HERE, 'node_modules', '.bin', 'claude-agent-acp'),
  codex: cfg.AGENT_CAL_ACP_CODEX_BIN || join(HERE, 'node_modules', '.bin', 'codex-acp'),
};

const log = (...a) => console.log(new Date().toISOString().slice(0, 19), ...a);
const clip = (s, n) => String(s ?? '').slice(0, n);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const redact = (s) => String(s ?? '')
  .replace(/(sk-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_.-]{10,}|Bearer +[A-Za-z0-9._~+/=-]{12,})/gi, '[redacted]')
  .replace(/((password|passwd|secret|token|api[_-]?key|authorization)["']?[=: ]+)[^ "']+/gi, '$1[redacted]');
const flat = (s, n) => redact(s).replace(/\s+/g, ' ').slice(0, n);

// ───────────── the hub ─────────────
async function hub(path, { method = 'GET', body, timeout = 15_000 } = {}) {
  const res = await fetch(URL_ + path, {
    method, signal: AbortSignal.timeout(timeout),
    headers: { authorization: `Bearer ${TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw Object.assign(new Error(`${method} ${path}: ${res.status}`), { status: res.status });
  return res.json();
}

/** One event, in the shape the hooks send. Never throws: a hub that is down must not stop the agent. */
async function report(s, hook, extra = {}) {
  const payload = { agent: s.agent, hook, session: s.id, cwd: s.cwd, tool: '', detail: '', message: '', prompt: '', ask: '', ts: Date.now(), ...extra };
  if (s.launch) payload.launch = String(s.launch);
  try { await hub('/events', { method: 'POST', body: payload, timeout: 8000 }); } catch (e) { log('event not delivered:', hook, e.message); }
}

// ───────────── what an ACP tool call is, in the words the rules know ─────────────
const KIND_TOOL = { execute: 'Bash', edit: 'Edit', delete: 'Edit', move: 'Edit', read: 'Read', fetch: 'WebFetch', search: 'Grep', think: 'Think' };
function describe(tc = {}) {
  const raw = tc.rawInput && typeof tc.rawInput === 'object' ? tc.rawInput : {};
  const cmd = Array.isArray(raw.command) ? raw.command.join(' ') : raw.command;
  const detail = cmd || raw.file_path || raw.path || raw.url || raw.pattern || (tc.locations && tc.locations[0]?.path) || tc.title || '';
  return { tool: KIND_TOOL[tc.kind] || (tc.kind ? String(tc.kind) : 'Tool'), detail: String(detail) };
}

// ───────────── sessions ─────────────
const sessions = new Map();   // native session id -> { id, agent, cwd, launch, conn, child, queue, busy, lastUsed, text, ... }

function childEnv(launchId) {
  const env = { ...process.env, AGENT_CAL_ACP: '1' };
  delete env.CLAUDECODE; delete env.CLAUDE_CODE_ENTRYPOINT; delete env.AGENT_CAL_MANAGER_RUN;
  if (launchId) env.AGENT_CAL_LAUNCH_ID = String(launchId); else delete env.AGENT_CAL_LAUNCH_ID;
  const extra = [join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
  env.PATH = [...new Set([...(env.PATH || '').split(':').filter(Boolean), ...extra])].join(':');
  return env;
}

function insideRoots(dir) {
  let real; try { real = realpathSync(dir); } catch { return null; }
  return ROOTS.some((r) => real === r || real.startsWith(r + '/')) ? real : null;
}

/** Starts the adapter and the ACP connection. `how` is 'new' (a fresh session) or { resume: id }. */
async function open(agent, cwd, launchId, how = 'new') {
  const bin = ADAPTERS[agent];
  if (!bin || !existsSync(bin)) throw new Error(`the ${agent} ACP adapter is not installed (run: agent-cal.sh enable-acp)`);
  const child = spawn(bin, [], { cwd, env: childEnv(launchId), stdio: ['pipe', 'pipe', 'ignore'] });
  const s = { id: '', agent, cwd, launch: launchId || null, child, conn: null, queue: [], busy: false, lastUsed: Date.now(), text: '', last: '', closed: false, tools: 0 };
  child.on('error', (e) => log(agent, 'adapter error:', e.message));
  child.on('exit', (code, sig) => { s.closed = true; if (s.id) onExit(s, code, sig); });
  const app = client({ name: 'agent-tracker-runner' })
    .onRequest(methods.client.session.requestPermission, ({ params }) => permission(s, params))
    .onNotification(methods.client.session.update, ({ params }) => update(s, params.update));
  s.conn = app.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
  const ctx = s.conn.agent;
  try {
    const init = await ctx.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} });
    s.canResume = Boolean(init.agentCapabilities?.sessionCapabilities?.resume);
    s.canLoad = Boolean(init.agentCapabilities?.loadSession);
    if (how === 'new') {
      const r = await ctx.request(methods.agent.session.new, { cwd, mcpServers: [] });
      s.id = r.sessionId;
      if (agent === 'claude' && r.modes?.availableModes?.some((m) => m.id === 'default') && r.modes.currentModeId !== 'default') {
        await ctx.request(methods.agent.session.setMode, { sessionId: s.id, modeId: 'default' }).catch(() => {});
      }
    } else {
      s.id = how.resume;
      if (s.canResume) await ctx.request(methods.agent.session.resume, { sessionId: s.id, cwd, mcpServers: [] });
      else if (s.canLoad) await ctx.request(methods.agent.session.load, { sessionId: s.id, cwd, mcpServers: [] });
      else throw new Error('this adapter cannot reopen a session');
    }
  } catch (e) { s.closed = true; child.kill(); throw e; }
  sessions.set(s.id, s);
  try { mkdirSync(MARK_DIR, { recursive: true }); writeFileSync(join(MARK_DIR, s.id.replace(/[^A-Za-z0-9_-]/g, '_')), String(Date.now())); } catch { /* best effort */ }
  return s;
}

function onExit(s, code, sig) {
  sessions.delete(s.id);
  log(s.agent, s.id, 'adapter exited', code ?? sig);
  if (s.ending) return;   // we closed it ourselves
  // a crash while it was working looks like a stop, so the manager (if it runs this session) hears about it
  report(s, 'Stop', { final: `The ${s.agent} process exited unexpectedly${code != null ? ` (code ${code})` : ''}. Nothing more can be sent to this session.`, message: 'adapter exited' });
}

async function close(s, why) {
  s.ending = true;
  try { await s.conn?.agent.request(methods.agent.session.close, { sessionId: s.id }).catch(() => {}); } catch { /* ignore */ }
  s.child.kill();
  sessions.delete(s.id);
  await report(s, 'SessionEnd', { message: why });
}

// ───────────── what the agent does ─────────────
// The reply as it is written goes to the hub word by word, batched: at most one small request per LIVE_EVERY_MS per session.
const LIVE_EVERY_MS = Number(cfg.AGENT_CAL_ACP_LIVE_MS) || 1200;
const STREAM = cfg.AGENT_CAL_STREAM !== '0' && (cfg.AGENT_CAL_SEND_OUTPUT ?? '1') === '1';
function pushLive(s, soon = false) {
  if (!STREAM || s.liveTimer) return;
  const wait = soon ? 0 : Math.max(0, LIVE_EVERY_MS - (Date.now() - (s.liveAt || 0)));
  s.liveTimer = setTimeout(async () => {
    s.liveTimer = null; s.liveAt = Date.now();
    const text = clip(redact(s.draft || ''), 100000).slice(-4000);
    if (!text.trim() && !s.liveTool) return;
    try { await hub('/api/live', { method: 'POST', body: { agent: s.agent, session: s.id, text, tool: s.liveTool || '' }, timeout: 5000 }); } catch { /* the final reply still arrives */ }
  }, wait);
}

function update(s, u) {
  s.lastUsed = Date.now();
  if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
    s.text += u.content.text;
    s.draft = (s.draft || '') + u.content.text;
    pushLive(s);
  } else if (u.sessionUpdate === 'tool_call') {
    if (s.text.trim()) { s.last = s.text; s.text = ''; }      // the final message is what it says after its last tool call
    s.tools++;
    const d = describe(u);
    if (s.draft && !s.draft.endsWith('\n\n')) s.draft += '\n\n';
    s.liveTool = flat(`${d.tool}: ${d.detail}`, 160);
    pushLive(s, true);
    report(s, 'PreToolUse', { tool: d.tool, detail: flat(d.detail, 140) });
  }
}

async function permission(s, params) {
  s.lastUsed = Date.now();
  const d = describe(params.toolCall);
  const opts = params.options || [];
  const pick = (kind) => opts.find((o) => o.kind === kind);
  const answer = (o) => (o ? { outcome: { outcome: 'selected', optionId: o.optionId } } : { outcome: { outcome: 'cancelled' } });
  const allow = pick('allow_once') || pick('allow_always'), reject = pick('reject_once') || pick('reject_always');
  const body = { agent: s.agent, session: s.id, tool: d.tool, detail: clip(redact(d.detail), 1200) };
  let r;
  try { r = await hub('/api/approvals/request', { method: 'POST', body }); } catch (e) {
    log('approval request failed, refusing:', e.message);
    return answer(reject);
  }
  const id = r.id;
  if (!id) return answer(reject);
  // the rules could not settle it and you chose a Claude judge: ask it in the background while you can answer too
  if (MANAGER_ON && r.judge && existsSync(SCRIPT)) {
    spawn('bash', [SCRIPT, 'judge-approval', String(id), JSON.stringify(r), JSON.stringify(body)], { detached: true, stdio: 'ignore', env: { ...process.env } }).unref();
  }
  const end = Date.now() + APPROVE_WAIT_S * 1000;
  let st = r.status;
  while (!s.closed) {
    if (st === 'allowed') { hub('/api/approvals/finish', { method: 'POST', body: { id, status: 'used' } }).catch(() => {}); return answer(allow); }
    if (st === 'denied') { hub('/api/approvals/finish', { method: 'POST', body: { id, status: 'used' } }).catch(() => {}); return answer(reject); }
    if (st === 'used' || st === 'expired' || Date.now() >= end) break;
    const left = Math.max(1, Math.min(20, Math.ceil((end - Date.now()) / 1000)));
    try { st = (await hub(`/api/approvals/status/${id}?wait=${left}`, { timeout: (left + 8) * 1000 })).status; } catch { await sleep(1500); }
  }
  hub('/api/approvals/finish', { method: 'POST', body: { id, status: 'expired' } }).catch(() => {});
  return answer(reject);
}

/** One turn: the instruction goes in as a prompt, the agent's last message comes back as the "stop" the manager reads. */
async function turn(s, text, ackId) {
  s.busy = true; s.text = ''; s.last = ''; s.tools = 0; s.lastUsed = Date.now(); s.draft = ''; s.liveTool = '';
  await report(s, 'UserPromptSubmit', { prompt: flat(text, 100), ask: clip(redact(text), 4000) });
  if (ackId) hub('/api/replies/ack', { method: 'POST', body: { id: ackId, ok: true, note: 'sent over ACP' } }).catch(() => {});
  let stop = 'end_turn';
  try {
    const r = await s.conn.agent.request(methods.agent.session.prompt, { sessionId: s.id, prompt: [{ type: 'text', text }] });
    stop = r.stopReason || 'end_turn';
  } catch (e) { stop = `error: ${clip(e.message, 120)}`; }
  s.busy = false; s.lastUsed = Date.now();
  clearTimeout(s.liveTimer); s.liveTimer = null;     // the Stop report below ends the draft on the hub
  if (stop.startsWith('error:')) {          // if the process died, its exit says so once, clearly: do not also report a vague error
    await sleep(400);
    if (s.closed) return;
  }
  const final = (s.text.trim() || s.last.trim() || (stop === 'end_turn' ? '(it finished without saying anything)' : '')) + (stop !== 'end_turn' ? `\n[stopped: ${stop}]` : '');
  await report(s, 'Stop', { final: clip(redact(final), 4000), message: flat(final, 200) });
  if (final && MANAGER_ON && existsSync(SCRIPT)) {      // a goal session reports to the manager now, not at the next 15 s tick
    spawn('bash', [SCRIPT, 'manager-chat'], { detached: true, stdio: 'ignore', env: { ...process.env } }).unref();
  }
}

function pump(s) {
  if (s.busy || s.pumping) return;
  s.pumping = true;
  (async () => {
    while (s.queue.length && !s.closed) { const job = s.queue.shift(); await turn(s, job.text, job.ack); }
    s.pumping = false;
  })().catch((e) => { s.pumping = false; log('turn failed:', e.message); });
}

// ───────────── work from the hub ─────────────
async function startLaunch(l) {
  const done = (ok, note) => hub('/api/manager/launch/done', { method: 'POST', body: { id: l.id, ok, note } }).catch((e) => log('launch/done failed:', e.message));
  if (!ROOTS.length) return done(false, 'this Mac allows no folders yet (AGENT_CAL_MANAGER_ROOTS)');
  const real = insideRoots(l.folder);
  if (!real) return done(false, `${l.folder} is not inside a folder this Mac allows`);
  if (!ADAPTERS[l.agent]) return done(false, `unknown agent ${l.agent}`);
  try {
    const s = await open(l.agent, real, l.id);
    // the first event names the launch: that is what hands the session to the manager
    await report(s, 'SessionStart');
    await done(true, `started ${l.agent} over ACP in ${real} (no window)`);
    s.queue.push({ text: `[Started by your Agent Tracker manager] ${l.prompt}` });
    pump(s);
    log('started', l.agent, s.id, 'in', real);
  } catch (e) { await done(false, `could not start ${l.agent} over ACP: ${clip(e.message, 160)}`); }
}

async function deliver(p) {
  let s = sessions.get(p.session);
  const ack = (ok, note, release = false) => hub('/api/replies/ack', { method: 'POST', body: { id: p.id, ok, note, release } }).catch(() => {});
  if (!s || s.closed) {
    const real = p.cwd && insideRoots(p.cwd);
    if (!real || !ADAPTERS[p.agent]) return ack(false, 'that session is not running on this Mac any more');
    try { s = await open(p.agent, real, null, { resume: p.session }); await report(s, 'SessionStart'); log('reopened', p.agent, s.id); }
    catch (e) { return ack(false, `could not reopen the session: ${clip(e.message, 160)}`); }
  }
  s.queue.push({ text: p.text, ack: p.id });
  pump(s);
}

async function reap() {
  const now = Date.now();
  for (const s of [...sessions.values()]) {
    if (!s.busy && !s.queue.length && now - s.lastUsed > IDLE_MS) { log('closing idle session', s.id); await close(s, 'idle for a long time'); }
  }
}

let stopping = false;
async function main() {
  if (!TOKEN) { log('no AGENT_CAL_TOKEN in', join(HOME_DIR, 'config')); process.exit(1); }
  log(`ACP runner for ${URL_}; folders: ${ROOTS.join(', ') || '(none: it will not start sessions)'}`);
  const q = `roots=${encodeURIComponent(JSON.stringify(ROOTS))}`;
  let fails = 0;
  while (!stopping) {
    try {
      const r = await hub(`/api/acp/claim?wait=${CLAIM_WAIT_S}&${q}`, { timeout: (CLAIM_WAIT_S + 15) * 1000 });
      fails = 0;
      for (const l of r.launches || []) startLaunch(l);
      for (const p of r.prompts || []) deliver(p);
      await reap();
    } catch (e) {
      if (!(fails++ % 10)) log('hub not reachable:', e.message);
      await sleep(Math.min(2000 * fails, 20_000));
    }
  }
}

async function shutdown() {
  stopping = true;
  for (const s of [...sessions.values()]) { s.ending = true; s.child.kill(); }
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('unhandledRejection', (e) => log('unhandled:', e?.message || e));
main();
