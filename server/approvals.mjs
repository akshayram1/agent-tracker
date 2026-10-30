// Permission prompts that an agent is waiting on, and your Approve / Deny.
//
// The agent's PermissionRequest hook calls request() and polls status(); the dashboard lists pending() and calls decide().
// An approval is only actionable while the hook is still waiting (WAIT_MS); after that the agent's own prompt takes over.
import { basename } from 'node:path';

const WAIT_MS = 330_000;     // the hook waits 120 s by default (300 s at most); a finished turn clears it sooner

const err = (status, message) => Object.assign(new Error(message), { status });
const clip = (s, n) => String(s ?? '').slice(0, n);

export class Approvals {
  constructor(db) { this.db = db; }

  async request(uid, { agent, session, tool, detail }) {
    const id = `${uid}:${clip(agent, 20)}:${clip(session, 80)}`;
    // a new request replaces any older one still pending for this session
    await this.db.query(`UPDATE approvals SET status = 'expired' WHERE user_id = $1 AND session_id = $2 AND status = 'pending'`, [uid, id]);
    const [row] = await this.db.query(
      `INSERT INTO approvals (user_id, session_id, tool, detail, at) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [uid, id, clip(tool, 60), clip(detail, 1500), Date.now()]);
    return { id: row.id };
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
