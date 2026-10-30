// Permission prompts that an agent is waiting on, and your Approve / Deny.
//
// The agent's PermissionRequest hook calls request() and polls status(); the dashboard lists pending() and calls decide().
// An approval is only actionable while the hook is still waiting (WAIT_MS); after that the agent's own prompt takes over.
import { basename } from 'node:path';

const RULE_MS = 15 * 60_000;                              // an approve-ahead rule lasts this long
// Tools safe enough to approve for a whole stretch. Everything else, including Write and Edit, can be approved for the
// next request only, and Bash never ahead of time because you could not know which command you were approving.
const TIMED_TOOLS = new Set(['WebFetch', 'WebSearch', 'Read', 'Glob', 'Grep']);
const NEVER_AHEAD = new Set(['Bash', 'AskUserQuestion', 'ExitPlanMode']);
const WAIT_MS = 330_000;     // the hook waits 120 s by default (300 s at most); a finished turn clears it sooner

const err = (status, message) => Object.assign(new Error(message), { status });
const clip = (s, n) => String(s ?? '').slice(0, n);

export class Approvals {
  constructor(db) { this.db = db; }

  async request(uid, { agent, session, tool, detail }) {
    const id = `${uid}:${clip(agent, 20)}:${clip(session, 80)}`;
    // a new request replaces any older one still pending for this session
    await this.db.query(`UPDATE approvals SET status = 'expired' WHERE user_id = $1 AND session_id = $2 AND status = 'pending'`, [uid, id]);
    const now = Date.now();
    const [row] = await this.db.query(
      `INSERT INTO approvals (user_id, session_id, tool, detail, at) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [uid, id, clip(tool, 60), clip(detail, 1500), now]);
    // approved ahead of time? then answer now: a timed rule first (it can serve many requests), else a one-time rule
    const [rule] = await this.db.query(
      `SELECT id, kind FROM approval_rules WHERE user_id = $1 AND session_id = $2 AND tool = $3 AND expires_at > $4
          AND (kind = 'timed' OR (kind = 'once' AND NOT used)) ORDER BY (kind = 'timed') DESC, id LIMIT 1`,
      [uid, id, clip(tool, 60), now]);
    if (rule) {
      await this.db.query('UPDATE approval_rules SET uses = uses + 1, used = used OR kind = \'once\' WHERE id = $1', [rule.id]);
      await this.db.query(`UPDATE approvals SET status = 'allowed', decided_at = $2 WHERE id = $1`, [row.id, now]);
      return { id: row.id, status: 'allowed', rule: rule.kind };
    }
    return { id: row.id, status: 'pending' };
  }

  async status(uid, id) {
    const [r] = await this.db.query('SELECT status FROM approvals WHERE id = $1 AND user_id = $2', [id, uid]);
    if (!r) throw err(404, 'no such approval');
    return { status: r.status };
  }

  /** The hook reports what became of it: used (it passed your decision on) or expired (it stopped waiting). */
  async finish(uid, id, status) {
    if (!['used', 'expired'].includes(status)) throw err(400, 'status must be used or expired');
    await this.db.query(`UPDATE approvals SET status = $3 WHERE id = $1 AND user_id = $2 AND status IN ('pending', 'allowed', 'denied')`, [id, uid, status]);
  }

  /** Approve a chat's next request (kind 'once') or a safe tool for the next 15 minutes (kind 'timed'). */
  async preapprove(uid, session, tool, kind) {
    const t = clip(tool, 60).trim();
    if (!t) throw err(400, 'which tool?');
    if (NEVER_AHEAD.has(t)) throw err(400, `${t} can't be approved ahead of time: wait for the request so you can see exactly what it is`);
    if (!['once', 'timed'].includes(kind)) throw err(400, 'kind must be once or timed');
    if (kind === 'timed' && !TIMED_TOOLS.has(t)) throw err(400, `${t} can only be approved for its next request, not for a stretch of time`);
    const [s] = await this.db.query('SELECT id FROM sessions WHERE id = $1 AND user_id = $2', [session, uid]);
    if (!s) throw err(404, 'no such conversation');
    const now = Date.now();
    const [row] = await this.db.query(
      `INSERT INTO approval_rules (user_id, session_id, tool, kind, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, expires_at`,
      [uid, session, t, kind, now, now + RULE_MS]);
    return { id: row.id, tool: t, kind, expiresAt: row.expires_at };
  }

  async rules(uid) {
    const rows = await this.db.query(
      `SELECT r.id, r.session_id, r.tool, r.kind, r.expires_at, s.agent, s.cwd FROM approval_rules r LEFT JOIN sessions s ON s.id = r.session_id
        WHERE r.user_id = $1 AND r.expires_at > $2 AND (r.kind = 'timed' OR NOT r.used) ORDER BY r.id DESC LIMIT 20`, [uid, Date.now()]);
    return rows.map((r) => ({ id: r.id, session: r.session_id, tool: r.tool, kind: r.kind, expiresAt: r.expires_at,
      agent: r.agent || r.session_id.split(':')[1], project: basename(r.cwd || '') || 'session' }));
  }

  async cancelRule(uid, id) {
    const r = await this.db.query('DELETE FROM approval_rules WHERE id = $1 AND user_id = $2 RETURNING id', [id, uid]);
    if (!r.length) throw err(404, 'no such rule');
  }

  async pending(uid) {
    const rows = await this.db.query(
      `SELECT a.id, a.session_id, a.tool, a.detail, a.at, s.agent, s.cwd FROM approvals a LEFT JOIN sessions s ON s.id = a.session_id
        WHERE a.user_id = $1 AND a.status = 'pending' AND a.at > $2 ORDER BY a.at DESC LIMIT 20`, [uid, Date.now() - WAIT_MS]);
    return rows.map((r) => ({
      id: r.id, session: r.session_id, agent: r.agent || r.session_id.split(':')[1], project: basename(r.cwd || '') || 'session',
      tool: r.tool, detail: r.detail, at: r.at,
    }));
  }

  async decide(uid, id, decision) {
    if (!['allow', 'deny'].includes(decision)) throw err(400, 'decision must be allow or deny');
    const r = await this.db.query(
      `UPDATE approvals SET status = $3, decided_at = $4 WHERE id = $1 AND user_id = $2 AND status = 'pending' AND at > $5 RETURNING id`,
      [id, uid, decision === 'allow' ? 'allowed' : 'denied', Date.now(), Date.now() - WAIT_MS]);
    if (!r.length) throw err(404, 'that request is no longer waiting: answer it in the agent window');
  }
}
