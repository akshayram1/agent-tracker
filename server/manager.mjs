// The manager: your mode (off / suggest / auto), which built-in safe classes are on, your own rules,
// and a log of what happened to every permission request. The judging itself lives in policy.mjs.
import { basename } from 'node:path';
import { classify, CLASSES, DEFAULT_CLASSES } from './policy.mjs';

export const MAX_GOAL = 1500;
const MAX_JOURNAL = 200;                       // entries kept per session

const MODES = new Set(['off', 'suggest', 'auto']);
const ENGINES = new Set(['rules', 'claude']);
const MAX_INSTRUCTIONS = 2000;
const MAX_RULES = 50;
const err = (status, message) => Object.assign(new Error(message), { status });
const clip = (s, n) => String(s ?? '').slice(0, n);
const parse = (j) => { try { const v = JSON.parse(j || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };

export class Manager {
  constructor(db) { this.db = db; }

  async settings(uid) {
    const [r] = await this.db.query('SELECT mode, classes, engine, instructions, spawn, mac_roots FROM manager_settings WHERE user_id = $1', [uid]);
    const saved = parse(r?.classes);
    const classes = {};
    for (const k of Object.keys(CLASSES)) classes[k] = typeof saved[k] === 'boolean' ? saved[k] : DEFAULT_CLASSES[k];
    let macRoots = [];
    try { macRoots = JSON.parse(r?.mac_roots || '[]'); } catch { /* keep empty */ }
    return { mode: r?.mode || 'suggest', classes, engine: r?.engine || 'rules', instructions: r?.instructions || '', spawn: Boolean(r?.spawn), macRoots };
  }

  async setSettings(uid, { mode, classes, engine, instructions, spawn }) {
    const cur = await this.settings(uid);
    if (mode !== undefined && !MODES.has(mode)) throw err(400, 'mode must be off, suggest or auto');
    if (engine !== undefined && !ENGINES.has(engine)) throw err(400, 'engine must be rules or claude');
    if (instructions !== undefined && String(instructions).length > MAX_INSTRUCTIONS) throw err(400, `instructions are limited to ${MAX_INSTRUCTIONS} characters`);
    const next = { mode: mode ?? cur.mode, classes: { ...cur.classes }, engine: engine ?? cur.engine,
      instructions: instructions === undefined ? cur.instructions : String(instructions).trim(), spawn: spawn === undefined ? cur.spawn : Boolean(spawn) };
    for (const [k, v] of Object.entries(classes || {})) {
      if (!(k in CLASSES)) throw err(400, `unknown class ${k}`);
      next.classes[k] = Boolean(v);
    }
    await this.db.query(
      `INSERT INTO manager_settings (user_id, mode, classes, engine, instructions, spawn) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (user_id) DO UPDATE SET mode = EXCLUDED.mode, classes = EXCLUDED.classes, engine = EXCLUDED.engine, instructions = EXCLUDED.instructions, spawn = EXCLUDED.spawn`,
      [uid, next.mode, JSON.stringify(next.classes), next.engine, next.instructions, next.spawn]);
    return { ...next, macRoots: cur.macRoots };
  }

  async rules(uid) {
    return (await this.db.query(
      'SELECT id, tool, kind, pattern, action, note, created_at FROM manager_rules WHERE user_id = $1 ORDER BY id', [uid]))
      .map((r) => ({ id: Number(r.id), tool: r.tool, kind: r.kind, pattern: r.pattern, action: r.action, note: r.note || '', createdAt: r.created_at }));
  }

  async addRule(uid, { tool, kind, pattern, action, note }) {
    const t = clip(tool, 60).trim(), p = clip(pattern, 200).trim();
    if (!t) throw err(400, 'which tool? (or * for any)');
    if (!['prefix', 'contains'].includes(kind)) throw err(400, 'kind must be prefix or contains');
    if (!p) throw err(400, 'write the text to match');
    if (!['allow', 'deny', 'ask'].includes(action)) throw err(400, 'action must be allow, deny or ask');
    // an allow rule that matches almost everything would be a switch-off for all safety checks
    if (action === 'allow' && (t === '*' || p.length < 3)) throw err(400, 'an allow rule needs a specific tool and at least 3 characters to match');
    if ((await this.rules(uid)).length >= MAX_RULES) throw err(400, `at most ${MAX_RULES} rules`);
    const [r] = await this.db.query(
      'INSERT INTO manager_rules (user_id, tool, kind, pattern, action, note, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
      [uid, t, kind, p, action, clip(note, 200).trim(), Date.now()]);
    return { id: Number(r.id) };
  }

  async deleteRule(uid, id) {
    const r = await this.db.query('DELETE FROM manager_rules WHERE id = $1 AND user_id = $2 RETURNING id', [id, uid]);
    if (!r.length) throw err(404, 'no such rule');
  }

  /** Which conversations the manager works on. Empty means none: it never touches a session you did not hand it. */
  async managedIds(uid) {
    return new Set((await this.db.query('SELECT session_id FROM manager_sessions WHERE user_id = $1', [uid])).map((r) => r.session_id));
  }

  async isManaged(uid, sessionId) {
    if (!sessionId) return false;
    return (await this.db.query('SELECT 1 FROM manager_sessions WHERE user_id = $1 AND session_id = $2', [uid, sessionId])).length > 0;
  }

  async setManaged(uid, sessionId, on) {
    if (on) {
      const [s] = await this.db.query('SELECT id FROM sessions WHERE id = $1 AND user_id = $2', [sessionId, uid]);
      if (!s) throw err(404, 'no such conversation');
      await this.db.query(
        'INSERT INTO manager_sessions (user_id, session_id, added_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [uid, sessionId, Date.now()]);
    } else {
      await this.db.query('DELETE FROM manager_sessions WHERE user_id = $1 AND session_id = $2', [uid, sessionId]);
    }
  }

  // ── goals: the manager runs a whole session toward what you asked for ──────────────────────────────────────────────

  async goalOf(uid, sessionId) {
    if (!sessionId) return null;
    const [r] = await this.db.query(
      'SELECT goal, goal_status, goal_auto, goal_turns, goal_note, goal_at FROM manager_sessions WHERE user_id = $1 AND session_id = $2', [uid, sessionId]);
    if (!r || !r.goal) return null;
    return { goal: r.goal, status: r.goal_status || 'active', auto: Boolean(r.goal_auto), turns: Number(r.goal_turns) || 0, note: r.goal_note || '', at: r.goal_at };
  }

  /** Give a session a goal (or clear it with an empty one). The session must already be handed to the manager. */
  async setGoal(uid, sessionId, goal, { auto = true } = {}) {
    if (!(await this.isManaged(uid, sessionId))) throw err(403, 'switch this conversation on for the manager first');
    const text = clip(String(goal ?? '').replace(/\u0000/g, '').trim(), MAX_GOAL);
    if (!text) {
      await this.db.query(`UPDATE manager_sessions SET goal = NULL, goal_status = NULL, goal_turns = 0, goal_note = NULL, goal_at = NULL WHERE user_id = $1 AND session_id = $2`, [uid, sessionId]);
      await this.note(uid, sessionId, 'goal', 'Goal cleared: the manager no longer drives this session.');
      return { cleared: true };
    }
    await this.db.query(
      `UPDATE manager_sessions SET goal = $3, goal_status = 'active', goal_auto = $4, goal_turns = 0, goal_note = NULL, goal_at = $5 WHERE user_id = $1 AND session_id = $2`,
      [uid, sessionId, text, Boolean(auto), Date.now()]);
    await this.note(uid, sessionId, 'goal', `Goal set: ${clip(text, 300)}`);
    return { goal: text };
  }

  /** The manager says the goal is done, or that it needs you. */
  async finishGoal(uid, sessionId, status, note) {
    const st = status === 'done' ? 'done' : 'needs_you';
    const r = await this.db.query(
      `UPDATE manager_sessions SET goal_status = $3, goal_note = $4 WHERE user_id = $1 AND session_id = $2 AND goal IS NOT NULL AND goal_status = 'active' RETURNING session_id`,
      [uid, sessionId, st, clip(note, 600)]);
    if (r.length) await this.note(uid, sessionId, st === 'done' ? 'done' : 'needs_you', st === 'done' ? `Goal reached: ${clip(note, 400) || 'done'}` : `Needs you: ${clip(note, 400)}`);
    return r.length > 0;
  }

  async note(uid, sessionId, kind, text) {
    if (!sessionId || !text) return;
    await this.db.query('INSERT INTO manager_journal (user_id, session_id, at, kind, text) VALUES ($1, $2, $3, $4, $5)', [uid, sessionId, Date.now(), kind, clip(text, 700)]);
    await this.db.query(
      `DELETE FROM manager_journal WHERE user_id = $1 AND session_id = $2 AND id < (SELECT COALESCE(MIN(id), 0) FROM (SELECT id FROM manager_journal WHERE user_id = $1 AND session_id = $2 ORDER BY id DESC LIMIT ${MAX_JOURNAL}) k)`,
      [uid, sessionId]);
  }

  async journal(uid, sessionId, limit = 40) {
    return (await this.db.query(
      'SELECT id, at, kind, text FROM manager_journal WHERE user_id = $1 AND session_id = $2 ORDER BY id DESC LIMIT $3', [uid, sessionId, Math.min(Math.max(limit, 1), 100)]))
      .reverse().map((r) => ({ id: Number(r.id), at: r.at, kind: r.kind, text: r.text }));
  }

  /** The rules' view of a request whatever the mode (used when you tell the manager in chat to approve something). */
  async assess(uid, req) {
    const { classes } = await this.settings(uid);
    return classify(req, classes, await this.rules(uid));
  }

  /** Judge a request. mode 'off' skips judging so nothing about the request changes; so does a session that is not yours to hand over. */
  async triage(uid, req) {
    const { mode, classes, engine, instructions } = await this.settings(uid);
    if (mode === 'off') return { mode, off: true };
    if (!(await this.isManaged(uid, req.sessionId))) return { mode, off: true, unmanaged: true };
    const verdict = classify(req, classes, await this.rules(uid));
    const g = await this.goalOf(uid, req.sessionId);
    const goal = g && g.status === 'active' && g.auto && mode !== 'off' ? g.goal : null;
    return { mode, engine, instructions, off: false, goal, ...verdict };
  }

  /** What a Claude judge on your Mac is shown besides the request: your standing instructions and your recent answers. */
  async judgeBrief(uid, tri, cwd) {
    const recent = (await this.db.query(
      `SELECT tool, detail, decision FROM manager_log WHERE user_id = $1 AND decided_by = 'you' AND decision IS NOT NULL ORDER BY id DESC LIMIT 8`, [uid]))
      .map((r) => ({ tool: r.tool, detail: clip(r.detail, 160), decision: r.decision }));
    return { instructions: tri.instructions || '', recent, project: basename(cwd || '') || 'session', cwd: cwd || '', ...(tri.goal ? { goal: tri.goal, goalMode: true, soft: tri.risk === 'danger' } : {}) };
  }

  /** The judge's view, recorded next to the request it looked at. */
  async annotate(approvalId, { suggestion, reason, decision, decidedBy }) {
    await this.db.query(
      `UPDATE manager_log SET suggestion = COALESCE($2, suggestion), reason = COALESCE($3, reason),
              decision = COALESCE($4, decision), decided_by = COALESCE($5, decided_by)
        WHERE approval_id = $1 AND decided_by IS NULL`,
      [approvalId, suggestion ?? null, reason ? clip(reason, 200) : null, decision ?? null, decidedBy ?? null]);
  }

  async record(uid, { sessionId, agent, cwd, tool, detail, tri, decision, decidedBy, approvalId }) {
    await this.db.query(
      `INSERT INTO manager_log (user_id, at, session_id, agent, project, tool, detail, risk, suggestion, decision, decided_by, mode, reason, rule, approval_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [uid, Date.now(), sessionId, agent, basename(cwd || '') || 'session', clip(tool, 60), clip(detail, 400), tri?.risk || null,
       tri ? (tri.verdict === 'allow' ? 'allow' : tri.verdict === 'deny' ? 'deny' : null) : null,
       decision || null, decidedBy || null, tri?.mode || null, clip(tri?.reason, 200), tri?.rule || null, approvalId || null]);
  }

  /** A person (or the expiry) settled a request that was waiting. */
  async settle(approvalId, decision, decidedBy) {
    const done = await this.db.query(
      `UPDATE manager_log SET decision = $2, decided_by = $3 WHERE approval_id = $1 AND decided_by IS NULL RETURNING user_id, session_id, tool, detail`,
      [approvalId, decision, decidedBy]);
    // you settled a request on a session the manager is driving: it belongs in that session's story
    if (done.length && decidedBy === 'you') {
      const g = await this.goalOf(done[0].user_id, done[0].session_id);
      if (g) await this.note(done[0].user_id, done[0].session_id, decision === 'allow' ? 'approved' : 'denied', `You ${decision === 'allow' ? 'approved' : 'denied'} ${done[0].tool}: ${clip(done[0].detail, 160)}`);
    }
  }

  async log(uid, limit = 50) {
    return (await this.db.query(
      `SELECT l.id, l.at, l.session_id, l.agent, l.project, l.tool, l.detail, l.risk, l.suggestion, l.decision, l.decided_by, l.mode, l.reason, l.rule, a.status AS astatus
         FROM manager_log l LEFT JOIN approvals a ON a.id = l.approval_id
        WHERE l.user_id = $1 ORDER BY l.id DESC LIMIT $2`, [uid, Math.min(Math.max(limit, 1), 200)]))
      .map((r) => ({ id: Number(r.id), at: r.at, session: r.session_id, agent: r.agent, project: r.project, tool: r.tool, detail: r.detail, risk: r.risk,
        suggestion: r.suggestion, decision: r.decision, mode: r.mode, reason: r.reason, rule: r.rule,
        // nobody settled it and it is no longer waiting: it timed out or the turn moved on
        decidedBy: r.decided_by || (r.astatus === 'pending' ? null : 'expired') }));
  }

  /** How much the rules took off your hands, and how often you agreed with what they suggested. */
  async stats(uid, since) {
    const [r] = await this.db.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE decided_by = 'auto')::int AS auto,
              COUNT(*) FILTER (WHERE decided_by IN ('claude', 'chat'))::int AS claude,
              COUNT(*) FILTER (WHERE decided_by = 'you')::int AS you,
              COUNT(*) FILTER (WHERE decided_by = 'you' AND suggestion IS NOT NULL)::int AS suggested,
              COUNT(*) FILTER (WHERE decided_by = 'you' AND suggestion IS NOT NULL AND suggestion = decision)::int AS agreed,
              COUNT(*) FILTER (WHERE risk = 'danger')::int AS risky
         FROM manager_log WHERE user_id = $1 AND at >= $2`, [uid, since]);
    return r;
  }

  /** "Stop auto-approving this": switch off the class, or delete the rule, that approved a logged request. */
  async stop(uid, logId) {
    const [row] = await this.db.query('SELECT rule FROM manager_log WHERE id = $1 AND user_id = $2', [logId, uid]);
    if (!row) throw err(404, 'no such entry');
    const [kind, name] = String(row.rule || '').split(':');
    if (kind === 'class' && name in CLASSES) { await this.setSettings(uid, { classes: { [name]: false } }); return { stopped: `class:${name}` }; }
    if (kind === 'custom') { await this.deleteRule(uid, Number(name)); return { stopped: `rule ${name}` }; }
    throw err(400, 'that one was not approved by a rule');
  }

  async removeUser(q, uid) {
    await q('DELETE FROM manager_log WHERE user_id = $1', [uid]);
    await q('DELETE FROM manager_rules WHERE user_id = $1', [uid]);
    await q('DELETE FROM manager_settings WHERE user_id = $1', [uid]);
    await q('DELETE FROM manager_sessions WHERE user_id = $1', [uid]);
    await q('DELETE FROM manager_chat WHERE user_id = $1', [uid]);
    await q('DELETE FROM manager_launches WHERE user_id = $1', [uid]);
    await q('DELETE FROM manager_journal WHERE user_id = $1', [uid]);
  }
}
