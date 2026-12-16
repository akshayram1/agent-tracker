// Chat with the manager. Your messages are queued here; a Claude run on your Mac (no API key) answers them.
//
// The Mac is handed a snapshot of ONLY the conversations you gave the manager, plus the chat so far, and sends back a
// reply and a few actions. This module checks every action again before doing it: the model never gets a direct line
// to anything. It cannot widen its own scope, approve something dangerous, or touch a conversation you did not hand over.
// If you switch it on, it may also start new Claude sessions (only in folders your Mac allows) and message the ones it works on.
// Autopilot: every time a session it started stops, that session's last message comes back here as a chat item ('session'),
// and the manager answers it on its own: the next instruction for that session, or a note to you that it is done or needs you.
// It can only message that one session from such an item (or close its goal as done / needs you), at most MAX_AUTO times,
// and you can switch it off per session.
// Goals: any session you handed the manager can have a goal. The manager then drives it end to end: it answers the session's
// permission requests (all but the extreme ones, see policy.mjs), gives it the next instruction whenever it stops, tells you when
// the goal is reached or it needs you, and keeps a journal of everything it did so it can explain what happened.
const MAX_TEXT = 1500;
const MAX_ACTIONS = 5;
const WORK_TTL_MS = 3 * 60_000;        // a message a Mac claimed but never answered goes back to the queue
const HOT_MS = 90_000;                 // after you send a message the Mac checks for the next one every couple of seconds
const MAC_FRESH_MS = 90_000;           // a Mac that asked for messages this recently counts as listening
const MAX_PENDING = 3;
const LAUNCHES_PER_HOUR = 6;           // new sessions the manager may start in an hour
const OPEN_LAUNCHES = 3;               // and how many may be on their way at once
const LAUNCH_TTL_MS = 2 * 60_000;      // a launch a Mac claimed but never reported goes back to the queue
const ACP_FRESH_MS = 45_000;            // the ACP runner on your Mac asks for work every few seconds; silent for longer = not running
const BIND_MS = 15 * 60_000;           // a started session must report in within this time to be linked to its launch
const MAX_SEND = 4000;
const MAX_AUTO = 8;                    // autopilot: reports from one started session the manager answers on its own before it asks you
const LIVE_FALLBACK_MS = 3 * 60_000;   // a manager message its window never picked up is sent in the background instead
const MGR_PREFIX = '[From your Agent Tracker manager] ';

import { basename } from 'node:path';

const err = (status, message) => Object.assign(new Error(message), { status });
const clip = (s, n) => String(s ?? '').slice(0, n);
const ago = (t, now) => { const m = Math.max(0, Math.round((now - t) / 60000)); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`; };

export class ManagerChat {
  constructor(db, manager, approvals, tracker, inbox) { this.db = db; this.manager = manager; this.approvals = approvals; this.tracker = tracker; this.inbox = inbox; this.maxTurns = MAX_AUTO; }

  async list(uid, limit = 60) {
    const rows = await this.db.query(
      `SELECT t.id, t.role, t.text, t.at, t.status, t.note, t.actions, t.session_id, s.cwd FROM (SELECT * FROM manager_chat WHERE user_id = $1 ORDER BY id DESC LIMIT $2) t
         LEFT JOIN sessions s ON s.id = t.session_id ORDER BY t.id`, [uid, limit]);
    const [m] = await this.db.query('SELECT mac_seen_at, acp_seen_at FROM manager_settings WHERE user_id = $1', [uid]);
    const now = Date.now();
    const messages = rows.map((r) => ({ id: Number(r.id), role: r.role, text: r.text, at: r.at, status: r.status || null, note: r.note || '',
      actions: r.actions ? JSON.parse(r.actions) : [], ...(r.role === 'session' ? { session: r.session_id, project: basename(r.cwd || '') || 'session' } : {}) }));
    return {
      messages,
      busy: messages.some((x) => (x.role === 'user' || x.role === 'session') && (x.status === 'pending' || x.status === 'working')),
      macListening: Boolean(m?.mac_seen_at) && now - m.mac_seen_at < MAC_FRESH_MS,
      acpRunner: Boolean(m?.acp_seen_at) && now - m.acp_seen_at < ACP_FRESH_MS,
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
        WHERE id IN (SELECT id FROM manager_launches WHERE user_id = $1 AND status = 'pending' AND engine = 'terminal' ORDER BY id LIMIT 2)
        RETURNING id, folder, prompt`, [uid, now])).map((l) => ({ id: Number(l.id), folder: l.folder, prompt: l.prompt }));
    await this.db.query(`UPDATE manager_chat SET status = 'pending', claimed_at = NULL WHERE user_id = $1 AND role IN ('user', 'session') AND status = 'working' AND claimed_at < $2`, [uid, now - WORK_TTL_MS]);
    // a message the manager queued for a window that never took it (the window was idle): run it in the background instead
    await this.db.query(
      `UPDATE inbox SET mode = 'background', note = 'its window did not take it, so it ran in the background'
        WHERE user_id = $1 AND role = 'user' AND mode = 'live' AND status = 'pending' AND at < $2 AND text LIKE $3`,
      [uid, now - LIVE_FALLBACK_MS, `${MGR_PREFIX}%`]);
    const [recent] = await this.db.query(
      `SELECT MAX(at) AS at, BOOL_OR(status = 'pending') AS waiting FROM manager_chat WHERE user_id = $1 AND role IN ('user', 'session')`, [uid]);
    const hot = Boolean(recent?.waiting) || (Boolean(recent?.at) && now - recent.at < HOT_MS);
    const [m] = await this.db.query(
      `UPDATE manager_chat SET status = 'working', claimed_at = $2
        WHERE id = (SELECT id FROM manager_chat WHERE user_id = $1 AND role IN ('user', 'session') AND status = 'pending' ORDER BY id LIMIT 1)
        RETURNING id, role, text, session_id, launch_id`, [uid, now]);
    if (!m) return { hot, launches };
    const history = (await this.db.query(
      `SELECT role, text FROM manager_chat WHERE user_id = $1 AND id < $2 ORDER BY id DESC LIMIT 8`, [uid, m.id])).reverse()
      .map((r) => ({ role: r.role === 'session' ? 'a session you started reported' : r.role, text: clip(r.text, 600) }));
    const out = { hot, launches, id: Number(m.id), kind: m.role === 'session' ? 'session' : 'user', text: m.text, history, context: await this.snapshot(uid) };
    if (m.role === 'session') {
      const [l] = m.launch_id ? await this.db.query('SELECT goal, prompt, folder FROM manager_launches WHERE id = $1 AND user_id = $2', [m.launch_id, uid]) : [];
      const [sess] = await this.db.query('SELECT cwd FROM sessions WHERE id = $1', [m.session_id]);
      const g = await this.manager.goalOf(uid, m.session_id);
      out.session = m.session_id;
      out.goal = g?.goal || l?.goal || l?.prompt || '';
      out.folder = l?.folder || sess?.cwd || '';
      out.turn = g?.turns || 0;
      out.maxTurns = MAX_AUTO;
      out.journal = (await this.manager.journal(uid, m.session_id, 14)).map((j) => `${ago(j.at, now)}: ${j.text}`);
    }
    return out;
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
      const g = await this.manager.goalOf(uid, s.id);
      if (g) {
        const cur = out.sessions[out.sessions.length - 1];
        cur.goal = g.goal; cur.goalStatus = g.status === 'needs_you' ? 'needs you' : g.status; cur.goalPaused = !g.auto; cur.automaticTurns = `${g.turns} of ${MAX_AUTO}`; cur.goalNote = g.note;
        cur.whatHappened = (await this.manager.journal(uid, s.id, 12)).map((j) => `${ago(j.at, now)}: ${j.text}`);
      }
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
    const [m] = await this.db.query(
      `SELECT id, role, text, session_id FROM manager_chat WHERE id = $1 AND user_id = $2 AND role IN ('user', 'session') AND status = 'working'`, [id, uid]);
    if (!m) throw err(404, 'that message is not waiting for an answer');
    if (failed) {
      await this.db.query(`UPDATE manager_chat SET status = 'failed', note = $2 WHERE id = $1`, [id, clip(note, 300)]);
      return { ok: true };
    }
    const results = [];
    // a session's report may only lead to a message back to that same session; everything else needs you to ask in the chat
    const ctx = m.role === 'session' ? { auto: m.session_id } : { goal: m.text };
    for (const a of (Array.isArray(actions) ? actions : []).slice(0, m.role === 'session' ? 1 : MAX_ACTIONS)) results.push(await this.run(uid, a, ctx));
    const text = clip(String(reply ?? '').trim(), 3000) || (results.length ? 'Done.' : 'I have nothing to add.');
    // a report that led to nothing: the session sits idle until you act, so say so in its story
    if (m.role === 'session' && !results.some((r) => r.ok)) await this.manager.note(uid, m.session_id, 'note', `Manager sent nothing: ${clip(text, 300)}`);
    await this.db.query(`INSERT INTO manager_chat (user_id, role, text, at, actions) VALUES ($1, 'manager', $2, $3, $4)`, [uid, text, Date.now(), JSON.stringify(results)]);
    await this.db.query(`UPDATE manager_chat SET status = 'done' WHERE id = $1`, [id]);
    return { ok: true, results };
  }

  /** Ask your Mac to open a new Claude Code window in a folder it allows, with a first instruction. */
  async startSession(uid, folder, prompt, goal = '', agent = 'claude') {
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
    const who = String(agent || 'claude').toLowerCase();
    if (who !== 'claude' && who !== 'codex') throw err(400, 'the manager can start Claude or Codex sessions');
    const [seen] = await this.db.query('SELECT acp_seen_at FROM manager_settings WHERE user_id = $1', [uid]);
    const acp = Boolean(seen?.acp_seen_at) && now - seen.acp_seen_at < ACP_FRESH_MS;
    if (who === 'codex' && !acp) throw err(409, 'Codex sessions need the ACP runner on your Mac, and it is not running (start it: agent-cal.sh acp-runner)');
    const [c] = await this.db.query(
      `SELECT COUNT(*) FILTER (WHERE at > $2)::int AS hour, COUNT(*) FILTER (WHERE status IN ('pending', 'claimed'))::int AS open FROM manager_launches WHERE user_id = $1`, [uid, now - 3600_000]);
    if (c.hour >= LAUNCHES_PER_HOUR) throw err(429, `at most ${LAUNCHES_PER_HOUR} new sessions an hour`);
    if (c.open >= OPEN_LAUNCHES) throw err(429, 'other sessions are still starting');
    const [row] = await this.db.query(
      `INSERT INTO manager_launches (user_id, folder, prompt, at, goal, engine, agent) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [uid, f, text, now, clip(goal, MAX_TEXT) || null, acp ? 'acp' : 'terminal', who]);
    return { text: `Starting ${who === 'codex' ? 'Codex' : 'Claude'} in ${f}${acp ? ' (ACP, no window)' : ''}`, launch: Number(row.id) };
  }

  /** Send the next instruction to a conversation the manager works on (into its window if it is busy, else in the background). */
  async sendTo(uid, session, text, { live: forceLive = false } = {}) {
    const settings = await this.manager.settings(uid);
    if (!settings.spawn) throw err(403, 'messaging sessions is switched off in the Manager tab');
    const sid = String(session ?? '');
    if (!(await this.manager.isManaged(uid, sid))) throw err(403, 'that is not one of the conversations the manager works on');
    const body = String(text ?? '').trim();
    if (!body) throw err(400, 'nothing to send');
    if (body.length > MAX_SEND) throw err(400, 'that message is too long');
    const s = (await this.tracker.sessions(uid, Date.now(), 14 * 24 * 3600 * 1000)).find((x) => x.id === sid);
    const live = s?.agent === 'claude' && (forceLive || ['running', 'waiting'].includes(s?.state));
    const acp = await this.inbox.isAcp(uid, sid);       // a session the ACP runner owns takes it as its next prompt
    await this.inbox.reply(uid, sid, `${MGR_PREFIX}${body}`, live ? 'live' : 'background');
    await this.manager.note(uid, sid, 'sent', `Told it: ${clip(body, 400)}`);
    return { text: `Sent to ${s?.project || 'the session'} ${acp ? '(as its next prompt, over ACP)' : forceLive ? '(into its window)' : live ? '(its window picks it up when it stops)' : '(in the background)'}` };
  }

  /**
   * The ACP runner on your Mac asks for work: sessions to start (folders it must check itself) and instructions for the
   * sessions it owns. Held open up to `wait` seconds so a new instruction arrives at once. Also tells the hub the runner is alive.
   */
  async acpClaim(uid, { roots = null, wait = 0 } = {}) {
    const r = Array.isArray(roots) ? JSON.stringify(roots.filter((x) => typeof x === 'string' && x.startsWith('/')).slice(0, 20).map((x) => clip(x, 300))) : null;
    const end = Date.now() + Math.min(Math.max(Number(wait) || 0, 0), 20) * 1000;
    for (;;) {
      const now = Date.now();
      await this.db.query(
        `INSERT INTO manager_settings (user_id, acp_seen_at, mac_roots) VALUES ($1, $2, $3)
         ON CONFLICT (user_id) DO UPDATE SET acp_seen_at = EXCLUDED.acp_seen_at, mac_roots = COALESCE(EXCLUDED.mac_roots, manager_settings.mac_roots)`, [uid, now, r]);
      await this.db.query(`UPDATE manager_launches SET status = 'pending', claimed_at = NULL WHERE user_id = $1 AND status = 'claimed' AND engine = 'acp' AND claimed_at < $2`, [uid, now - LAUNCH_TTL_MS]);
      const launches = (await this.db.query(
        `UPDATE manager_launches SET status = 'claimed', claimed_at = $2
          WHERE id IN (SELECT id FROM manager_launches WHERE user_id = $1 AND status = 'pending' AND engine = 'acp' ORDER BY id LIMIT 2)
          RETURNING id, folder, prompt, agent`, [uid, now])).map((l) => ({ id: Number(l.id), folder: l.folder, prompt: l.prompt, agent: l.agent }));
      const prompts = await this.inbox.acpClaim(uid);
      if (launches.length || prompts.length || Date.now() >= end) return { launches, prompts };
      await new Promise((ok) => setTimeout(ok, 1000));
    }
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
    if (!r.length) return;
    await this.manager.setManaged(uid, sessionId, true);
    const [l] = await this.db.query('SELECT goal, prompt, auto FROM manager_launches WHERE id = $1', [launchId]);
    const goal = clip(l?.goal || l?.prompt, 1500);
    if (!goal) return;
    await this.db.query(
      `UPDATE manager_sessions SET goal = $3, goal_status = 'active', goal_auto = $4, goal_turns = 0, goal_note = NULL, goal_at = $5 WHERE user_id = $1 AND session_id = $2`,
      [uid, sessionId, goal, Boolean(l?.auto ?? true), Date.now()]);
    await this.manager.note(uid, sessionId, 'goal', `Started by the manager. Goal: ${clip(goal, 300)}`);
  }

  async launches(uid) {
    return (await this.db.query(
      `SELECT l.id, l.folder, l.prompt, l.status, l.note, l.at, l.session_id, l.engine, l.agent, l.auto AS l_auto, l.auto_turns, ms.goal, ms.goal_status, ms.goal_auto, ms.goal_turns, ms.goal_note
         FROM manager_launches l LEFT JOIN manager_sessions ms ON ms.user_id = l.user_id AND ms.session_id = l.session_id
        WHERE l.user_id = $1 ORDER BY l.id DESC LIMIT 10`, [uid]))
      .map((l) => ({ id: Number(l.id), folder: l.folder, prompt: clip(l.prompt, 200), engine: l.engine, agent: l.agent, status: l.status, note: l.note || '', at: l.at, session: l.session_id,
        auto: Boolean(l.goal ? l.goal_auto : l.l_auto), turns: Number(l.goal ? l.goal_turns : l.auto_turns) || 0, maxTurns: MAX_AUTO,
        goalStatus: l.goal ? (l.goal_status || 'active') : null, goalNote: l.goal_note || '' }));
  }

  /** Is the manager still working on a report from this session? (its window keeps waiting for the next instruction) */
  async reportPending(uid, sessionId) {
    const [r] = await this.db.query(
      `SELECT 1 FROM manager_chat WHERE user_id = $1 AND session_id = $2 AND role = 'session' AND status IN ('pending', 'working') LIMIT 1`, [uid, sessionId]);
    return Boolean(r);
  }

  /** Switch autopilot on or off for a session the manager started (on again = a fresh set of turns). */
  async setAuto(uid, id, on) {
    const r = await this.db.query(
      `UPDATE manager_launches SET auto = $3, auto_turns = CASE WHEN $3 THEN 0 ELSE auto_turns END WHERE id = $1 AND user_id = $2 RETURNING id, session_id`, [id, uid, Boolean(on)]);
    if (!r.length) throw err(404, 'no such session');
    if (r[0].session_id) await this.setAutoFor(uid, r[0].session_id, on);
  }

  /** Pause or resume the manager on one session's goal (resuming starts a fresh set of turns and re-opens a goal that was waiting). */
  async setAutoFor(uid, sessionId, on) {
    const r = await this.db.query(
      `UPDATE manager_sessions SET goal_auto = $3, goal_turns = CASE WHEN $3 THEN 0 ELSE goal_turns END,
              goal_status = CASE WHEN $3 AND goal IS NOT NULL THEN 'active' ELSE goal_status END, goal_note = CASE WHEN $3 THEN NULL ELSE goal_note END
        WHERE user_id = $1 AND session_id = $2 AND goal IS NOT NULL RETURNING session_id`, [uid, sessionId, Boolean(on)]);
    if (r.length) await this.manager.note(uid, sessionId, 'goal', on ? 'Manager resumed driving this session.' : 'You paused the manager on this session.');
    return r.length > 0;
  }

  /** Give a session a goal, or clear it with an empty one. Needs the switch that lets the manager message sessions. */
  async setGoalFor(uid, sessionId, goal, auto = true) {
    const sid = String(sessionId ?? '');
    if (!(await this.manager.isManaged(uid, sid))) throw err(403, 'that is not one of the conversations the manager works on');
    if (String(goal ?? '').trim() && !(await this.manager.settings(uid)).spawn) throw err(403, 'switch on "Let the manager start and message sessions" in the Manager tab first');
    return this.manager.setGoal(uid, sid, goal, { auto });
  }

  /** Does the manager have a goal to drive on this session right now? (its window keeps waiting for the next instruction) */
  async goalActive(uid, sessionId) {
    const g = await this.manager.goalOf(uid, sessionId);
    if (!g || g.status !== 'active' || !g.auto || g.turns >= MAX_AUTO) return false;
    return (await this.manager.settings(uid)).spawn;
  }

  /**
   * A session stopped and said `final`. If the manager is driving it (it has a goal and the manager is not paused), queue that
   * report for the manager, which then decides the session's next instruction by itself. Returns true when it queued one.
   */
  async sessionStopped(uid, sessionId, final) {
    const text = String(final ?? '').trim();
    if (!text || !sessionId) return false;
    const g = await this.manager.goalOf(uid, sessionId);
    if (!g || g.status !== 'active' || !g.auto) return false;
    const settings = await this.manager.settings(uid);
    if (!settings.spawn) return false;
    if (g.turns >= MAX_AUTO) {
      // out of automatic turns: it is yours now (said once, in the chat and in the session's story)
      const hit = await this.db.query(
        `UPDATE manager_sessions SET goal_status = 'needs_you', goal_note = $3 WHERE user_id = $1 AND session_id = $2 AND goal_status = 'active' RETURNING session_id`,
        [uid, sessionId, `used all ${MAX_AUTO} automatic turns`]);
      if (hit.length) {
        const [sess] = await this.db.query('SELECT cwd FROM sessions WHERE id = $1', [sessionId]);
        await this.manager.note(uid, sessionId, 'needs_you', `Needs you: used all ${MAX_AUTO} automatic turns. Resume the manager on this session to give it ${MAX_AUTO} more.`);
        await this.db.query(`INSERT INTO manager_chat (user_id, role, text, at, actions) VALUES ($1, 'manager', $2, $3, '[]')`,
          [uid, `${basename(sess?.cwd || '') || 'A session'} used all ${MAX_AUTO} automatic turns, so I stopped. Its last message: ${clip(text, 600)}\nResume the manager on it (Working on, on the right) if you want ${MAX_AUTO} more.`, Date.now()]);
      }
      return false;
    }
    // already being handled: a report waiting for the manager, or a next instruction already queued for that session
    const [busy] = await this.db.query(
      `SELECT (SELECT COUNT(*) FROM manager_chat WHERE user_id = $1 AND session_id = $2 AND role = 'session' AND status IN ('pending', 'working'))::int
            + (SELECT COUNT(*) FROM inbox WHERE user_id = $1 AND session_id = $2 AND role = 'user' AND status IN ('pending', 'delivering'))::int AS n`,
      [uid, sessionId]);
    if (busy.n) return false;
    const claimed = await this.db.query(
      `UPDATE manager_sessions SET goal_turns = goal_turns + 1 WHERE user_id = $1 AND session_id = $2 AND goal_status = 'active' AND goal_turns < $3 RETURNING goal_turns`,
      [uid, sessionId, MAX_AUTO]);
    if (!claimed.length) return false;
    const [launch] = await this.db.query(`SELECT id FROM manager_launches WHERE user_id = $1 AND session_id = $2 ORDER BY id DESC LIMIT 1`, [uid, sessionId]);
    await this.manager.note(uid, sessionId, 'report', `Turn ${claimed[0].goal_turns}: it stopped and said: ${clip(text, 300)}`);
    await this.db.query(
      `INSERT INTO manager_chat (user_id, role, text, at, status, session_id, launch_id) VALUES ($1, 'session', $2, $3, 'pending', $4, $5)`,
      [uid, clip(text, 2500), Date.now(), sessionId, launch ? launch.id : null]);
    return true;
  }

  async run(uid, a, ctx = {}) {
    const type = String(a?.type || '');
    try {
      if (ctx.auto) {
        // from a session's own report: the next instruction for that same session, or closing its goal
        if (type === 'finish') {
          const done = String(a.status) === 'done';
          const note = String(done ? (a.summary ?? a.text) : (a.question ?? a.summary ?? a.text) ?? '').trim();
          const ok = await this.manager.finishGoal(uid, ctx.auto, done ? 'done' : 'needs_you', note);
          return ok ? { type, ok: true, text: done ? `Goal reached: ${clip(note, 160) || 'done'}` : `Needs you: ${clip(note, 160)}` } : { type, ok: false, text: 'that session has no open goal' };
        }
        if (type !== 'send') return { type: type || 'unknown', ok: false, text: 'from a session report I can only message that session or close its goal; ask me in the chat for anything else' };
        if (String(a.session ?? '') !== ctx.auto) return { type, ok: false, text: 'from a session report I can only message that session' };
        return { type, ok: true, ...(await this.sendTo(uid, ctx.auto, a.text, { live: true })) };
      }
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
      if (type === 'start_session') return { type, ok: true, ...(await this.startSession(uid, a.folder, a.prompt, ctx.goal, a.agent)) };
      if (type === 'send') return { type, ok: true, ...(await this.sendTo(uid, a.session, a.text)) };
      if (type === 'set_goal') {
        const r = await this.setGoalFor(uid, a.session, a.goal);
        return { type, ok: true, text: r.cleared ? 'Cleared the goal' : `Goal set: ${clip(r.goal, 120)}` };
      }
      return { type: type || 'unknown', ok: false, text: 'I can only approve, deny, add or delete a rule, start a session, message one or set its goal' };
    } catch (e) {
      return { type: type || 'unknown', ok: false, text: e.status && e.status < 500 ? e.message : 'that did not work' };
    }
  }
}
