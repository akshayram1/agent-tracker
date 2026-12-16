// Request handler shared by the local server (server.mjs) and the Vercel function (api/index.mjs).
import { readFile } from 'node:fs/promises';
import { extname, join, dirname, normalize as normPath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac } from 'node:crypto';
import { openDb } from './db.mjs';
import { Tracker } from './tracker.mjs';
import { Inbox } from './inbox.mjs';
import { Approvals } from './approvals.mjs';
import { Manager } from './manager.mjs';
import { ManagerChat } from './chat.mjs';
import { CLASSES } from './policy.mjs';
import { Users, OWNER_ID, sha256, safeEqual } from './users.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const webDir = join(root, 'web');
const installer = join(root, 'bin', 'agent-cal.sh');
const acpRunner = join(root, 'bin', 'acp-runner.mjs');
const MAX_BODY = 256 * 1024;       // a batch of up to 200 events (codex-sync) fits; single events are tiny
const SESSION_MS = 30 * 24 * 3600 * 1000;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
};

const env = () => ({
  databaseUrl: process.env.DATABASE_URL || '',
  pgliteDir: process.env.AGENT_TRACKER_DB_DIR || join(root, 'data', 'pglite'),
  ownerToken: process.env.AGENT_TRACKER_TOKEN || '',        // owner's hook token (Bearer)
  ownerPassword: process.env.AGENT_TRACKER_PASSWORD || '',  // owner's dashboard password
  ownerName: process.env.AGENT_TRACKER_OWNER_NAME || 'Admin',
  secret: process.env.AGENT_TRACKER_SECRET || '',           // cookie signing key
  hosted: Boolean(process.env.VERCEL) || process.env.AGENT_TRACKER_HOSTED === '1',
});

const err = (status, message) => Object.assign(new Error(message), { status });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const escHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const loginPage = (error = '') => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agent Tracker · Sign in</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Libre+Caslon+Display&family=Libre+Caslon+Text:wght@400;700&display=swap">
<style>
  @font-face { font-family: "Departure Mono"; font-display: swap;
    src: url("https://cdn.jsdelivr.net/gh/rektdeckard/departure-mono@1.500/public/assets/DepartureMono-Regular.woff2") format("woff2"); }
  :root { color-scheme: light; --bg:#ECE5D3; --panel:#E5DECB; --line:#CFC6B0; --line-2:#B3AB97; --ink:#1B1A17; --muted:#5E584C; --signal:#B8322A; }
  @media (prefers-color-scheme: dark) { :root { color-scheme: dark; --bg:#1B1A17; --panel:#25231F; --line:#3A362F; --line-2:#514C42; --ink:#ECE5D3; --muted:#A39B87; --signal:#C4352D; } }
  * { box-sizing: border-box; }
  html { background: var(--bg); }
  body { margin:0; min-height:100vh; display:grid; place-items:center; padding:16px; color:var(--ink); background:var(--bg);
    font:15px/1.42 "Libre Caslon Text", Georgia, serif; -webkit-font-smoothing:antialiased; }
  .card { width:100%; max-width:380px; background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:30px 28px; }
  .lockup { display:flex; align-items:center; gap:9px; margin-bottom:10px; }
  .lockup svg { width:20px; height:20px; } .ink { fill:var(--ink); } .madder { fill:var(--signal); }
  h1 { margin:0; font:400 30px/1 "Libre Caslon Display", "Libre Caslon Text", Georgia, serif; } p { margin:0 0 22px; color:var(--muted); }
  input[type=password] { width:100%; padding:12px 14px; font:inherit; color:var(--ink); background:var(--bg);
    border:1px solid var(--line-2); border-radius:4px; letter-spacing:.04em; }
  input[type=password]:focus { outline:2px solid var(--signal); outline-offset:1px; }
  button { margin-top:12px; width:100%; padding:12px; font:inherit; color:var(--bg); background:var(--ink); border:0; border-radius:4px; cursor:pointer; }
  button:hover { background:color-mix(in srgb, var(--ink) 86%, var(--bg)); }
  .err { color:var(--signal); font:11px/1.4 "Departure Mono", ui-monospace, monospace; margin:10px 0 0; }
  .foot { margin-top:18px; font:11px/1.4 "Departure Mono", ui-monospace, monospace; color:var(--muted); text-align:center; }
  .sr { position:absolute; left:-9999px; }
</style></head>
<body>
<form class="card" method="post" action="/login">
  <div class="lockup"><svg viewBox="0 0 18 18" aria-hidden="true"><rect class="ink" x="0" y="2" width="9" height="3"/><rect class="ink" x="4" y="7.5" width="12" height="3"/><rect class="ink" x="2" y="13" width="6" height="3"/><rect class="madder" x="12" y="12" width="5" height="5"/></svg>
  <h1>Agent Tracker</h1></div>
  <p>See what Claude Code, Cursor and Codex are doing, and when they need you.</p>
  <input class="sr" type="text" name="username" value="agent-tracker" autocomplete="username" tabindex="-1" aria-hidden="true">
  <input type="password" name="password" placeholder="Your access password" autocomplete="current-password" autofocus required>
  ${error ? `<div class="err" role="alert">${escHtml(error)}</div>` : ''}
  <button type="submit">Sign in</button>
  <div class="foot">No password? Ask the person who invited you.</div>
</form>
</body></html>`;

function send(res, status, body, headers = {}) {
  const isObj = typeof body === 'object' && body !== null && !Buffer.isBuffer(body);
  res.writeHead(status, {
    'content-type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(isObj ? JSON.stringify(body) : body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    // Vercel may have parsed the body already
    if (req.body !== undefined && req.body !== null) {
      const raw = typeof req.body === 'string' ? req.body : Buffer.isBuffer(req.body) ? req.body.toString('utf8') : JSON.stringify(req.body);
      return raw.length > MAX_BODY ? reject(err(413, 'payload too large')) : resolve(raw);
    }
    let size = 0, tooBig = false; const chunks = [];
    req.on('data', (c) => {
      if (tooBig) return;                       // keep draining so the 413 can be delivered
      size += c.length;
      if (size > MAX_BODY) { tooBig = true; chunks.length = 0; return; }
      chunks.push(c);
    });
    req.on('end', () => (tooBig ? reject(err(413, 'payload too large')) : resolve(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', reject);
  });
}

async function readJson(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  try { return JSON.parse(await readBody(req) || '{}'); } catch (e) { throw e.status ? e : err(400, 'invalid json'); }
}

export function createApp() {
  const cfg = env();
  const secret = cfg.secret || sha256(`agent-tracker-cookie:${cfg.ownerPassword || 'local-dev'}`);
  const devOpen = !cfg.hosted && !cfg.ownerPassword;        // local run without a password: no login

  let ready;
  const services = () => (ready ??= openDb({ url: cfg.databaseUrl, dir: cfg.pgliteDir })
    .then(async (db) => {
      const users = new Users(db, cfg);
      await users.ensureOwner();
      const manager = new Manager(db);
      const tracker = new Tracker(db), approvals = new Approvals(db, manager), inbox = new Inbox(db);
      return { tracker, users, inbox, approvals, manager, chat: new ManagerChat(db, manager, approvals, tracker, inbox) };
    })
    .catch((e) => { ready = undefined; throw e; }));

  // Signed, expiring cookie: "<uid>.<expiry-ms>.<hmac>".
  const sign = (v) => createHmac('sha256', secret).update(v).digest('base64url');
  const makeCookie = (uid) => { const v = `${uid}.${Date.now() + SESSION_MS}`; return `${v}.${sign(v)}`; };
  const setCookie = (req, value, maxAgeS) => {
    const secure = cfg.hosted || req.headers['x-forwarded-proto'] === 'https';
    return `at_session=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}${secure ? '; Secure' : ''}`;
  };
  const cookieUid = (req) => {
    const m = /(?:^|;\s*)at_session=([^;]+)/.exec(req.headers.cookie || '');
    if (!m) return null;
    const parts = m[1].split('.');
    if (parts.length !== 3) return null;
    const [uid, exp, sig] = parts;
    return Number(exp) > Date.now() && safeEqual(sig, sign(`${uid}.${exp}`)) ? uid : null;
  };

  /** The signed-in person for dashboard requests (cookie, or Basic auth for scripts). */
  async function viewer(req, users) {
    if (devOpen) return users.get(OWNER_ID);
    const uid = cookieUid(req);
    if (uid) return users.get(uid);                          // null once the account is deleted
    const m = /^Basic\s+(.+)$/i.exec(req.headers.authorization || '');
    if (m) return users.byPassword(Buffer.from(m[1], 'base64').toString('utf8').split(':').slice(1).join(':'));
    return null;
  }
  /** The account that owns a hook token. */
  async function tokenUser(req, users) {
    const tok = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!tok && devOpen) return users.get(OWNER_ID);
    return users.byToken(tok);
  }

  const origin = (req) => `${req.headers['x-forwarded-proto'] || (cfg.hosted ? 'https' : 'http')}://${req.headers.host}`;
  const html = (res, status, body, headers = {}) => send(res, status, body, { 'content-type': TYPES['.html'], ...headers });

  async function serveStatic(res, urlPath) {
    const file = normPath(join(webDir, urlPath === '/' ? '/index.html' : urlPath));
    if (!file.startsWith(webDir)) return send(res, 403, 'forbidden');
    try {
      send(res, 200, await readFile(file), { 'content-type': TYPES[extname(file)] || 'application/octet-stream' });
    } catch { send(res, 404, 'not found'); }
  }

  return async function handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    try {
      if (req.method === 'GET' && path === '/healthz') return send(res, 200, { ok: true });

      // the installer has no secrets; the token is passed on the command line
      if (req.method === 'GET' && path === '/install.sh') {
        return send(res, 200, await readFile(installer), { 'content-type': 'text/x-shellscript; charset=utf-8' });
      }

      if (req.method === 'GET' && path === '/acp-runner.mjs') {
        return send(res, 200, await readFile(acpRunner), { 'content-type': 'text/javascript; charset=utf-8' });
      }

      if (cfg.hosted && !cfg.ownerPassword) return send(res, 503, 'Set AGENT_TRACKER_PASSWORD to enable the dashboard.');
      const { tracker, users, inbox, approvals, manager, chat } = await services();

      if (req.method === 'POST' && path === '/events') {
        const who = await tokenUser(req, users);
        if (!who) return send(res, 401, { error: 'bad token' });
        let payload;
        try { payload = JSON.parse(await readBody(req)); } catch (e) {
          return send(res, e.status || 400, { error: e.status ? e.message : 'invalid json' });
        }
        if (!payload || typeof payload !== 'object') return send(res, 400, { error: 'invalid json' });
        if (Array.isArray(payload)) {        // codex-sync sends its backlog in batches, oldest first
          if (payload.length > 200) return send(res, 400, { error: 'batch too large (max 200)' });
          let n = 0;
          for (const p of payload) if (p && typeof p === 'object') { await tracker.ingest(p, who.id, Date.now(), { raw: false }); n++; }
          return send(res, 202, { ok: true, n });
        }
        const session = await tracker.ingest(payload, who.id);
        // a session the manager started: its hooks carry the launch id, which hands the session to the manager
        if (session && payload.launch && /^\d+$/.test(String(payload.launch))) await chat.bindLaunch(who.id, Number(payload.launch), session);
        // autopilot: a session the manager started has stopped, so its report goes to the manager for the next step
        let manager = false;
        if (session && payload.final && /^stop$/i.test(String(payload.hook || ''))) manager = await chat.sessionStopped(who.id, session, payload.final);
        return send(res, 202, { ok: true, session, ...(manager ? { manager: true } : {}) });
      }

      if (path === '/login' && (req.method === 'GET' || req.method === 'POST')) {
        if (devOpen) return send(res, 303, '', { location: '/' });
        if (req.method === 'GET') return html(res, 200, loginPage());
        let form;
        try {
          // Vercel pre-parses form bodies into an object; the local server hands us the raw stream
          form = req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)
            ? new URLSearchParams(req.body) : new URLSearchParams(await readBody(req));
        } catch (e) { return send(res, e.status || 400, 'bad request'); }
        const who = await users.byPassword((form.get('password') || '').trim());
        if (who) return send(res, 303, '', { location: '/', 'set-cookie': setCookie(req, makeCookie(who.id), SESSION_MS / 1000) });
        await sleep(600);                                        // slow down guessing
        return html(res, 401, loginPage('That password did not work. Check it and try again.'));
      }
      if (path === '/logout') return send(res, 303, '', { location: '/login', 'set-cookie': setCookie(req, '', 0) });

      // your Mac asks for replies to deliver and reports how it went (Bearer token, not the dashboard cookie)
      if (path === '/api/replies/pending' && req.method === 'GET') {
        const who = await tokenUser(req, users);
        if (!who) return send(res, 401, { error: 'bad token' });
        return send(res, 200, await inbox.claim(who.id));
      }
      if (path === '/api/replies/live' && req.method === 'GET') {
        const who = await tokenUser(req, users);
        if (!who) return send(res, 401, { error: 'bad token' });
        const agent = url.searchParams.get('agent') || '', native = url.searchParams.get('session') || '';
        const sid = `${who.id}:${agent}:${native}`;
        const r = await inbox.liveClaim(who.id, sid);
        // a window the manager is driving waits while the manager is still deciding what to tell it next
        return send(res, 200, r.id ? r : { ...r, managerBusy: await chat.reportPending(who.id, sid), goalActive: await chat.goalActive(who.id, sid) });
      }
      // your Mac (watcher or ACP runner, Bearer): the reply a session is writing right now
      if (path === '/api/live' && req.method === 'POST') {
        const who = await tokenUser(req, users);
        if (!who) return send(res, 401, { error: 'bad token' });
        const b = await readJson(req);
        const agent = String(b.agent || ''), native = String(b.session || '');
        if (!/^[a-z]{2,12}$/.test(agent) || !native || native.length > 200) return send(res, 400, { error: 'agent and session are required' });
        return send(res, 200, await inbox.setLive(who.id, `${who.id}:${agent}:${native}`, b));
      }
      // the agent's PermissionRequest hook (Bearer): file a request, poll for your answer, report how it ended
      if (path === '/api/approvals/request' && req.method === 'POST') {
        const who = await tokenUser(req, users);
        if (!who) return send(res, 401, { error: 'bad token' });
        return send(res, 200, await approvals.request(who.id, await readJson(req)));
      }
      if (path.startsWith('/api/approvals/status/') && req.method === 'GET') {
        const who = await tokenUser(req, users);
        if (!who) return send(res, 401, { error: 'bad token' });
        const id = Number(path.split('/').pop()), wait = Number(url.searchParams.get('wait')) || 0;
        return send(res, 200, wait ? await approvals.waitStatus(who.id, id, wait * 1000) : await approvals.status(who.id, id));
      }
      if (path === '/api/approvals/judge' && req.method === 'POST') {
        const who = await tokenUser(req, users);
        if (!who) return send(res, 401, { error: 'bad token' });
        const { id, decision, reason } = await readJson(req);
        return send(res, 200, await approvals.judge(who.id, Number(id), String(decision || ''), reason));
      }
      // your Mac's manager chat runner (Bearer): next message to answer, and the answer
      if (path === '/api/manager/chat/claim' && req.method === 'GET') {
        const who = await tokenUser(req, users);
        if (!who) return send(res, 401, { error: 'bad token' });
        let roots = null;
        try { roots = url.searchParams.has('roots') ? JSON.parse(url.searchParams.get('roots')) : null; } catch { /* ignore */ }
        return send(res, 200, await chat.claim(who.id, roots));
      }
      // the ACP runner on your Mac (Bearer): sessions to start and instructions to deliver, held open a few seconds
      if (path === '/api/acp/claim' && req.method === 'GET') {
        const who = await tokenUser(req, users);
        if (!who) return send(res, 401, { error: 'bad token' });
        let roots = null;
        try { roots = url.searchParams.has('roots') ? JSON.parse(url.searchParams.get('roots')) : null; } catch { /* ignore */ }
        return send(res, 200, await chat.acpClaim(who.id, { roots, wait: Number(url.searchParams.get('wait')) || 0 }));
      }
      if (path === '/api/manager/launch/done' && req.method === 'POST') {
        const who = await tokenUser(req, users);
        if (!who) return send(res, 401, { error: 'bad token' });
        const { id, ok, note } = await readJson(req);
        await chat.launchDone(who.id, Number(id), Boolean(ok), note);
        return send(res, 200, { ok: true });
      }
      if (path === '/api/manager/chat/answer' && req.method === 'POST') {
        const who = await tokenUser(req, users);
        if (!who) return send(res, 401, { error: 'bad token' });
        const b = await readJson(req);
        return send(res, 200, await chat.answer(who.id, Number(b.id), b));
      }
      if (path === '/api/approvals/finish' && req.method === 'POST') {
        const who = await tokenUser(req, users);
        if (!who) return send(res, 401, { error: 'bad token' });
        const { id, status } = await readJson(req);
        await approvals.finish(who.id, Number(id), status);
        return send(res, 200, { ok: true });
      }
      if (path === '/api/replies/ack' && req.method === 'POST') {
        const who = await tokenUser(req, users);
        if (!who) return send(res, 401, { error: 'bad token' });
        const { id, ok, note, release } = await readJson(req);
        await inbox.ack(who.id, Number(id), Boolean(ok), note, Boolean(release));
        return send(res, 200, { ok: true });
      }

      if (req.method === 'GET' && path === '/api/raw') {
        const who = await tokenUser(req, users);
        if (!who) return send(res, 401, { error: 'bad token' });
        return send(res, 200, await tracker.rawTail(who.id, Number(url.searchParams.get('n')) || 50));
      }

      const me = await viewer(req, users);
      if (!me) {
        // pages go to the login form; API calls get a plain 401 (no browser popup)
        if (path.startsWith('/api/')) return send(res, 401, { error: 'login required' });
        return send(res, 303, '', { location: '/login' });
      }

      if (path.startsWith('/api/')) {
        // cookie-authenticated writes must be JSON: a cross-site form cannot send that
        if (req.method !== 'GET' && !/application\/json/i.test(req.headers['content-type'] || '')) {
          return send(res, 415, { error: 'send application/json' });
        }
        if (req.method === 'GET' && path === '/api/me') return send(res, 200, me);
        if (req.method === 'GET' && path === '/api/sessions') return send(res, 200, await tracker.sessions(me.id));
        if (req.method === 'GET' && path === '/api/calendar') {
          const start = Date.parse(url.searchParams.get('start') || '') || Date.now() - 86400_000;
          const end = Date.parse(url.searchParams.get('end') || '') || Date.now() + 86400_000;
          return send(res, 200, await tracker.calendar(me.id, start, end));
        }
        if (req.method === 'GET' && path === '/api/usage') {
          const since = Date.parse(url.searchParams.get('start') || '') || Date.now() - 86400_000;
          return send(res, 200, await tracker.usage(me.id, since));
        }
        if (req.method === 'GET' && path === '/api/approvals') return send(res, 200, await approvals.pending(me.id));
        if (req.method === 'GET' && path === '/api/approvals/watch') {
          return send(res, 200, await approvals.watch(me.id, url.searchParams.get('v') || '', (Number(url.searchParams.get('wait')) || 0) * 1000));
        }
        if (req.method === 'GET' && path === '/api/manager') {
          const day = Date.now() - 86400_000;
          return send(res, 200, { ...(await manager.settings(me.id)), classInfo: CLASSES, rules: await manager.rules(me.id), stats: await manager.stats(me.id, day) });
        }
        if (req.method === 'GET' && path === '/api/manager/sessions') {
          const managed = await manager.managedIds(me.id);
          const list = await tracker.sessions(me.id, Date.now(), 14 * 24 * 3600 * 1000);
          const out = [];
          for (const x of list) {
            const g = managed.has(x.id) ? await manager.goalOf(me.id, x.id) : null;
            out.push({ id: x.id, agent: x.agent, project: x.project, state: x.state, task: x.task, lastAt: x.lastAt, managed: managed.has(x.id),
              ...(g ? { goal: g.goal, goalStatus: g.status, goalAuto: g.auto, goalTurns: g.turns, goalNote: g.note, maxTurns: chat.maxTurns } : {}) });
          }
          return send(res, 200, out);
        }
        if (req.method === 'POST' && path === '/api/manager/sessions') {
          const { session, on } = await readJson(req); await manager.setManaged(me.id, String(session || ''), Boolean(on)); return send(res, 200, { ok: true });
        }
        if (req.method === 'GET' && path === '/api/manager/chat') return send(res, 200, { ...(await chat.list(me.id)), launches: await chat.launches(me.id) });
        if (req.method === 'POST' && path === '/api/manager/chat') return send(res, 201, await chat.send(me.id, (await readJson(req)).text));
        if (req.method === 'POST' && path === '/api/manager/launch/auto') {
          const b = await readJson(req);
          await chat.setAuto(me.id, Number(b.id), Boolean(b.on));
          return send(res, 200, { ok: true });
        }
        // a goal for a session the manager works on: it then drives that session end to end
        if (req.method === 'POST' && path === '/api/manager/goal') {
          const b = await readJson(req);
          const session = String(b.session || '');
          if (String(b.goal ?? '').trim()) await manager.setManaged(me.id, session, true);       // naming a goal hands the session over
          return send(res, 200, await chat.setGoalFor(me.id, session, b.goal, b.auto !== false));
        }
        if (req.method === 'POST' && path === '/api/manager/goal/auto') {
          const b = await readJson(req);
          if (!(await chat.setAutoFor(me.id, String(b.session || ''), Boolean(b.on)))) return send(res, 404, { error: 'that session has no goal' });
          return send(res, 200, { ok: true });
        }
        if (req.method === 'GET' && path === '/api/manager/journal') {
          const session = url.searchParams.get('session') || '';
          if (!(await manager.isManaged(me.id, session))) return send(res, 404, { error: 'not a conversation the manager works on' });
          return send(res, 200, { goal: await manager.goalOf(me.id, session), entries: await manager.journal(me.id, session, Number(url.searchParams.get('limit')) || 60) });
        }
        if (req.method === 'POST' && path === '/api/manager/chat/clear') { await chat.clear(me.id); return send(res, 200, { ok: true }); }
        if (req.method === 'GET' && path === '/api/manager/log') return send(res, 200, await manager.log(me.id, Number(url.searchParams.get('limit')) || 50));
        if (req.method === 'POST' && path === '/api/manager/settings') return send(res, 200, await manager.setSettings(me.id, await readJson(req)));
        if (req.method === 'POST' && path === '/api/manager/rules') return send(res, 201, await manager.addRule(me.id, await readJson(req)));
        if (req.method === 'POST' && path === '/api/manager/rules/delete') {
          const { id } = await readJson(req); await manager.deleteRule(me.id, Number(id)); return send(res, 200, { ok: true });
        }
        if (req.method === 'POST' && path === '/api/manager/stop') {
          const { id } = await readJson(req); return send(res, 200, await manager.stop(me.id, Number(id)));
        }
        if (req.method === 'GET' && path === '/api/approvals/rules') return send(res, 200, await approvals.rules(me.id));
        if (req.method === 'POST' && path === '/api/approvals/preapprove') {
          const { session, tool, kind } = await readJson(req);
          return send(res, 201, await approvals.preapprove(me.id, String(session || ''), String(tool || ''), String(kind || '')));
        }
        if (req.method === 'POST' && path === '/api/approvals/cancel-rule') {
          const { id } = await readJson(req);
          await approvals.cancelRule(me.id, Number(id));
          return send(res, 200, { ok: true });
        }
        if (req.method === 'POST' && path === '/api/approvals/decide') {
          const { id, decision } = await readJson(req);
          await approvals.decide(me.id, Number(id), decision);
          return send(res, 200, { ok: true });
        }
        if (req.method === 'GET' && path === '/api/inbox') return send(res, 200, await inbox.threads(me.id));
        if (req.method === 'GET' && path === '/api/inbox/live') {
          const p = url.searchParams;
          return send(res, 200, await inbox.waitLive(me.id, p.get('session') || '', { since: p.get('since'), last: p.get('last'), wait: p.get('wait') }));
        }
        if (req.method === 'POST' && path === '/api/inbox/read-all') return send(res, 200, await inbox.readAll(me.id));
        if (req.method === 'GET' && path === '/api/inbox/thread') {
          const session = url.searchParams.get('session') || '';
          return send(res, 200, await inbox.thread(me.id, session, { markRead: url.searchParams.get('read') !== '0' }));
        }
        if (req.method === 'POST' && path === '/api/inbox/reply') {
          const { session, text, mode } = await readJson(req);
          return send(res, 201, await inbox.reply(me.id, String(session || ''), text, mode || 'background'));
        }
        if (req.method === 'POST' && path === '/api/inbox/background') {
          const { id } = await readJson(req);
          await inbox.toBackground(me.id, Number(id));
          return send(res, 200, { ok: true });
        }
        if (req.method === 'POST' && path === '/api/token') {
          const token = await users.newToken(me.id);
          const base = origin(req);
          return send(res, 200, {
            token, url: base,
            command: `curl -fsSL ${base}/install.sh | bash -s -- setup --url ${base} --token ${token}`,
          });
        }

        // admin: manage accounts
        if (path === '/api/users' || path.startsWith('/api/users/')) {
          if (!me.isAdmin) return send(res, 403, { error: 'admins only' });
          const id = decodeURIComponent(path.slice('/api/users/'.length));
          if (req.method === 'GET' && path === '/api/users') return send(res, 200, await users.list());
          if (req.method === 'POST' && path === '/api/users') {
            const { name } = await readJson(req);
            return send(res, 201, { ...(await users.create(name)), url: origin(req) });
          }
          if (req.method === 'POST' && path.endsWith('/password')) {
            return send(res, 200, { password: await users.resetPassword(id.replace(/\/password$/, '')), url: origin(req) });
          }
          if (req.method === 'DELETE' && id) { await users.remove(id); return send(res, 200, { ok: true }); }
        }
        return send(res, 404, { error: 'not found' });
      }

      if (req.method !== 'GET') return send(res, 405, 'method not allowed');
      return serveStatic(res, path);
    } catch (e) {
      if (e.status) return send(res, e.status, { error: e.message });
      console.error(e);
      send(res, 500, { error: 'internal error' });
    }
  };
}
