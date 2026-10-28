import { basename } from 'node:path';
import { normalize } from './normalize.mjs';

const RUNNING_STALE_MS = 10 * 60 * 1000;   // running with no activity this long -> "stale"
const WAITING_STALE_MS = 6 * 60 * 60 * 1000;
const DUP_MARK_MS = 15 * 1000;             // Notification + PermissionRequest fire together
const MARK_SPAN_MS = 5 * 60 * 1000;
const MIN_BLOCK_MS = 60 * 1000;
const RAW_KEEP = 2000;

const AGENTS = new Set(['claude', 'cursor', 'codex']);

const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

export function label(agent) {
  return { claude: 'Claude', cursor: 'Cursor', codex: 'Codex' }[agent] || agent;
}

export class Tracker {
  /** @param db result of openDb() */
  constructor(db) { this.db = db; }

  /** Apply one hook payload. Returns the stored session id, or null if ignored. */
  async ingest(p, uid, now = Date.now()) {
    const agent = AGENTS.has(p.agent) ? p.agent : 'other';
    const ev = normalize(p);
    await this.db.query('INSERT INTO raw (at, body, user_id) VALUES ($1, $2, $3)', [now, JSON.stringify(p).slice(0, 4000), uid]);
    await this.db.query(
      'DELETE FROM raw WHERE id <= (SELECT COALESCE(MAX(id), 0) FROM raw) - $1::bigint', [RAW_KEEP]);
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
      let { cwd, prompt, state, summary, ended_at: endedAt } = s;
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

      switch (ev.event) {
        case 'start':
          state = 'idle'; endedAt = null;
          break;
        case 'prompt':
          prompt = text; endedAt = null;
          await close();                         // a new prompt supersedes an unfinished turn
          await ensureTurn();
          state = 'running'; summary = text;
          break;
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
        case 'done':
          await close();
          state = 'idle'; summary = text || summary;
          break;
        case 'end':
          await close();
          state = 'ended'; endedAt = ts;
          break;
      }
      await q(
        `UPDATE sessions SET cwd = $1, prompt = $2, state = $3, summary = $4, last_at = $5, ended_at = $6
          WHERE id = $7`,
        [cwd, prompt, state, summary, ts, endedAt ?? null, id]);
    });
    return id;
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
      `SELECT s.*, (SELECT title FROM turns t WHERE t.session_id = s.id ORDER BY t.id DESC LIMIT 1) AS turn_title
         FROM sessions s WHERE s.user_id = $2 AND s.last_at >= $1 ORDER BY s.last_at DESC`, [now - sinceMs, uid]);
    return rows
      .map((s) => ({
        id: s.id, agent: s.agent, cwd: s.cwd, project: basename(s.cwd || '') || 'unknown',
        state: this.displayState(s, now), task: s.turn_title || s.prompt || '',
        summary: s.summary || '', startedAt: s.started_at, lastAt: s.last_at,
      }))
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
