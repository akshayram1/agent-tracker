// Chat with the manager. Your messages are queued here; a Claude run on your Mac (no API key) answers them.
//
// The Mac is handed a snapshot of ONLY the conversations you gave the manager, plus the chat so far, and sends back a
// reply and a few actions. This module checks every action again before doing it: the model never gets a direct line
// to anything. It cannot widen its own scope, approve something dangerous, or touch a conversation you did not hand over.
// If you switch it on, it may also start new Claude sessions (only in folders your Mac allows) and message the ones it works on.
const MAX_TEXT = 1500;
const MAX_ACTIONS = 5;
const WORK_TTL_MS = 3 * 60_000;        // a message a Mac claimed but never answered goes back to the queue
const HOT_MS = 90_000;                 // after you send a message the Mac checks for the next one every couple of seconds
const MAC_FRESH_MS = 90_000;           // a Mac that asked for messages this recently counts as listening
const MAX_PENDING = 3;
const LAUNCHES_PER_HOUR = 6;           // new sessions the manager may start in an hour
const OPEN_LAUNCHES = 3;               // and how many may be on their way at once
const LAUNCH_TTL_MS = 2 * 60_000;      // a launch a Mac claimed but never reported goes back to the queue
const BIND_MS = 15 * 60_000;           // a started session must report in within this time to be linked to its launch
const MAX_SEND = 4000;

const err = (status, message) => Object.assign(new Error(message), { status });
const clip = (s, n) => String(s ?? '').slice(0, n);
const ago = (t, now) => { const m = Math.max(0, Math.round((now - t) / 60000)); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`; };

export class ManagerChat {
  constructor(db, manager, approvals, tracker, inbox) { this.db = db; this.manager = manager; this.approvals = approvals; this.tracker = tracker; this.inbox = inbox; }

  async list(uid, limit = 60) {
    const rows = await this.db.query(
      'SELECT id, role, text, at, status, note, actions FROM (SELECT * FROM manager_chat WHERE user_id = $1 ORDER BY id DESC LIMIT $2) t ORDER BY id', [uid, limit]);
    const [m] = await this.db.query('SELECT mac_seen_at FROM manager_settings WHERE user_id = $1', [uid]);
    const now = Date.now();
    const messages = rows.map((r) => ({ id: Number(r.id), role: r.role, text: r.text, at: r.at, status: r.status || null, note: r.note || '',
      actions: r.actions ? JSON.parse(r.actions) : [] }));
    return {
      messages,
      busy: messages.some((x) => x.role === 'user' && (x.status === 'pending' || x.status === 'working')),
      macListening: Boolean(m?.mac_seen_at) && now - m.mac_seen_at < MAC_FRESH_MS,
      managed: (await this.manager.managedIds(uid)).size,
    };
  }

  async send(uid, text) {
    const clean = String(text ?? '').replace(/\u0000/g, '').trim();
    if (!clean) throw err(400, 'write a message first');
    if (clean.length > MAX_TEXT) throw err(400, `keep it under ${MAX_TEXT} characters`);
    const [p] = await this.db.query(`SELECT COUNT(*)::int AS n FROM manager_chat WHERE user_id = $1 AND role = 'user' AND status IN ('pending', 'working')`, [uid]);
    if (p.n >= MAX_PENDING) throw err(429, 'the manager is still working on your earlier messages');
    const [row] = await this.db.query(
      `INSERT INTO manager_chat (user_id, role, text, at, status) VALUES ($1, 'user', $2, $3, 'pending') RETURNING id`, [uid, clean, Date.now()]);
    return { id: Number(row.id) };
  }

  async clear(uid) { await this.db.query('DELETE FROM manager_chat WHERE user_id = $1', [uid]); }

  /** Your Mac asks for the next message to answer. Also tells the hub that a Mac is listening. */
  async claim(uid, roots = null) {
    const now = Date.now();
    const r = Array.isArray(roots) ? JSON.stringify(roots.filter((x) => typeof x === 'string' && x.startsWith('/')).slice(0, 20).map((x) => clip(x, 300))) : null;
    await this.db.query(
      `INSERT INTO manager_settings (user_id, mac_seen_at, mac_roots) VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO UPDATE SET mac_seen_at = EXCLUDED.mac_seen_at, mac_roots = COALESCE(EXCLUDED.mac_roots, manager_settings.mac_roots)`, [uid, now, r]);
    // sessions the manager asked to start: handed to the Mac once (a claim that never reports back is retried)
    await this.db.query(`UPDATE manager_launches SET status = 'pending', claimed_at = NULL WHERE user_id = $1 AND status = 'claimed' AND claimed_at < $2`, [uid, now - LAUNCH_TTL_MS]);
    const launches = (await this.db.query(
      `UPDATE manager_launches SET status = 'claimed', claimed_at = $2
        WHERE id IN (SELECT id FROM manager_launches WHERE user_id = $1 AND status = 'pending' ORDER BY id LIMIT 2)
        RETURNING id, folder, prompt`, [uid, now])).map((l) => ({ id: Number(l.id), folder: l.folder, prompt: l.prompt }));
    await this.db.query(`UPDATE manager_chat SET status = 'pending', claimed_at = NULL WHERE user_id = $1 AND role = 'user' AND status = 'working' AND claimed_at < $2`, [uid, now - WORK_TTL_MS]);
    const [recent] = await this.db.query(`SELECT MAX(at) AS at FROM manager_chat WHERE user_id = $1 AND role = 'user'`, [uid]);
    const hot = Boolean(recent?.at) && now - recent.at < HOT_MS;
    const [m] = await this.db.query(
      `UPDATE manager_chat SET status = 'working', claimed_at = $2
        WHERE id = (SELECT id FROM manager_chat WHERE user_id = $1 AND role = 'user' AND status = 'pending' ORDER BY id LIMIT 1)
        RETURNING id, text`, [uid, now]);
    if (!m) return { hot, launches };
    const history = (await this.db.query(
      `SELECT role, text FROM manager_chat WHERE user_id = $1 AND id < $2 ORDER BY id DESC LIMIT 8`, [uid, m.id])).reverse()
      .map((r) => ({ role: r.role, text: clip(r.text, 600) }));
    return { hot, launches, id: Number(m.id), text: m.text, history, context: await this.snapshot(uid) };
  }

  /** Everything the manager may know: the conversations you handed it, and nothing else. */
  async snapshot(uid) {
    const now = Date.now();
    const ids = await this.manager.managedIds(uid);
    const settings = await this.manager.settings(uid);
    const out = { now: new Date(now).toISOString(), mode: settings.mode, engine: settings.engine, standingInstructions: settings.instructions || '(none)',
      canStartAndMessageSessions: settings.spawn, allowedFolders: settings.spawn ? settings.macRoots : [],
      sessions: [], waitingForYou: [], recentDecisions: [], rules: [], recentLaunches: [] };
    if (settings.spawn) {
      out.recentLaunches = (await this.db.query(
        `SELECT id, folder, status, note, at FROM manager_launches WHERE user_id = $1 ORDER BY id DESC LIMIT 5`, [uid]))
        .map((l) => ({ id: Number(l.id), folder: l.folder, status: l.status, note: l.note || '', when: ago(l.at, now) }));
    }
    if (!ids.size) return out;
    const all = await this.tracker.sessions(uid, now, 14 * 24 * 3600 * 1000);
    for (const s of all.filter((x) => ids.has(x.id))) {
      const [last] = await this.db.query(`SELECT text FROM inbox WHERE user_id = $1 AND session_id = $2 AND role = 'agent' ORDER BY at DESC, id DESC LIMIT 1`, [uid, s.id]);
      out.sessions.push({ ref: s.id, folder: s.cwd || '', agent: s.agent, project: s.project, state: s.state, task: clip(s.task, 160), latestAction: clip(s.summary, 160),
        lastActive: ago(s.lastAt, now), lastMessage: clip(last?.text, 400), tokens: s.tokens, costUsd: Math.round((s.cost || 0) * 100) / 100 });
    }
    for (const a of (await this.approvals.pending(uid)).filter((x) => ids.has(x.session))) {
      out.waitingForYou.push({ id: a.id, project: a.project, tool: a.tool, command: clip(a.detail, 300), looksRisky: a.risk === 'danger',
        rulesSuggest: a.suggestion, why: clip(a.reason, 160), waitingFor: ago(a.at, now) });
    }
    for (const l of (await this.manager.log(uid, 40)).filter((x) => ids.has(x.session)).slice(0, 12)) {
      out.recentDecisions.push({ project: l.project, tool: l.tool, command: clip(l.detail, 120), decision: l.decision || 'waiting', by: l.decidedBy || 'waiting', when: ago(l.at, now) });
    }
    out.rules = (await this.manager.rules(uid)).map((r) => ({ id: r.id, tool: r.tool, kind: r.kind, pattern: r.pattern, action: r.action, note: r.note }));
    return out;
  }

  /** Your Mac's answer: a reply and actions. Each action is validated and run here; the outcome is shown under the reply. */
  async answer(uid, id, { reply, actions, failed, note }) {
    const [m] = await this.db.query(`SELECT id FROM manager_chat WHERE id = $1 AND user_id = $2 AND role = 'user' AND status = 'working'`, [id, uid]);
    if (!m) throw err(404, 'that message is not waiting for an answer');
    if (failed) {
      await this.db.query(`UPDATE manager_chat SET status = 'failed', note = $2 WHERE id = $1`, [id, clip(note, 300)]);
      return { ok: true };
    }
    const results = [];
    for (const a of (Array.isArray(actions) ? actions : []).slice(0, MAX_ACTIONS)) results.push(await this.run(uid, a));
    const text = clip(String(reply ?? '').trim(), 3000) || (results.length ? 'Done.' : 'I have nothing to add.');
    await this.db.query(`INSERT INTO manager_chat (user_id, role, text, at, actions) VALUES ($1, 'manager', $2, $3, $4)`, [uid, text, Date.now(), JSON.stringify(results)]);
    await this.db.query(`UPDATE manager_chat SET status = 'done' WHERE id = $1`, [id]);
    return { ok: true, results };
  }

  /** Ask your Mac to open a new Claude Code window in a folder it allows, with a first instruction. */
  async startSession(uid, folder, prompt) {
    const settings = await this.manager.settings(uid);
    if (!settings.spawn) throw err(403, 'starting sessions is switched off in the Manager tab');
    const f = String(folder ?? '').trim().replace(/\/+$/, '');
    if (!f.startsWith('/') || f.length > 300 || /[\n\r\0]/.test(f) || f.split('/').includes('..')) throw err(400, 'give the full path of a folder');
    if (!settings.macRoots.length) throw err(403, 'your Mac allows no folders yet (AGENT_CAL_MANAGER_ROOTS)');
    if (!settings.macRoots.some((r) => f === r || f.startsWith(`${r.replace(/\/+$/, '')}/`))) throw err(403, `${f} is outside the folders your Mac allows`);
    const text = String(prompt ?? '').replace(/\u0000/g, '').trim();
    if (!text) throw err(400, 'say what the new session should do');
    if (text.length > MAX_SEND) throw err(400, 'that instruction is too long');
    const now = Date.now();
    const [c] = await this.db.query(
      `SELECT COUNT(*) FILTER (WHERE at > $2)::int AS hour, COUNT(*) FILTER (WHERE status IN ('pending', 'claimed'))::int AS open FROM manager_launches WHERE user_id = $1`, [uid, now - 3600_000]);
    if (c.hour >= LAUNCHES_PER_HOUR) throw err(429, `at most ${LAUNCHES_PER_HOUR} new sessions an hour`);
    if (c.open >= OPEN_LAUNCHES) throw err(429, 'other sessions are still starting');
    const [row] = await this.db.query(
      `INSERT INTO manager_launches (user_id, folder, prompt, at) VALUES ($1, $2, $3, $4) RETURNING id`, [uid, f, text, now]);
    return { text: `Starting Claude in ${f}`, launch: Number(row.id) };
  }

  /** Send the next instruction to a conversation the manager works on (into its window if it is busy, else in the background). */
  async sendTo(uid, session, text) {
    const settings = await this.manager.settings(uid);
    if (!settings.spawn) throw err(403, 'messaging sessions is switched off in the Manager tab');
    const sid = String(session ?? '');
    if (!(await this.manager.isManaged(uid, sid))) throw err(403, 'that is not one of the conversations the manager works on');
    const body = String(text ?? '').trim();
    if (!body) throw err(400, 'nothing to send');
    if (body.length > MAX_SEND) throw err(400, 'that message is too long');
    const s = (await this.tracker.sessions(uid, Date.now(), 14 * 24 * 3600 * 1000)).find((x) => x.id === sid);
    const live = s?.agent === 'claude' && ['running', 'waiting'].includes(s?.state);
    await this.inbox.reply(uid, sid, `[From your Agent Tracker manager] ${body}`, live ? 'live' : 'background');
    return { text: `Sent to ${s?.project || 'the session'} ${live ? '(its window picks it up when it stops)' : '(in the background)'}` };
  }

  /** Your Mac reports whether the window opened. */
  async launchDone(uid, id, ok, note) {
    const r = await this.db.query(
      `UPDATE manager_launches SET status = $3, note = $4 WHERE id = $1 AND user_id = $2 AND status = 'claimed' RETURNING id`,
      [id, uid, ok ? 'started' : 'failed', clip(note, 300)]);
    if (!r.length) throw err(404, 'no such launch');
  }

  /** The first hook of a session the manager started names its launch: hand that session to the manager. */
  async bindLaunch(uid, launchId, sessionId) {
    const r = await this.db.query(
      `UPDATE manager_launches SET session_id = $3 WHERE id = $1 AND user_id = $2 AND status IN ('claimed', 'started') AND session_id IS NULL AND at > $4 RETURNING id`,
      [launchId, uid, sessionId, Date.now() - BIND_MS]);
    if (r.length) await this.manager.setManaged(uid, sessionId, true);
  }

  async launches(uid) {
    return (await this.db.query(`SELECT id, folder, prompt, status, note, at, session_id FROM manager_launches WHERE user_id = $1 ORDER BY id DESC LIMIT 10`, [uid]))
      .map((l) => ({ id: Number(l.id), folder: l.folder, prompt: clip(l.prompt, 200), status: l.status, note: l.note || '', at: l.at, session: l.session_id }));
  }

  async run(uid, a) {
    const type = String(a?.type || '');
    try {
      if (type === 'approve' || type === 'deny') {
        const id = Number(a.id);
        await this.approvals.chatDecide(uid, id, type === 'approve' ? 'allow' : 'deny');
        return { type, ok: true, text: `${type === 'approve' ? 'Approved' : 'Denied'} request ${id}` };
      }
      if (type === 'add_rule') {
        const { id } = await this.manager.addRule(uid, { tool: a.tool, kind: a.kind, pattern: a.pattern, action: a.action, note: a.note || 'added in manager chat' });
        return { type, ok: true, text: `Rule ${id}: ${a.action} ${a.tool} ${a.kind} "${clip(a.pattern, 60)}"`, rule: id };
      }
      if (type === 'delete_rule') {
        await this.manager.deleteRule(uid, Number(a.id));
        return { type, ok: true, text: `Deleted rule ${Number(a.id)}` };
      }
      if (type === 'start_session') return { type, ok: true, ...(await this.startSession(uid, a.folder, a.prompt)) };
      if (type === 'send') return { type, ok: true, ...(await this.sendTo(uid, a.session, a.text)) };
      return { type: type || 'unknown', ok: false, text: 'I can only approve, deny, add or delete a rule, start a session or message one' };
    } catch (e) {
      return { type: type || 'unknown', ok: false, text: e.status && e.status < 500 ? e.message : 'that did not work' };
    }
  }
}
