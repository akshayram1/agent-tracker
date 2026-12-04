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

const POLL_MS = 250;          // how often a held request looks at the database
const MAX_HOLD_MS = 25_000;   // a held request never lasts longer than this (the function limit is 30 s)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const err = (status, message) => Object.assign(new Error(message), { status });
const clip = (s, n) => String(s ?? '').slice(0, n);

export class Approvals {
  constructor(db, manager = null) { this.db = db; this.manager = manager; }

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
    const [sess] = await this.db.query('SELECT cwd FROM sessions WHERE id = $1', [id]);
    const base = { sessionId: id, agent: clip(agent, 20), cwd: sess?.cwd || '', tool: clip(tool, 60), detail: clip(detail, 1500), approvalId: row.id };
    if (rule) {
      await this.db.query('UPDATE approval_rules SET uses = uses + 1, used = used OR kind = \'once\' WHERE id = $1', [rule.id]);
      await this.db.query(`UPDATE approvals SET status = 'allowed', decided_at = $2 WHERE id = $1`, [row.id, now]);
      if (await this.manager?.isManaged(uid, id)) await this.manager.record(uid, { ...base, tri: null, decision: 'allow', decidedBy: 'ahead rule' });
      return { id: row.id, status: 'allowed', rule: rule.kind };
    }
    if (!this.manager) return { id: row.id, status: 'pending' };

    // the manager's rules look at it first: clearly safe ones can be approved without you, risky ones are flagged
    const tri = await this.manager.triage(uid, { sessionId: id, tool: clip(tool, 60), detail: clip(detail, 1500), cwd: sess?.cwd || '' });
    if (tri.off) return { id: row.id, status: 'pending' };
    // a session the manager is driving for you (it has a goal): the manager answers what it can, even in Suggest mode, and
    // only the extreme ones (see policy.mjs) are left for you
    const goalMode = Boolean(tri.goal);
    const soft = tri.risk === 'danger' && !tri.extreme;
    const auto = (tri.mode === 'auto' || goalMode) && (tri.verdict === 'allow' || tri.verdict === 'deny');
    const brief = `${clip(tool, 60)}: ${clip(detail, 160)}`;
    if (auto) {
      const status = tri.verdict === 'allow' ? 'allowed' : 'denied';
      await this.db.query(
        `UPDATE approvals SET status = $2, decided_at = $3, auto = true, risk = $4, reason = $5 WHERE id = $1`,
        [row.id, status, now, tri.risk, clip(tri.reason, 300)]);
      await this.manager.record(uid, { ...base, tri, decision: tri.verdict, decidedBy: 'auto' });
      if (goalMode) await this.manager.note(uid, id, tri.verdict === 'allow' ? 'approved' : 'denied', `${tri.verdict === 'allow' ? 'Approved' : 'Denied'} ${brief} (${tri.reason})`);
      return { id: row.id, status, auto: true, reason: tri.reason };
    }
    const suggestion = tri.verdict === 'allow' ? 'allow' : tri.verdict === 'deny' ? 'deny' : null;
    await this.db.query('UPDATE approvals SET risk = $2, suggestion = $3, reason = $4 WHERE id = $1', [row.id, tri.risk, suggestion, clip(tri.reason, 300)]);
    await this.manager.record(uid, { ...base, tri, decision: null, decidedBy: null });
    // the rules could not settle it. If you chose a Claude judge (or the session has a goal), the hook is told to ask it
    // (on your Mac). Extreme requests and ones your own rules cover never go to a judge.
    const toJudge = (tri.engine === 'claude' || goalMode) && tri.verdict === 'ask' && (tri.risk !== 'danger' || (goalMode && soft)) && !String(tri.rule || '').startsWith('custom:');
    if (goalMode && !toJudge) await this.manager.note(uid, id, 'needs_you', `Waiting for you: ${brief} (${tri.reason})`);
    return toJudge ? { id: row.id, status: 'pending', judge: await this.manager.judgeBrief(uid, tri, sess?.cwd) } : { id: row.id, status: 'pending' };
  }

  /**
   * Long polls. A caller holds one request open and gets the answer the moment something changes, instead of asking
   * every few seconds: the dashboard watches the pending list, the hook waits for your Approve or Deny.
   */
  async version(uid) {
    const [r] = await this.db.query(
      `SELECT COALESCE(MAX(id), 0) AS m,
              COUNT(*) FILTER (WHERE status = 'pending' AND at > $2)::int AS p,
              COALESCE(SUM(id) FILTER (WHERE status = 'pending' AND at > $2), 0) AS sum
         FROM approvals WHERE user_id = $1`, [uid, Date.now() - WAIT_MS]);
    return `${r.m}:${r.p}:${r.sum}`;
  }

  /** Returns the pending list as soon as it differs from `since`, or after waitMs with the unchanged list. */
  async watch(uid, since, waitMs) {
    const end = Date.now() + Math.min(Math.max(waitMs, 0), MAX_HOLD_MS);
    for (;;) {
      const v = await this.version(uid);
      if (v !== since || Date.now() >= end) return { version: v, list: await this.pending(uid) };
      await sleep(POLL_MS);
    }
  }

  /** Returns the request's status as soon as it is no longer 'pending', or after waitMs. */
  async waitStatus(uid, id, waitMs) {
    const end = Date.now() + Math.min(Math.max(waitMs, 0), MAX_HOLD_MS);
    for (;;) {
      const st = await this.status(uid, id);
      if (st.status !== 'pending' || Date.now() >= end) return st;
      await sleep(POLL_MS);
    }
  }

  async status(uid, id) {
    const [r] = await this.db.query('SELECT status, auto, reason FROM approvals WHERE id = $1 AND user_id = $2', [id, uid]);
    if (!r) throw err(404, 'no such approval');
    return { status: r.status, auto: r.auto, reason: r.auto ? r.reason : '' };   // the reason is only passed on to the agent for rule-based answers
  }

  /** The hook reports what became of it: used (it passed your decision on) or expired (it stopped waiting). */
  async finish(uid, id, status) {
    if (!['used', 'expired'].includes(status)) throw err(400, 'status must be used or expired');
    await this.db.query(`UPDATE approvals SET status = $3 WHERE id = $1 AND user_id = $2 AND status IN ('pending', 'allowed', 'denied')`, [id, uid, status]);
  }

  /**
   * A Claude judge's opinion on a request the rules could not settle (sent by the hook that is waiting for it).
   * Whatever the judge says, this re-runs the rules first: a dangerous request is never approved here, and a judge
   * can only ever approve (in Auto mode) or advise. It cannot deny on its own.
   */
  async judge(uid, id, decision, reason) {
    if (!['allow', 'deny', 'escalate'].includes(decision)) throw err(400, 'decision must be allow, deny or escalate');
    const [a] = await this.db.query('SELECT id, session_id, tool, detail, status, judged FROM approvals WHERE id = $1 AND user_id = $2', [id, uid]);
    if (!a) throw err(404, 'no such approval');
    if (a.status !== 'pending' || a.judged) return { applied: false, why: 'not waiting for a judge' };
    const [sess] = await this.db.query('SELECT cwd FROM sessions WHERE id = $1', [a.session_id]);
    const tri = await this.manager.triage(uid, { sessionId: a.session_id, tool: a.tool, detail: a.detail, cwd: sess?.cwd || '' });
    if (tri.off) return { applied: false, why: tri.unmanaged ? 'the manager does not work on this conversation' : 'the manager is off' };
    const soft = tri.risk === 'danger' && !tri.extreme;
    if (tri.risk === 'danger' && !(tri.goal && soft)) return { applied: false, why: 'dangerous requests always go to you' };
    if (tri.verdict !== 'ask' || String(tri.rule || '').startsWith('custom:')) return { applied: false, why: 'your rules decide this one' };
    const text = clip(String(reason ?? '').replace(/\s+/g, ' ').trim(), 200) || 'no reason given';
    const now = Date.now();
    const brief = `${a.tool}: ${clip(a.detail, 160)}`;
    await this.db.query('UPDATE approvals SET judged = true WHERE id = $1', [id]);
    // a session with a goal: the manager's verdict is the answer (allow or deny), unless it is unsure
    if (tri.goal && (decision === 'allow' || decision === 'deny')) {
      const status = decision === 'allow' ? 'allowed' : 'denied';
      const r = await this.db.query(
        `UPDATE approvals SET status = $2, decided_at = $3, auto = true, reason = $4, risk = $5, suggestion = $6 WHERE id = $1 AND status = 'pending' RETURNING id`,
        [id, status, now, `Manager: ${text}`, decision === 'allow' ? 'low' : (tri.risk || 'normal'), decision]);
      if (!r.length) return { applied: false, why: 'answered meanwhile' };
      await this.manager.annotate(id, { suggestion: decision, reason: `Claude: ${text}`, decision, decidedBy: 'claude' });
      await this.manager.note(uid, a.session_id, decision === 'allow' ? 'approved' : 'denied', `${decision === 'allow' ? 'Approved' : 'Denied'} ${brief} (${text})`);
      return { applied: decision === 'allow' ? 'approved' : 'denied' };
    }
    if (decision === 'allow' && tri.mode === 'auto') {
      const r = await this.db.query(
        `UPDATE approvals SET status = 'allowed', decided_at = $2, auto = true, reason = $3, risk = 'low', suggestion = 'allow' WHERE id = $1 AND status = 'pending' RETURNING id`,
        [id, now, `Claude: ${text}`]);
      if (!r.length) return { applied: false, why: 'answered meanwhile' };
      await this.manager.annotate(id, { suggestion: 'allow', reason: `Claude: ${text}`, decision: 'allow', decidedBy: 'claude' });
      return { applied: 'approved' };
    }
    const suggestion = decision === 'allow' ? 'allow' : decision === 'deny' ? 'deny' : null;
    const shown = decision === 'escalate' ? `Claude was unsure: ${text}` : `Claude: ${text}`;
    await this.db.query('UPDATE approvals SET suggestion = $2, reason = $3 WHERE id = $1', [id, suggestion, shown]);
    await this.manager.annotate(id, { suggestion, reason: shown });
    if (tri.goal && decision === 'escalate') await this.manager.note(uid, a.session_id, 'needs_you', `Waiting for you: ${brief} (${text})`);
    return { applied: decision === 'escalate' ? 'escalated' : 'suggested' };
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

  /**
   * "Approve 12" said to the manager in chat. Only for a conversation you handed it, never for a dangerous request or one
   * your own rules block, and only while the agent is still waiting.
   */
  async chatDecide(uid, id, decision) {
    const [a] = await this.db.query(`SELECT id, session_id, tool, detail, status FROM approvals WHERE id = $1 AND user_id = $2`, [id, uid]);
    if (!a || a.status !== 'pending') throw err(404, `request ${id} is not waiting any more`);
    if (!(await this.manager.isManaged(uid, a.session_id))) throw err(403, 'that is not one of the conversations the manager works on');
    if (decision === 'allow') {
      const [sess] = await this.db.query('SELECT cwd FROM sessions WHERE id = $1', [a.session_id]);
      const v = await this.manager.assess(uid, { tool: a.tool, detail: a.detail, cwd: sess?.cwd || '' });
      if (v.risk === 'danger') throw err(403, `request ${id} looks risky (${v.reason}): only you can approve it`);
      if (v.verdict === 'deny') throw err(403, `your own rule blocks request ${id}: ${v.reason}`);
    }
    await this.decide(uid, id, decision, 'chat');
  }

  async pending(uid) {
    const rows = await this.db.query(
      `SELECT a.id, a.session_id, a.tool, a.detail, a.at, a.risk, a.suggestion, a.reason, a.judged, s.agent, s.cwd FROM approvals a LEFT JOIN sessions s ON s.id = a.session_id
        WHERE a.user_id = $1 AND a.status = 'pending' AND a.at > $2 ORDER BY a.at DESC LIMIT 20`, [uid, Date.now() - WAIT_MS]);
    return rows.map((r) => ({
      id: r.id, session: r.session_id, agent: r.agent || r.session_id.split(':')[1], project: basename(r.cwd || '') || 'session',
      tool: r.tool, detail: r.detail, at: r.at, risk: r.risk || null, suggestion: r.suggestion || null, reason: r.reason || '', judged: Boolean(r.judged),
    }));
  }

  async decide(uid, id, decision, decidedBy = 'you') {
    if (!['allow', 'deny'].includes(decision)) throw err(400, 'decision must be allow or deny');
    const r = await this.db.query(
      `UPDATE approvals SET status = $3, decided_at = $4 WHERE id = $1 AND user_id = $2 AND status = 'pending' AND at > $5 RETURNING id`,
      [id, uid, decision === 'allow' ? 'allowed' : 'denied', Date.now(), Date.now() - WAIT_MS]);
    if (!r.length) throw err(404, 'that request is no longer waiting: answer it in the agent window');
    await this.manager?.settle(id, decision, decidedBy);
  }
}
