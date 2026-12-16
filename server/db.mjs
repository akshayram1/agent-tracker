// One small async interface over two Postgres drivers:
//   DATABASE_URL set  -> `postgres` against Supabase (or any Postgres)   [hosted]
//   otherwise         -> PGlite, Postgres compiled to WASM, on disk       [local / tests]
// Both take $1..$n placeholders, so tracker.mjs has a single SQL dialect.
//
//   db.query(sql, params) -> rows[]
//   db.tx(async (q) => { await q(sql, params); ... })   // q has the same shape as db.query

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS sessions (
    id          TEXT PRIMARY KEY,            -- "<agent>:<session>"
    agent       TEXT NOT NULL,
    cwd         TEXT,
    prompt      TEXT,                        -- last user prompt, used to title turns
    state       TEXT NOT NULL,               -- running | waiting | idle | ended
    summary     TEXT,                        -- latest action
    started_at  BIGINT NOT NULL,             -- epoch ms
    last_at     BIGINT NOT NULL,
    ended_at    BIGINT
  );

  -- one calendar block = one turn: prompt (or first activity) until Stop
  CREATE TABLE IF NOT EXISTS turns (
    id          BIGSERIAL PRIMARY KEY,
    session_id  TEXT NOT NULL,
    started_at  BIGINT NOT NULL,
    last_at     BIGINT NOT NULL,
    ended_at    BIGINT,
    title       TEXT,
    summary     TEXT,
    tools       INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS turns_session ON turns(session_id, ended_at);
  CREATE INDEX IF NOT EXISTS turns_started ON turns(started_at);

  -- point-in-time flags shown on the calendar (approval requests)
  CREATE TABLE IF NOT EXISTS marks (
    id          BIGSERIAL PRIMARY KEY,
    session_id  TEXT NOT NULL,
    kind        TEXT NOT NULL,
    at          BIGINT NOT NULL,
    text        TEXT
  );
  CREATE INDEX IF NOT EXISTS marks_at ON marks(at);

  -- recent raw payloads, for debugging hooks; pruned in tracker.ingest
  CREATE TABLE IF NOT EXISTS raw (
    id    BIGSERIAL PRIMARY KEY,
    at    BIGINT NOT NULL,
    body  TEXT NOT NULL
  );

  -- accounts. Passwords and hook tokens are server-generated (high entropy), so an unsalted
  -- SHA-256 is enough to store them and lets login work with the password alone.
  CREATE TABLE IF NOT EXISTS users (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    pass_hash   TEXT UNIQUE,
    token_hash  TEXT UNIQUE,
    is_admin    BOOLEAN NOT NULL DEFAULT false,
    created_at  BIGINT NOT NULL
  );
  -- rows written before multi-user support belong to the owner
  ALTER TABLE sessions ADD COLUMN IF NOT EXISTS user_id TEXT NOT NULL DEFAULT 'owner';
  ALTER TABLE raw      ADD COLUMN IF NOT EXISTS user_id TEXT NOT NULL DEFAULT 'owner';
  CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id, last_at);

  -- token usage: the session keeps the latest cumulative per-model totals reported by the hook;
  -- each turn keeps the per-model growth that happened during it ({model: {tokens, cost, ...}})
  ALTER TABLE sessions ADD COLUMN IF NOT EXISTS usage TEXT;
  ALTER TABLE sessions ADD COLUMN IF NOT EXISTS tokens BIGINT NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN IF NOT EXISTS cost DOUBLE PRECISION NOT NULL DEFAULT 0;
  ALTER TABLE turns ADD COLUMN IF NOT EXISTS usage TEXT;
  ALTER TABLE turns ADD COLUMN IF NOT EXISTS tokens BIGINT NOT NULL DEFAULT 0;
  ALTER TABLE turns ADD COLUMN IF NOT EXISTS cost DOUBLE PRECISION NOT NULL DEFAULT 0;

  -- inbox: what an agent said when it stopped (role 'agent') and what you answered (role 'user').
  -- A reply is picked up by your Mac, which resumes the agent's session with it.
  CREATE TABLE IF NOT EXISTS inbox (
    id          BIGSERIAL PRIMARY KEY,
    user_id     TEXT NOT NULL,
    session_id  TEXT NOT NULL,                 -- "<user>:<agent>:<native session id>"
    role        TEXT NOT NULL,                 -- agent | user
    text        TEXT NOT NULL,
    at          BIGINT NOT NULL,
    question    BOOLEAN NOT NULL DEFAULT false,
    read        BOOLEAN NOT NULL DEFAULT false,   -- agent messages: you have opened the thread
    status      TEXT,                          -- user messages: pending | delivering | delivered | failed
    note        TEXT,
    claimed_at  BIGINT
  );
  CREATE INDEX IF NOT EXISTS inbox_thread ON inbox(user_id, session_id, at);
  CREATE INDEX IF NOT EXISTS inbox_pending ON inbox(user_id, status);
  -- a Stop hook sits waiting for a reply to this session until this time; the background delivery leaves such replies alone
  ALTER TABLE sessions ADD COLUMN IF NOT EXISTS live_until BIGINT;
  -- what a waiting agent is asking for right now (JSON: permission, a multiple-choice question or a plan); cleared once it moves on
  ALTER TABLE sessions ADD COLUMN IF NOT EXISTS need TEXT;
  -- how a reply is delivered: 'background' resumes a hidden copy of the session now; 'live' waits for the agent's own
  -- window to stop and then becomes its next instruction (Claude Code's Stop hook picks it up)
  ALTER TABLE inbox ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'background';

  -- permission prompts an agent is blocked on. The agent's PermissionRequest hook files one and waits for you to
  -- press Approve or Deny in the dashboard; if you don't in time, the agent's own prompt takes over.
  CREATE TABLE IF NOT EXISTS approvals (
    id          BIGSERIAL PRIMARY KEY,
    user_id     TEXT NOT NULL,
    session_id  TEXT NOT NULL,
    tool        TEXT,
    detail      TEXT,
    at          BIGINT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'pending',   -- pending | allowed | denied | used | expired
    decided_at  BIGINT
  );
  CREATE INDEX IF NOT EXISTS approvals_user ON approvals(user_id, status, at);

  -- "approve ahead": you allow a chat's next request(s) for a tool before the agent asks. The hook's next request
  -- that matches is answered at once. 'once' is used up by one request; 'timed' covers a safe tool until it expires.
  CREATE TABLE IF NOT EXISTS approval_rules (
    id          BIGSERIAL PRIMARY KEY,
    user_id     TEXT NOT NULL,
    session_id  TEXT NOT NULL,
    tool        TEXT NOT NULL,
    kind        TEXT NOT NULL,              -- once | timed
    created_at  BIGINT NOT NULL,
    expires_at  BIGINT NOT NULL,
    used        BOOLEAN NOT NULL DEFAULT false,
    uses        INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS approval_rules_lookup ON approval_rules(user_id, session_id, tool);

  -- the manager: fixed rules that sort permission requests, your own rules, and a log of what happened to each request
  ALTER TABLE approvals ADD COLUMN IF NOT EXISTS risk TEXT;
  ALTER TABLE approvals ADD COLUMN IF NOT EXISTS suggestion TEXT;
  ALTER TABLE approvals ADD COLUMN IF NOT EXISTS reason TEXT;
  ALTER TABLE approvals ADD COLUMN IF NOT EXISTS auto BOOLEAN NOT NULL DEFAULT false;
  CREATE TABLE IF NOT EXISTS manager_settings (
    user_id  TEXT PRIMARY KEY,
    mode     TEXT NOT NULL DEFAULT 'suggest',     -- off | suggest | auto
    classes  TEXT NOT NULL DEFAULT '{}'           -- JSON: which built-in safe classes are switched on
  );
  ALTER TABLE manager_settings ADD COLUMN IF NOT EXISTS engine TEXT NOT NULL DEFAULT 'rules';        -- rules | claude
  ALTER TABLE manager_settings ADD COLUMN IF NOT EXISTS instructions TEXT NOT NULL DEFAULT '';
  ALTER TABLE approvals ADD COLUMN IF NOT EXISTS judged BOOLEAN NOT NULL DEFAULT false;               -- a Claude judge has already looked at it
  CREATE TABLE IF NOT EXISTS manager_rules (
    id          BIGSERIAL PRIMARY KEY,
    user_id     TEXT NOT NULL,
    tool        TEXT NOT NULL,
    kind        TEXT NOT NULL,                    -- prefix | contains
    pattern     TEXT NOT NULL,
    action      TEXT NOT NULL,                    -- allow | deny | ask
    note        TEXT,
    created_at  BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS manager_log (
    id           BIGSERIAL PRIMARY KEY,
    user_id      TEXT NOT NULL,
    at           BIGINT NOT NULL,
    session_id   TEXT,
    agent        TEXT,
    project      TEXT,
    tool         TEXT,
    detail       TEXT,
    risk         TEXT,
    suggestion   TEXT,                            -- what the rules recommended: allow | deny | null
    decision     TEXT,                            -- allow | deny | null while still waiting
    decided_by   TEXT,                            -- auto | you | ahead rule | expired | null
    mode         TEXT,
    reason       TEXT,
    rule         TEXT,                            -- class:<name> | custom:<id> | null
    approval_id  BIGINT
  );
  CREATE INDEX IF NOT EXISTS manager_log_user ON manager_log(user_id, at);
  CREATE INDEX IF NOT EXISTS manager_log_approval ON manager_log(approval_id);

  -- the manager only works on the conversations you hand it: nothing else is judged, flagged, logged or answered
  CREATE TABLE IF NOT EXISTS manager_sessions (
    user_id     TEXT NOT NULL,
    session_id  TEXT NOT NULL,
    added_at    BIGINT NOT NULL,
    PRIMARY KEY (user_id, session_id)
  );
  -- chat with the manager: your messages are answered by a Claude run on your Mac (no API key)
  CREATE TABLE IF NOT EXISTS manager_chat (
    id          BIGSERIAL PRIMARY KEY,
    user_id     TEXT NOT NULL,
    role        TEXT NOT NULL,                    -- user | manager
    text        TEXT NOT NULL,
    at          BIGINT NOT NULL,
    status      TEXT,                             -- user messages: pending | working | done | failed
    note        TEXT,
    actions     TEXT,                             -- manager messages: JSON list of what was done [{type, ok, text}]
    claimed_at  BIGINT
  );
  CREATE INDEX IF NOT EXISTS manager_chat_user ON manager_chat(user_id, id);
  ALTER TABLE manager_settings ADD COLUMN IF NOT EXISTS mac_seen_at BIGINT;
  -- the manager may start new Claude sessions on your Mac and message the ones it works on (off unless you switch it on)
  ALTER TABLE manager_settings ADD COLUMN IF NOT EXISTS spawn BOOLEAN NOT NULL DEFAULT false;
  ALTER TABLE manager_settings ADD COLUMN IF NOT EXISTS mac_roots TEXT;                              -- JSON: folders your Mac lets it start sessions in
  CREATE TABLE IF NOT EXISTS manager_launches (
    id          BIGSERIAL PRIMARY KEY,
    user_id     TEXT NOT NULL,
    folder      TEXT NOT NULL,
    prompt      TEXT NOT NULL,
    at          BIGINT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'pending',  -- pending | claimed | started | failed
    note        TEXT,
    claimed_at  BIGINT,
    session_id  TEXT                              -- the conversation it became, once its first hook reports in
  );
  -- autopilot: when a session the manager started stops, its report becomes a chat item the manager answers on its own
  ALTER TABLE manager_launches ADD COLUMN IF NOT EXISTS goal TEXT;                                  -- what you asked for when it was started
  ALTER TABLE manager_launches ADD COLUMN IF NOT EXISTS auto BOOLEAN NOT NULL DEFAULT true;          -- you can switch autopilot off per session
  ALTER TABLE manager_launches ADD COLUMN IF NOT EXISTS auto_turns INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE manager_chat ADD COLUMN IF NOT EXISTS session_id TEXT;                                -- role 'session': which session reported
  ALTER TABLE manager_chat ADD COLUMN IF NOT EXISTS launch_id BIGINT;
  -- ACP: a runner on your Mac drives Claude / Codex headlessly (Agent Client Protocol) instead of opening a Terminal window
  ALTER TABLE manager_launches ADD COLUMN IF NOT EXISTS engine TEXT NOT NULL DEFAULT 'terminal';    -- terminal | acp
  ALTER TABLE manager_launches ADD COLUMN IF NOT EXISTS agent TEXT NOT NULL DEFAULT 'claude';       -- claude | codex
  ALTER TABLE manager_settings ADD COLUMN IF NOT EXISTS acp_seen_at BIGINT;                         -- the runner last asked for work
  CREATE INDEX IF NOT EXISTS manager_launches_user ON manager_launches(user_id, status);                           -- a Mac with the manager on last asked for chat messages
  -- a goal: the manager runs a whole session toward it (answers its requests, gives it the next instruction, asks you only when it must)
  ALTER TABLE manager_sessions ADD COLUMN IF NOT EXISTS goal TEXT;
  ALTER TABLE manager_sessions ADD COLUMN IF NOT EXISTS goal_status TEXT;                           -- active | done | needs_you
  ALTER TABLE manager_sessions ADD COLUMN IF NOT EXISTS goal_auto BOOLEAN NOT NULL DEFAULT true;    -- you can pause the manager on one session
  ALTER TABLE manager_sessions ADD COLUMN IF NOT EXISTS goal_turns INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE manager_sessions ADD COLUMN IF NOT EXISTS goal_note TEXT;                             -- the summary when done, the question when it needs you
  ALTER TABLE manager_sessions ADD COLUMN IF NOT EXISTS goal_at BIGINT;
  -- what the manager did for a session, in plain words: the answer to "what happened?"
  CREATE TABLE IF NOT EXISTS manager_journal (
    id          BIGSERIAL PRIMARY KEY,
    user_id     TEXT NOT NULL,
    session_id  TEXT NOT NULL,
    at          BIGINT NOT NULL,
    kind        TEXT NOT NULL,                    -- goal | approved | denied | needs_you | report | sent | done | note
    text        TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS manager_journal_session ON manager_journal(user_id, session_id, id);

  -- the reply a session is writing right now: one row per session, overwritten as it grows, deleted when the turn ends
  CREATE TABLE IF NOT EXISTS inbox_live (
    session_id  TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL,
    text        TEXT NOT NULL DEFAULT '',
    tool        TEXT NOT NULL DEFAULT '',
    at          BIGINT NOT NULL
  );
`;

// Supabase also serves every table in "public" over its REST API to the anon and authenticated roles. The hub never uses
// that API (it connects as the table owner, which RLS does not restrict), so: row-level security on with no policies, and no
// grants for those roles. Runs on every start, so tables added later are covered too. Skipped where those roles don't exist.
const LOCKDOWN = `
DO $$ DECLARE t text; BEGIN
  FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relrowsecurity LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;
  END IF;
END $$;
`;

const INT8 = 20;
const toNumber = (v) => (v === null ? null : Number(v));

async function openPostgres(url) {
  const { default: postgres } = await import('postgres');
  // Supabase's pooler (port 6543, transaction mode) does not support prepared statements.
  const sql = postgres(url, {
    prepare: false, max: 1, idle_timeout: 20, connect_timeout: 10, onnotice: () => {},
    types: { bigint: { to: INT8, from: [INT8], serialize: String, parse: toNumber } },
  });
  const wrap = (c) => (text, params = []) => c.unsafe(text, params).then((r) => [...r]);
  await sql.unsafe(SCHEMA);
  await sql.unsafe(LOCKDOWN);
  return { query: wrap(sql), tx: (fn) => sql.begin((t) => fn(wrap(t))), close: () => sql.end() };
}

async function openPglite(dir) {
  const { PGlite } = await import('@electric-sql/pglite');
  const { mkdirSync } = await import('node:fs');
  if (dir !== 'memory://') mkdirSync(dir, { recursive: true });
  const pg = new PGlite(dir, { parsers: { [INT8]: toNumber } });
  await pg.exec(SCHEMA);
  const wrap = (c) => (text, params = []) => c.query(text, params).then((r) => r.rows);
  return { query: wrap(pg), tx: (fn) => pg.transaction((t) => fn(wrap(t))), close: () => pg.close() };
}

/** @param {{url?: string, dir?: string}} opts */
export function openDb({ url, dir }) {
  return url ? openPostgres(url) : openPglite(dir || 'memory://');
}
