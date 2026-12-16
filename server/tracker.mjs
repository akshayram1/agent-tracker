import { basename } from 'node:path';
import { normalize } from './normalize.mjs';
import { cleanUsage, costOf } from './prices.mjs';

const RUNNING_STALE_MS = 10 * 60 * 1000;   // running with no activity this long -> "stale"
const WAITING_STALE_MS = 6 * 60 * 60 * 1000;
const DUP_MARK_MS = 15 * 1000;             // Notification + PermissionRequest fire together
const MARK_SPAN_MS = 5 * 60 * 1000;
const MIN_BLOCK_MS = 60 * 1000;
const RAW_KEEP = 2000;

const AGENTS = new Set(['claude', 'cursor', 'codex', 'grok']);

/** Prefix the inbox puts on a reply it hands to an agent (see agent-cal.sh deliver / live_reply). */
export const REPLY_PREFIX = '[Reply from your Agent Tracker inbox] ';
const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const parseList = (j) => { try { const v = JSON.parse(j || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
/** What a waiting agent asks for, cleaned to a small fixed shape (the hook already redacted and clipped it). */
export function cleanNeed(n, p = {}) {
  const t = (v, k) => String(v ?? '').slice(0, k);
  if (n && typeof n === 'object' && n.kind === 'question' && Array.isArray(n.questions)) {
    const questions = n.questions.slice(0, 4).map((q) => ({
      q: t(q?.q, 400), header: t(q?.header, 40), multi: Boolean(q?.multi),
      options: (Array.isArray(q?.options) ? q.options : []).slice(0, 8).map((o) => ({ label: t(o?.label, 100), desc: t(o?.desc, 240) })).filter((o) => o.label),
    })).filter((q) => q.q || q.options.length);
    if (questions.length) return { kind: 'question', questions };
  }
  if (n && typeof n === 'object' && n.kind === 'plan' && n.plan) return { kind: 'plan', plan: t(n.plan, 2400) };
  const detail = t((n && typeof n === 'object' && n.detail) || p.detail, 1000).trim();
  const tool = t(p.tool, 40).trim(), message = t(p.message, 240).trim();
  if (!detail && !tool && !message) return null;
  return { kind: 'permission', tool, detail, message };
}
const parseObj = (j) => { try { const v = JSON.parse(j || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };

/** An agent that stopped on a question is waiting for you: look at its last few lines. */
export const looksLikeQuestion = (t) => /\?/.test(String(t).slice(-500));

export function label(agent) {
  return { claude: 'Claude', cursor: 'Cursor', codex: 'Codex', grok: 'Grok' }[agent] || agent;
}

export class Tracker {
  /** @param db result of openDb() */
  constructor(db) { this.db = db; }

  /** Apply one hook payload. Returns the stored session id, or null if ignored. */
  async ingest(p, uid, now = Date.now(), { raw = true } = {}) {
    const agent = AGENTS.has(p.agent) ? p.agent : 'other';
    const ev = normalize(p);
    if (raw) {   // the debug log skips batched backfills: they would flush the live events out of it
      await this.db.query('INSERT INTO raw (at, body, user_id) VALUES ($1, $2, $3)', [now, JSON.stringify(p).slice(0, 4000), uid]);
      await this.db.query(
        'DELETE FROM raw WHERE id <= (SELECT COALESCE(MAX(id), 0) FROM raw) - $1::bigint', [RAW_KEEP]);
    }
    if (!ev) return null;

    const id = `${uid}:${agent}:${clip(p.session, 80) || 'unknown'}`;
    // trust the client clock only when it is plausible; otherwise use receive time
    const ts = Number.isFinite(+p.ts) && +p.ts > 0 && +p.ts <= now + 60_000 ? +p.ts : now;
    const text = clip(ev.text, 160);

    await this.db.tx(async (q) => {
      await q(
        `INSERT INTO sessions (id, agent, cwd, prompt, state, summary, started_at, last_at, user_id)
         VALUES ($1, $2, $3, '', 'idle', '', $4, $4, $5) ON CONFLICT (id) DO NOTHING`,
        [id, agent, clip(p.cwd, 300), ts, uid]);
      const [s] = await q('SELECT * FROM sessions WHERE id = $1 FOR UPDATE', [id]);
      let { cwd, prompt, state, summary, ended_at: endedAt, need } = s;
      // a permission request, question or plan: keep the richest copy (Notification follows PermissionRequest with less);
      // anything else the agent does means it moved on
      if (ev.event === 'needs_approval') {
        const n = cleanNeed(p.need, p);
        if (p.need || !need) need = n ? JSON.stringify(n) : need;
      } else need = null;
      if (p.cwd) cwd = clip(p.cwd, 300);

      let [turn] = await q(
        'SELECT id FROM turns WHERE session_id = $1 AND ended_at IS NULL ORDER BY id DESC LIMIT 1', [id]);
      const ensureTurn = async () => {
        if (!turn) {
          [turn] = await q(
            `INSERT INTO turns (session_id, started_at, last_at, title, summary)
             VALUES ($1, $2, $2, $3, $4) RETURNING id`,
            [id, ts, prompt || text || 'Working', text]);
        }
      };
      const touch = (summaryText, tools) => q(
        'UPDATE turns SET last_at = $1, summary = $2, tools = tools + $3 WHERE id = $4',
        [ts, summaryText, tools, turn.id]);
      const close = async () => {
        if (turn) await q('UPDATE turns SET ended_at = $1, last_at = $1 WHERE id = $2', [ts, turn.id]);
        turn = null;
      };

      // the agent can't still be waiting on a permission prompt once its turn ended or you typed a new prompt
      if (['done', 'end', 'prompt'].includes(ev.event)) {
        await q(`UPDATE approvals SET status = 'expired' WHERE session_id = $1 AND status = 'pending' AND at < $2`, [id, ts - 1500]);
      }
      const usage = cleanUsage(p.usage);
      if (usage) await this.applyUsage(q, s, usage, turn?.id);

      const agentSaid = async (raw) => {
        const final = String(raw ?? '').trim().slice(0, 4000);
        if (!final) return;
        // the same stop can be reported twice (hook + log sync): keep one copy
        const [dup] = await q(
          `SELECT id FROM inbox WHERE session_id = $1 AND role = 'agent' AND text = $2 AND at > $3 LIMIT 1`,
          [id, final, ts - 10 * 60_000]);
        if (dup) return;
        await q(`INSERT INTO inbox (user_id, session_id, role, text, at, question) VALUES ($1, $2, 'agent', $3, $4, $5)`,
          [uid, id, final, ts, looksLikeQuestion(final)]);
        await q('DELETE FROM inbox WHERE user_id = $1 AND at < $2', [uid, ts - 30 * 86400_000]);
      };
      // a new prompt, a finished turn or a closed session ends the reply being written
      if (['prompt', 'done', 'end'].includes(ev.event)) await q('DELETE FROM inbox_live WHERE session_id = $1', [id]);
      switch (ev.event) {
        case 'start':
          state = 'idle'; endedAt = null;
          break;
        case 'prompt': {
          // what you typed in the agent's own window becomes your side of the inbox thread. A prompt that the
          // inbox itself delivered carries a prefix and is already in the thread as your reply.
          const ask = String(p.ask ?? '').trim().slice(0, 4000);
          if (ask && !ask.startsWith(REPLY_PREFIX)) {
            const [dup] = await q(
              `SELECT id FROM inbox WHERE session_id = $1 AND role = 'user' AND text = $2 AND at > $3 LIMIT 1`,
              [id, ask, ts - 10 * 60_000]);
            if (!dup) {
              await q(`INSERT INTO inbox (user_id, session_id, role, text, at, read, status) VALUES ($1, $2, 'user', $3, $4, true, 'sent')`,
                [uid, id, ask, ts]);
              await q('DELETE FROM inbox WHERE user_id = $1 AND at < $2', [uid, ts - 30 * 86400_000]);
            }
          }
          prompt = text; endedAt = null;
          await close();                         // a new prompt supersedes an unfinished turn
          await ensureTurn();
          state = 'running'; summary = text;
          break;
        }
        case 'working':
          await ensureTurn();
          await touch(text || summary, 1);
          state = 'running'; endedAt = null;
          if (text) summary = text;
          break;
        case 'needs_approval': {
          await ensureTurn();
          await touch(text, 0);
          state = 'waiting'; endedAt = null; summary = text;
          const [m] = await q(
            `SELECT id, at, text FROM marks WHERE session_id = $1 AND kind = 'approval' ORDER BY id DESC LIMIT 1`, [id]);
          if (m && ts - m.at < DUP_MARK_MS) {
            await q('UPDATE marks SET at = $1, text = $2 WHERE id = $3', [ts, text || m.text, m.id]);
          } else {
            await q(`INSERT INTO marks (session_id, kind, at, text) VALUES ($1, 'approval', $2, $3)`, [id, ts, text]);
          }
          break;
        }
        case 'idle':
          if (turn) await touch(summary, 0);
          state = 'idle';
          break;
        case 'done': {
          await close();
          state = 'idle'; summary = text || summary;
          await agentSaid(p.final);
          break;
        }
        case 'reply':                            // Cursor's reply text: inbox only, the turn goes on until stop
          await agentSaid(p.final);
          break;
        case 'end':
          await close();
          state = 'ended'; endedAt = ts;
          break;
      }
      await q(
        `UPDATE sessions SET cwd = $1, prompt = $2, state = $3, summary = $4, last_at = $5, ended_at = $6, need = $8
          WHERE id = $7`,
        [cwd, prompt, state, summary, ts, endedAt ?? null, id, need ?? null]);
    });
    return id;
  }

  /**
   * The hook reports cumulative per-model totals for the whole session. Store them on the session
   * and credit the growth since the last report to the turn that just ran (or the latest turn).
   * A total that went down (a cleared or new transcript) resets the baseline without crediting.
   */
  async applyUsage(q, s, usage, openTurnId) {
    const prev = new Map(parseList(s.usage).map((u) => [u.model, u]));
    const delta = {};
    let tokens = 0, cost = 0;
    for (const u of usage) {
      const now = costOf(u);
      tokens += now.tokens; cost += now.cost ?? 0;
      const before = prev.get(u.model);
      const was = before ? costOf(before) : { tokens: 0, cost: 0 };
      const dTokens = now.tokens - was.tokens;
      if (dTokens <= 0) continue;
      const diff = (k) => Math.max(0, u[k] - (before?.[k] ?? 0));
      delta[u.model] = {
        tokens: dTokens, cost: now.cost == null ? null : Math.max(0, now.cost - (was.cost ?? 0)),
        input: diff('input'), output: diff('output'), cache_read: diff('cache_read'),
        cache_write: diff('cache_write_5m') + diff('cache_write_1h'),
      };
    }
    await q('UPDATE sessions SET usage = $1, tokens = $2, cost = $3 WHERE id = $4', [JSON.stringify(usage), tokens, cost, s.id]);
    if (!Object.keys(delta).length) return;

    let turnId = openTurnId;
    if (!turnId) {
      const [last] = await q('SELECT id FROM turns WHERE session_id = $1 ORDER BY id DESC LIMIT 1', [s.id]);
      turnId = last?.id;
    }
    if (!turnId) return;
    const [t] = await q('SELECT usage FROM turns WHERE id = $1', [turnId]);
    const merged = parseObj(t?.usage);
    for (const [model, d] of Object.entries(delta)) {
      const m = merged[model] ?? { tokens: 0, cost: 0, input: 0, output: 0, cache_read: 0, cache_write: 0 };
      for (const k of ['tokens', 'input', 'output', 'cache_read', 'cache_write']) m[k] += d[k];
      m.cost = d.cost == null || m.cost == null ? null : m.cost + d.cost;
      merged[model] = m;
    }
    const sum = (k) => Object.values(merged).reduce((a, m) => a + (m[k] ?? 0), 0);
    await q('UPDATE turns SET usage = $1, tokens = $2, cost = $3 WHERE id = $4',
      [JSON.stringify(merged), sum('tokens'), sum('cost'), turnId]);
  }

  /** Token and cost totals for one user since a point in time, by agent and by model. */
  async usage(uid, since) {
    const rows = await this.db.query(
      `SELECT t.usage, s.agent FROM turns t JOIN sessions s ON s.id = t.session_id
        WHERE s.user_id = $1 AND t.started_at >= $2 AND t.usage IS NOT NULL`, [uid, since]);
    const byAgent = {}, byModel = {};
    let tokens = 0, cost = 0, unpriced = false;
    for (const r of rows) {
      const a = (byAgent[r.agent] ??= { agent: r.agent, tokens: 0, cost: 0, turns: 0 });
      a.turns++;
      for (const [model, m] of Object.entries(parseObj(r.usage))) {
        const b = (byModel[model] ??= { model, agent: r.agent, tokens: 0, cost: 0, input: 0, output: 0, cache_read: 0, cache_write: 0, priced: true });
        for (const k of ['tokens', 'input', 'output', 'cache_read', 'cache_write']) b[k] += m[k] ?? 0;
        if (m.cost == null) { b.priced = false; unpriced = true; } else { b.cost += m.cost; a.cost += m.cost; cost += m.cost; }
        a.tokens += m.tokens ?? 0; tokens += m.tokens ?? 0;
      }
    }
    const desc = (x, y) => y.cost - x.cost || y.tokens - x.tokens;
    return { since, tokens, cost, unpriced, byAgent: Object.values(byAgent).sort(desc), byModel: Object.values(byModel).sort(desc) };
  }

  displayState(s, now) {
    if (s.state === 'ended' || s.ended_at) return 'ended';
    const quiet = now - s.last_at;
    if (s.state === 'running' && quiet > RUNNING_STALE_MS) return 'stale';
    if (s.state === 'waiting' && quiet > WAITING_STALE_MS) return 'stale';
    return s.state;
  }

  async sessions(uid, now = Date.now(), sinceMs = 48 * 3600 * 1000) {
    const rank = { waiting: 0, running: 1, idle: 2, stale: 3, ended: 4 };
    const rows = await this.db.query(
      `SELECT s.*, (SELECT title FROM turns t WHERE t.session_id = s.id ORDER BY t.id DESC LIMIT 1) AS turn_title,
              li.role AS last_role, li.question AS last_question, li.text AS last_text
         FROM sessions s
         LEFT JOIN LATERAL (SELECT role, question, text FROM inbox i WHERE i.user_id = s.user_id AND i.session_id = s.id
                             ORDER BY i.at DESC, i.id DESC LIMIT 1) li ON true
        WHERE s.user_id = $2 AND s.last_at >= $1 ORDER BY s.last_at DESC`, [now - sinceMs, uid]);
    return rows
      .map((s) => {
        const state = this.displayState(s, now);
        // what it wants from you: the live prompt it is blocked on, or the question it stopped on and you have not answered
        let need = state === 'waiting' ? parseObj(s.need) : null;
        if (need && !need.kind) need = null;
        if (!need && ['idle', 'stale'].includes(state) && s.last_role === 'agent' && s.last_question) need = { kind: 'reply', text: String(s.last_text || '').slice(-1500) };
        return {
          id: s.id, agent: s.agent, cwd: s.cwd, project: basename(s.cwd || '') || 'unknown',
          state, task: s.turn_title || s.prompt || '',
          summary: s.summary || '', startedAt: s.started_at, lastAt: s.last_at,
          tokens: s.tokens || 0, cost: s.cost || 0, need,
        };
      })
      .sort((a, b) => rank[a.state] - rank[b.state] || b.lastAt - a.lastAt);
  }

  /** FullCalendar event-source payload for [start, end) in epoch ms. */
  async calendar(uid, start, end, now = Date.now()) {
    const lookback = 24 * 3600 * 1000;
    const out = [];
    const turns = await this.db.query(
      `SELECT t.*, s.agent, s.cwd, s.state AS session_state, s.last_at AS session_last
         FROM turns t JOIN sessions s ON s.id = t.session_id
        WHERE s.user_id = $4 AND t.started_at < $1::bigint
          AND COALESCE(t.ended_at, t.last_at, t.started_at) >= $2::bigint - $3::bigint
        ORDER BY t.started_at`, [end, start, lookback, uid]);
    for (const t of turns) {
      const open = t.ended_at == null;
      const ds = this.displayState({ state: t.session_state, last_at: t.session_last, ended_at: null }, now);
      // an open turn grows until now, unless the session went quiet
      const live = open && (ds === 'running' || ds === 'waiting');
      const finish = open ? (live ? now : t.last_at) : t.ended_at;
      const to = Math.max(finish, t.started_at + MIN_BLOCK_MS);
      if (to <= start) continue;
      out.push({
        id: `t${t.id}`,
        title: `${label(t.agent)} · ${basename(t.cwd || '') || 'session'}`,
        start: t.started_at, end: to,
        extendedProps: {
          kind: 'turn', session: t.session_id, agent: t.agent, cwd: t.cwd, task: t.title || '', summary: t.summary || '',
          tools: t.tools, live, stale: open && !live, state: ds,
          tokens: t.tokens || 0, cost: t.cost || 0, models: Object.keys(parseObj(t.usage)),
        },
      });
    }
    const marks = await this.db.query(
      `SELECT m.*, s.agent, s.cwd, s.state AS session_state,
              (SELECT MAX(at) FROM marks x WHERE x.session_id = m.session_id AND x.kind = 'approval') AS latest_at
         FROM marks m JOIN sessions s ON s.id = m.session_id
        WHERE s.user_id = $4 AND m.at < $1::bigint AND m.at >= $2::bigint - $3::bigint ORDER BY m.at`,
      [end, start, MARK_SPAN_MS, uid]);
    for (const m of marks) {
      const pending = m.latest_at === m.at && m.session_state === 'waiting';
      out.push({
        id: `m${m.id}`,
        title: `${pending ? '⚠' : '✓'} ${label(m.agent)}: ${m.text || 'approval'}`,
        start: m.at, end: m.at + MARK_SPAN_MS,
        extendedProps: { kind: 'approval', session: m.session_id, agent: m.agent, cwd: m.cwd, task: m.text || '', pending },
      });
    }
    return out;
  }

  async rawTail(uid, n = 50) {
    const rows = await this.db.query('SELECT at, body FROM raw WHERE user_id = $2 ORDER BY id DESC LIMIT $1', [n, uid]);
    return rows.map((r) => ({ at: r.at, body: JSON.parse(r.body) }));
  }
}
