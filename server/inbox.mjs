// The inbox: an agent's last message per turn, your replies, and the hand-off to your Mac.
//
// A reply is only a row here. It reaches the agent when a connected Mac (with replies switched on)
// claims it through GET /api/replies/pending and resumes that agent's session with the text.
import { basename } from 'node:path';

const MAX_REPLY = 4000;
const LIVE_MAX = 4000;                // the tail of the reply being written
const LIVE_FRESH_MS = 10 * 60_000;     // a draft not updated for 10 minutes is dropped
const LIVE_MS = 8_000;                      // how long one live poll keeps the background delivery away
const CLAIM_TTL_MS = 10 * 60_000;           // a claimed reply that was never acknowledged goes back to the queue
const REPLY_AGENTS = new Set(['claude', 'codex']);   // sessions that can be resumed in the background
const LIVE_AGENTS = new Set(['claude']);             // sessions whose own window can take the next instruction (Stop hook)

const err = (status, message) => Object.assign(new Error(message), { status });

export class Inbox {
  constructor(db) { this.db = db; }

  /** One row per conversation: latest message, unread count, whether the agent is waiting on a question. */
  async threads(uid) {
    const [last, counts] = await Promise.all([
      this.db.query(
        `SELECT DISTINCT ON (session_id) session_id, role, text, question, at FROM inbox
          WHERE user_id = $1 ORDER BY session_id, at DESC, id DESC`, [uid]),
      this.db.query(
        `SELECT i.session_id, s.agent, s.cwd, COUNT(*) FILTER (WHERE i.role = 'agent' AND NOT i.read)::int AS unread
           FROM inbox i LEFT JOIN sessions s ON s.id = i.session_id
          WHERE i.user_id = $1 GROUP BY i.session_id, s.agent, s.cwd`, [uid]),
    ]);
    const meta = new Map(counts.map((r) => [r.session_id, r]));
    const out = last.map((l) => {
      const m = meta.get(l.session_id) || {};
      const agent = m.agent || l.session_id.split(':')[1];
      return {
        session: l.session_id, agent, project: basename(m.cwd || '') || 'session', unread: m.unread || 0, lastAt: l.at,
        preview: String(l.text || '').replace(/`{3}[\w+-]*/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140),
        lastRole: l.role, waiting: l.role === 'agent' && Boolean(l.question), canReply: REPLY_AGENTS.has(agent), canLive: LIVE_AGENTS.has(agent),
      };
    }).sort((x, y) => y.lastAt - x.lastAt).slice(0, 100);
    return { unread: out.reduce((n, t) => n + t.unread, 0), threads: out };
  }

  /**
   * The reply a session is writing right now (from your Mac's watcher or the ACP runner). One row per session, overwritten,
   * so a busy session costs one small write per update. Only taken while the session is working: a late update after the
   * turn ended is dropped, so a finished reply is never covered by a stale draft.
   */
  async setLive(uid, session, { text = '', tool = '' } = {}) {
    const [s] = await this.db.query('SELECT state FROM sessions WHERE id = $1 AND user_id = $2', [session, uid]);
    if (!s || !['running', 'waiting'].includes(s.state)) return { ok: false };
    const t = String(text ?? '').replace(/\u0000/g, '').slice(-LIVE_MAX), tl = String(tool ?? '').replace(/\s+/g, ' ').slice(0, 200);
    if (!t.trim() && !tl.trim()) return { ok: false };
    await this.db.query(
      `INSERT INTO inbox_live (session_id, user_id, text, tool, at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (session_id) DO UPDATE SET text = EXCLUDED.text, tool = EXCLUDED.tool, at = EXCLUDED.at`,
      [session, uid, t, tl, Date.now()]);
    if (Math.random() < 0.02) await this.db.query('DELETE FROM inbox_live WHERE at < $1', [Date.now() - 86400_000]);   // drafts of sessions that never ended
    return { ok: true };
  }

  async live(uid, session) {
    const [r] = await this.db.query('SELECT text, tool, at FROM inbox_live WHERE session_id = $1 AND user_id = $2 AND at > $3',
      [session, uid, Date.now() - LIVE_FRESH_MS]);
    return r ? { text: r.text, tool: r.tool, at: Number(r.at) } : null;
  }

  /**
   * Held request for an open conversation: returns as soon as the draft or the thread changes, else after `wait`.
   * Checks every 1.5s, so a viewer costs about 13 tiny reads per 20s, and only while a working session is open.
   */
  async waitLive(uid, session, { since = 0, last = 0, wait = 20 } = {}) {
    const end = Date.now() + Math.min(Math.max(Number(wait) || 0, 0), 20) * 1000;
    for (;;) {
      const [live, [m]] = await Promise.all([
        this.live(uid, session),
        this.db.query('SELECT COALESCE(MAX(id), 0) AS id FROM inbox WHERE user_id = $1 AND session_id = $2', [uid, session]),
      ]);
      const lastId = Number(m?.id || 0), at = live?.at || 0;
      if (at !== Number(since) || lastId !== Number(last) || Date.now() >= end) return { live, lastId };
      await new Promise((ok) => setTimeout(ok, 1500));
    }
  }

  async readAll(uid) {
    const r = await this.db.query("UPDATE inbox SET read = true WHERE user_id = $1 AND role = 'agent' AND NOT read RETURNING id", [uid]);
    return { marked: r.length };
  }

  async thread(uid, session, { markRead = true } = {}) {
    if (markRead) await this.db.query("UPDATE inbox SET read = true WHERE user_id = $1 AND session_id = $2 AND role = 'agent' AND NOT read", [uid, session]);
    const messages = await this.db.query(
      `SELECT id, role, text, at, question, status, note, mode FROM inbox
        WHERE user_id = $1 AND session_id = $2 ORDER BY at, id LIMIT 200`, [uid, session]);
    const [s] = await this.db.query('SELECT agent, cwd, state, last_at FROM sessions WHERE id = $1 AND user_id = $2', [session, uid]);
    const agent = s?.agent || session.split(':')[1];
    // working right now = running or waiting on you, and heard from in the last 10 minutes
    const running = Boolean(s) && ['running', 'waiting'].includes(s.state) && Date.now() - s.last_at < 10 * 60_000;
    const live = running ? await this.live(uid, session) : null;
    return { session, agent, project: basename(s?.cwd || '') || 'session', canReply: REPLY_AGENTS.has(agent), canLive: LIVE_AGENTS.has(agent), running, messages, live };
  }

  async reply(uid, session, text, mode = 'background') {
    if (mode !== 'live' && mode !== 'background') throw err(400, 'mode must be "live" or "background"');
    const clean = String(text ?? '').replace(/\u0000/g, '').trim();
    if (!clean) throw err(400, 'write a reply first');
    if (clean.length > MAX_REPLY) throw err(400, `reply is too long (max ${MAX_REPLY} characters)`);
    const [s] = await this.db.query('SELECT id, agent FROM sessions WHERE id = $1 AND user_id = $2', [session, uid]);
    if (!s) throw err(404, 'no such conversation');
    if (mode === 'live' && !LIVE_AGENTS.has(s.agent)) throw err(400, 'live chat replies work for Claude Code only; use background for this agent');
    if (!REPLY_AGENTS.has(s.agent)) throw err(400, 'replies work for Claude Code and Codex sessions only');
    // a session the ACP runner on your Mac owns takes its next instruction straight from the runner, never through a window or a resume
    if (await this.isAcp(uid, session)) mode = 'acp';
    const [row] = await this.db.query(
      `INSERT INTO inbox (user_id, session_id, role, text, at, read, status, mode) VALUES ($1, $2, 'user', $3, $4, true, 'pending', $5)
       RETURNING id, role, text, at, status, mode`, [uid, session, clean, Date.now(), mode]);
    return row;
  }

  async isAcp(uid, session) {
    const [r] = await this.db.query(
      `SELECT 1 FROM manager_launches WHERE user_id = $1 AND session_id = $2 AND engine = 'acp' AND status IN ('claimed', 'started') LIMIT 1`, [uid, session]);
    return Boolean(r);
  }

  /** The ACP runner asks for instructions queued for the sessions it owns (claimed once; one never acknowledged goes back). */
  async acpClaim(uid, limit = 5) {
    const now = Date.now();
    const rows = await this.db.query(
      `UPDATE inbox SET status = 'delivering', claimed_at = $2
        WHERE id IN (SELECT id FROM inbox WHERE user_id = $1 AND role = 'user' AND mode = 'acp'
                       AND (status = 'pending' OR (status = 'delivering' AND claimed_at < $3)) ORDER BY at, id LIMIT $4)
        RETURNING id, session_id, text`, [uid, now, now - 3 * 60_000, limit]);
    const out = [];
    for (const r of rows) {
      const [s] = await this.db.query('SELECT agent, cwd FROM sessions WHERE id = $1', [r.session_id]);
      const parts = r.session_id.split(':');
      out.push({ id: Number(r.id), agent: s?.agent || parts[1], session: parts.slice(2).join(':'), hubSession: r.session_id, cwd: s?.cwd || '', text: r.text });
    }
    return out;
  }

  /** What a Mac should deliver next. Claiming marks the rows so two Macs never deliver the same reply. */
  async claim(uid, limit = 3) {
    const now = Date.now();
    const rows = await this.db.query(
      `UPDATE inbox SET status = 'delivering', claimed_at = $2
        WHERE id IN (SELECT i.id FROM inbox i WHERE i.user_id = $1 AND i.role = 'user'
                       AND i.mode = 'background'
                       AND (i.status = 'pending' OR (i.status = 'delivering' AND i.claimed_at < $3))
                     ORDER BY i.at, i.id LIMIT $4)
        RETURNING id, session_id, text`, [uid, now, now - CLAIM_TTL_MS, limit]);
    const out = [];
    for (const r of rows) {
      const [s] = await this.db.query('SELECT agent, cwd FROM sessions WHERE id = $1', [r.session_id]);
      const parts = r.session_id.split(':');            // <user>:<agent>:<native id, which may itself contain ':'>
      out.push({ id: r.id, agent: s?.agent || parts[1], session: parts.slice(2).join(':'), cwd: s?.cwd || '', text: r.text });
    }
    return out;
  }

  /**
   * Called by the Stop hook of an agent's own window, when the agent stops (and while it waits on a question).
   * Hands over the oldest reply that was queued for the live chat, if any.
   */
  async liveClaim(uid, session) {
    const now = Date.now();
    await this.db.query('UPDATE sessions SET live_until = $3 WHERE id = $1 AND user_id = $2', [session, uid, now + LIVE_MS]);
    const [row] = await this.db.query(
      `UPDATE inbox SET status = 'delivering', claimed_at = $3
        WHERE id = (SELECT id FROM inbox WHERE user_id = $1 AND session_id = $2 AND role = 'user' AND mode = 'live'
                       AND (status = 'pending' OR (status = 'delivering' AND claimed_at < $4))
                     ORDER BY at, id LIMIT 1)
        RETURNING id, text`, [uid, session, now, now - CLAIM_TTL_MS]);
    return row || {};
  }

  /** A live reply that is still queued can be sent in the background instead. */
  async toBackground(uid, id) {
    const r = await this.db.query(
      `UPDATE inbox SET mode = 'background' WHERE id = $1 AND user_id = $2 AND role = 'user' AND mode = 'live' AND status = 'pending' RETURNING id`,
      [id, uid]);
    if (!r.length) throw err(404, 'that message is not waiting for the live chat any more');
  }

  /** release: this Mac doesn't have that session, so put the reply back for another Mac to claim. */
  async ack(uid, id, ok, note = '', release = false) {
    const r = await this.db.query(
      `UPDATE inbox SET status = $3, note = $4, claimed_at = NULL WHERE id = $1 AND user_id = $2 AND role = 'user' RETURNING id`,
      [id, uid, release ? 'pending' : ok ? 'delivered' : 'failed', String(note).slice(0, 300)]);
    if (!r.length) throw err(404, 'no such reply');
  }
}
