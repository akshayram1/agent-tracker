// Chat with the manager. Your messages are queued here; a Claude run on your Mac (no API key) answers them.
//
// The Mac is handed a snapshot of ONLY the conversations you gave the manager, plus the chat so far, and sends back a
// reply and a few actions. This module checks every action again before doing it: the model never gets a direct line
// to anything. It cannot widen its own scope, approve something dangerous, or touch a conversation you did not hand over.
const MAX_TEXT = 1500;
const MAX_ACTIONS = 5;
const WORK_TTL_MS = 3 * 60_000;        // a message a Mac claimed but never answered goes back to the queue
const HOT_MS = 90_000;                 // after you send a message the Mac checks for the next one every couple of seconds
const MAC_FRESH_MS = 90_000;           // a Mac that asked for messages this recently counts as listening
const MAX_PENDING = 3;

const err = (status, message) => Object.assign(new Error(message), { status });
const clip = (s, n) => String(s ?? '').slice(0, n);
const ago = (t, now) => { const m = Math.max(0, Math.round((now - t) / 60000)); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`; };

export class ManagerChat {
  constructor(db, manager, approvals, tracker) { this.db = db; this.manager = manager; this.approvals = approvals; this.tracker = tracker; }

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
  async claim(uid) {
    const now = Date.now();
    await this.db.query(
      `INSERT INTO manager_settings (user_id, mac_seen_at) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET mac_seen_at = EXCLUDED.mac_seen_at`, [uid, now]);
    await this.db.query(`UPDATE manager_chat SET status = 'pending', claimed_at = NULL WHERE user_id = $1 AND role = 'user' AND status = 'working' AND claimed_at < $2`, [uid, now - WORK_TTL_MS]);
    const [recent] = await this.db.query(`SELECT MAX(at) AS at FROM manager_chat WHERE user_id = $1 AND role = 'user'`, [uid]);
    const hot = Boolean(recent?.at) && now - recent.at < HOT_MS;
    const [m] = await this.db.query(
      `UPDATE manager_chat SET status = 'working', claimed_at = $2
        WHERE id = (SELECT id FROM manager_chat WHERE user_id = $1 AND role = 'user' AND status = 'pending' ORDER BY id LIMIT 1)
        RETURNING id, text`, [uid, now]);
    if (!m) return { hot };
    const history = (await this.db.query(
      `SELECT role, text FROM manager_chat WHERE user_id = $1 AND id < $2 ORDER BY id DESC LIMIT 8`, [uid, m.id])).reverse()
      .map((r) => ({ role: r.role, text: clip(r.text, 600) }));
    return { hot, id: Number(m.id), text: m.text, history, context: await this.snapshot(uid) };
  }

  /** Everything the manager may know: the conversations you handed it, and nothing else. */
  async snapshot(uid) {
    const now = Date.now();
    const ids = await this.manager.managedIds(uid);
    const settings = await this.manager.settings(uid);
    const out = { now: new Date(now).toISOString(), mode: settings.mode, engine: settings.engine, standingInstructions: settings.instructions || '(none)', sessions: [], waitingForYou: [], recentDecisions: [], rules: [] };
    if (!ids.size) return out;
    const all = await this.tracker.sessions(uid, now, 14 * 24 * 3600 * 1000);
    for (const s of all.filter((x) => ids.has(x.id))) {
      const [last] = await this.db.query(`SELECT text FROM inbox WHERE user_id = $1 AND session_id = $2 AND role = 'agent' ORDER BY at DESC, id DESC LIMIT 1`, [uid, s.id]);
      out.sessions.push({ agent: s.agent, project: s.project, state: s.state, task: clip(s.task, 160), latestAction: clip(s.summary, 160),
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
      return { type: type || 'unknown', ok: false, text: 'I can only approve, deny, add a rule or delete a rule' };
    } catch (e) {
      return { type: type || 'unknown', ok: false, text: e.status && e.status < 500 ? e.message : 'that did not work' };
    }
  }
}
