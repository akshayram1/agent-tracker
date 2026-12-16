// The ACP runner against a real hub and a fake ACP agent: start a session, hear its stop, send the next
// instruction, answer a permission request, and make sure the hooks stay silent for sessions the runner owns.
// usage: node test/acp.test.mjs <hub port>   (the hub must have token "tok" and dashboard password "pw")
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = process.argv[2];
const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
let failed = 0;
const check = (name, ok) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}`); if (!ok) failed = 1; };
const dash = (path, body) => fetch(BASE + path, { method: body ? 'POST' : 'GET', headers: { authorization: 'Basic ' + Buffer.from('x:pw').toString('base64'), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());
const mac = (path, body) => fetch(BASE + path, { method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer tok', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());
async function until(what, fn, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() > end) { console.log(`    (timed out waiting for: ${what})`); return null; } await sleep(250); }
}

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'acp-test-')));
const home = join(tmp, 'home'), proj = join(tmp, 'work', 'proj');
mkdirSync(home, { recursive: true }); mkdirSync(proj, { recursive: true });
writeFileSync(join(home, 'config'), `AGENT_CAL_URL=${BASE}\nAGENT_CAL_TOKEN=tok\nAGENT_CAL_MANAGER_ROOTS=${join(tmp, 'work')}\n`);
const runner = spawn(process.execPath, [join(HERE, '..', 'bin', 'acp-runner.mjs')], {
  env: { ...process.env, AGENT_CAL_HOME: home, AGENT_CAL_ACP_CLAUDE_BIN: join(HERE, 'fake-acp-agent.mjs'), AGENT_CAL_ACP_POLL_S: '2' }, stdio: ['ignore', 'pipe', 'pipe'] });
let rlog = ''; runner.stdout.on('data', (d) => { rlog += d; }); runner.stderr.on('data', (d) => { rlog += d; });

try {
  console.log('acp runner');
  check('the hub hears the runner is alive', await until('runner heartbeat', async () => (await dash('/api/manager/chat')).acpRunner === true));
  await dash('/api/manager/settings', { spawn: true });
  check('the folders the runner allows reach the hub', await until('roots', async () => (await dash('/api/manager')).macRoots?.includes(join(tmp, 'work'))));

  // the developer asks the manager for a goal; the manager starts a session
  await dash('/api/manager/chat', { text: 'build the thing in proj' });
  const c1 = await until('chat claim', async () => { const c = await mac('/api/manager/chat/claim'); return c.id ? c : null; });
  const a1 = await mac('/api/manager/chat/answer', { id: c1.id, reply: 'Starting it.', actions: [{ type: 'start_session', folder: proj, prompt: 'write the plan' }] });
  const launch = a1.results?.[0];
  check('the manager starts a session; with the runner up it goes over ACP, not a window', launch?.ok === true && /ACP/.test(launch.text));
  check('the terminal path does not take an ACP launch', (await mac('/api/manager/chat/claim')).launches?.length === 0);
  const started = await until('launch started', async () => { const l = (await dash('/api/manager/chat')).launches?.[0]; return l?.status === 'started' ? l : null; });
  check('the runner reports it started, with its note', started && /ACP/.test(started.note) && !/Terminal/.test(started.note));

  const session = started && await until('session bound', async () => (await dash('/api/manager/chat')).launches?.[0]?.session);
  check('its first event hands the session to the manager, with the goal', Boolean(session) && (await dash('/api/manager/sessions')).some((s) => s.id === session && s.managed === true));
  const report1 = await until('first report', async () => { const c = await mac('/api/manager/chat/claim'); return c.kind === 'session' ? c : null; });
  check('when its turn ends, its last message goes to the manager as a report', report1 && /did: write the plan/.test(report1.text) && report1.session === session);
  check('the report is the message after its last tool call (not the narration before)', report1 && !/looking around/.test(report1.text));
  const nId = session && session.split(':').slice(2).join(':');
  check('the runner marks the session so the Codex log sync skips it', existsSync(join(home, 'acp-sessions')) && readdirSync(join(home, 'acp-sessions')).length >= 1);

  // the manager's next instruction is a plain prompt over ACP
  const a2 = await mac('/api/manager/chat/answer', { id: report1.id, reply: 'Go on.', actions: [{ type: 'send', session, text: 'now add the tests' }] });
  check('the manager sends the next instruction', a2.results?.[0]?.ok === true);
  const report2 = await until('second report', async () => { const c = await mac('/api/manager/chat/claim'); return c.kind === 'session' ? c : null; });
  check('it arrives as the next prompt (no window, no Stop-hook wait) and its answer comes back', report2 && /did: .*now add the tests/.test(report2.text));
  const th = await dash(`/api/inbox/thread?session=${encodeURIComponent(session)}`);
  check('the instruction shows as delivered in the session thread', th.messages?.some((m) => m.role === 'user' && /now add the tests/.test(m.text) && m.status === 'delivered'));
  await mac('/api/manager/chat/answer', { id: report2.id, reply: 'Wait for the permission test.', actions: [] });

  // a permission request goes through the hub like a hook's, and waits for an answer
  await dash('/api/inbox/reply', { session, text: 'NEEDPERM:make frobnicate' });
  const ap = await until('approval', async () => (await dash('/api/approvals')).find((a) => /make frobnicate/.test(a.detail || '')));
  check('a permission request from the agent shows up for approval, as a Bash command', ap && ap.tool === 'Bash' && ap.session === session);
  const mid = await until('live draft', async () => { const t = await dash(`/api/inbox/thread?session=${encodeURIComponent(session)}&read=0`); return t.live ? t : null; });
  check('while it works, the reply so far streams to the open thread', mid && /About to run make frobnicate/.test(mid.live.text));
  if (ap) await dash('/api/approvals/decide', { id: ap.id, decision: 'allow' });
  const rep3 = await until('permission result', async () => { const c = await mac('/api/manager/chat/claim'); return c.kind === 'session' ? c : null; });
  check('approving it answers the agent with the allow option', rep3 && /permission was allow-once/.test(rep3.text));
  if (rep3) await mac('/api/manager/chat/answer', { id: rep3.id, reply: 'ok', actions: [] });
  const after = await dash(`/api/inbox/thread?session=${encodeURIComponent(session)}&read=0`);
  check('when the turn ends, the draft gives way to the finished reply', after.live == null && after.messages?.some((m) => m.role === 'agent' && /permission was allow-once/.test(m.text)));

  await dash('/api/inbox/reply', { session, text: 'NEEDPERM:make other' });
  const ap2 = await until('second approval', async () => (await dash('/api/approvals')).find((a) => /make other/.test(a.detail || '')));
  if (ap2) await dash('/api/approvals/decide', { id: ap2.id, decision: 'deny' });
  const rep4 = await until('denied result', async () => { const c = await mac('/api/manager/chat/claim'); return c.kind === 'session' ? c : null; });
  check('denying it answers the agent with the reject option', rep4 && /permission was reject/.test(rep4.text));
  if (rep4) await mac('/api/manager/chat/answer', { id: rep4.id, reply: 'ok', actions: [] });

  // the tracker saw the session like any other
  const st = (await dash('/api/sessions')).find?.((s) => s.id === session);
  check('the session is on the timeline as a Claude session in that folder', Boolean(st) && st.agent === 'claude' && st.cwd === proj);

  // a folder outside what the Mac allows is refused by the Mac itself even if the hub queued it
  const rootsBefore = (await dash('/api/manager')).macRoots;
  check('the hub itself refuses a folder outside the Mac\'s list', (await mac('/api/manager/chat/answer', { id: (await (async () => { await dash('/api/manager/chat', { text: 'x' }); return until('claim', async () => { const c = await mac('/api/manager/chat/claim'); return c.id ? c : null; }); })()).id, reply: 'r', actions: [{ type: 'start_session', folder: '/etc', prompt: 'x' }] })).results?.[0]?.ok === false && rootsBefore.length === 1);

  // a crash is reported as a stop, so the manager hears about it
  await dash('/api/inbox/reply', { session, text: 'CRASH now' });
  const crash = await until('crash report', async () => { const c = await mac('/api/manager/chat/claim'); return c.kind === 'session' ? c : null; });
  check('if the agent process dies, the manager hears it as a stop', crash && /exited unexpectedly/.test(crash.text));
} finally {
  runner.kill();
}
if (failed) console.log('--- runner log ---\n' + rlog.split('\n').slice(-30).join('\n'));
process.exit(failed);
