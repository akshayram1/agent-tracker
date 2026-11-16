// The manager: your mode (off / suggest / auto), which built-in safe classes are on, your own rules,
// and a log of what happened to every permission request. The judging itself lives in policy.mjs.
import { basename } from 'node:path';
import { classify, CLASSES, DEFAULT_CLASSES } from './policy.mjs';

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
    return { mode, engine, instructions, off: false, ...verdict };
  }

  /** What a Claude judge on your Mac is shown besides the request: your standing instructions and your recent answers. */
  async judgeBrief(uid, tri, cwd) {
    const recent = (await this.db.query(
      `SELECT tool, detail, decision FROM manager_log WHERE user_id = $1 AND decided_by = 'you' AND decision IS NOT NULL ORDER BY id DESC LIMIT 8`, [uid]))
      .map((r) => ({ tool: r.tool, detail: clip(r.detail, 160), decision: r.decision }));
    return { instructions: tri.instructions || '', recent, project: basename(cwd || '') || 'session', cwd: cwd || '' };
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
    await this.db.query(
      `UPDATE manager_log SET decision = $2, decided_by = $3 WHERE approval_id = $1 AND decided_by IS NULL`,
      [approvalId, decision, decidedBy]);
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
  }
}
