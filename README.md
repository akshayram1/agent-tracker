# Agent Tracker

A live timeline of what your AI coding agents are doing (**Claude Code, Cursor, Codex and Grok Build**), and the moment one needs your approval.

```
your Mac                                   hosted hub (Vercel + Supabase)
Claude Code ─┐                            ┌─ login (one password per person)
Cursor ──────┼─ hooks ─► agent-cal.sh ────┼─ per-user timeline, calendar, approval alerts
Codex ───────┘   (redacts, never blocks)  └─ admin: add users, auto-generated passwords
```

- Each **turn** (prompt → done) is a bar on the timeline; a permission request is a red **!**.
- Every person has their **own auto-generated password** and sees **only their own agents**.
- **Token and dollar usage** per agent and model (Claude Code and Codex): when a turn ends, the hook reads the session's local transcript (Claude) or rollout log (Codex) and sends only the token totals. The dashboard prices them at API list rates ("API-equivalent", since subscriptions aren't billed per token). Prices live in `server/prices.mjs`; override them with `AGENT_TRACKER_PRICES`. Cursor doesn't expose token counts.
- Hooks send short, redacted fields only (tool name, command or file path, ≤100 chars of the prompt). Secrets such as API keys, tokens and passwords are stripped on the Mac before anything is sent.

---

## For users (clients, investors, teammates)

1. **Sign in.** Open the dashboard link you were sent and paste your password.
2. **Connect your Mac.** Click **Connect your Mac** → **Generate my install command**, then paste it into Terminal:
   ```bash
   curl -fsSL https://<hub>/install.sh | bash -s -- setup --url https://<hub> --token <your-token>
   ```
   It detects Claude Code, Cursor and Codex, asks before touching each one, backs up their settings, and keeps any hooks you already have.
3. **Start any agent session.** It shows up on your timeline within seconds.

Useful afterwards:

```bash
~/.agent-tracker/agent-cal.sh status      # hooks installed? hub reachable?
~/.agent-tracker/agent-cal.sh test        # send one test event
~/.agent-tracker/agent-cal.sh uninstall   # remove only Agent Tracker's hooks
```

Only sessions started **after** setup report.

**Codex needs no hooks.** `setup` installs a small background job (launchd, every 15 s) that reads Codex's own session logs in `~/.codex/sessions`. That covers the CLI, the ChatGPT/Codex desktop app and the editor extension, with no `/hooks` trust step and no restart, and it backfills the last 24 h. Stop it any time with `agent-cal.sh uninstall`.

---

## For the admin (you)

### Deploy (Vercel free + Supabase free)

```bash
npm install
vercel login
scripts/deploy.sh
```

`deploy.sh` generates your admin password, hook token and cookie secret into `.env.deploy` (mode 600, git-ignored), sets them as Vercel env vars, asks for the Supabase **Transaction pooler** URL (port 6543) if it is not in `.env.deploy`, deploys to the `bom1` (Mumbai) region and prints the dashboard URL.

### Add people

From the dashboard: avatar menu → **Manage users** → type a name → **Add user**. The password is generated and shown **once**, with a ready-to-send invite.

Or from the terminal:

```bash
scripts/users.sh add "Priya (investor)"   # prints the invite with the auto-generated password
scripts/users.sh list                     # who is connected, last activity
scripts/users.sh reset <id>               # new password; the old one stops working
scripts/users.sh remove <id>              # delete the user and all their data
```

Your own admin password: `grep AGENT_TRACKER_PASSWORD .env.deploy`.

### Connect your own Mac

```bash
bin/agent-cal.sh setup --dry-run   # preview every config change
bin/agent-cal.sh setup             # install (backs up each config first)
```

---

## Run locally (no accounts needed)

```bash
npm install
npm start          # http://127.0.0.1:4577, data in ./data/pglite, no login
npm run demo       # seed a sample day
npm test           # 60 end-to-end checks (server, hooks, usage, auth, multi-user, installer)
```

If `DATABASE_URL` is exported in your shell, `npm start` uses that database. Run `unset DATABASE_URL` first to stay local. The test suite unsets it for you.

---

## How it works

| Piece | File |
|---|---|
| Hook script and installer (bash + jq + curl) | `bin/agent-cal.sh` (also served at `/install.sh`) |
| HTTP handler: login, users, ingest, API | `server/app.mjs` |
| Accounts and generated passwords/tokens | `server/users.mjs` |
| Turn and approval tracking | `server/tracker.mjs`, `server/normalize.mjs` |
| Postgres (Supabase) or PGlite locally | `server/db.mjs` |
| Dashboard (timeline + calendar) | `web/index.html` |
| Vercel entry | `api/index.mjs`, `vercel.json` |
| Scripts | `scripts/deploy.sh`, `scripts/users.sh`, `scripts/demo.sh` |

Hooks installed per agent:

| Agent | File | Events |
|---|---|---|
| Claude Code | `~/.claude/settings.json` | SessionStart, UserPromptSubmit, PreToolUse, Notification, PermissionRequest, Stop, SessionEnd |
| Cursor | `~/.cursor/hooks.json` | beforeSubmitPrompt, beforeShellExecution, afterFileEdit, stop |
| Codex | none: reads `~/.codex/sessions/**/rollout-*.jsonl` via a launchd job | prompts, tool calls, turn ends, token totals |
| Grok Build | `~/.grok/hooks/agent-tracker.json` (our own file) | SessionStart, UserPromptSubmit, PreToolUse, Notification, Stop, SessionEnd |

### Security notes

- Passwords and hook tokens are generated server-side (~79-bit passwords, 192-bit tokens) and stored only as SHA-256 hashes.
- Login cookie: HttpOnly, Secure, SameSite=Lax, HMAC-signed, 30 days. Removing a user invalidates their cookie and token immediately.
- Cookie-authenticated writes must be JSON, so they can't be triggered by a cross-site form.
- Free Supabase projects pause after about a week without activity; any agent event counts as activity.

### Known limits

- Hook event names are version-dependent. Claude Code and Cursor are verified on a real Mac. Codex is read from its log files and verified on a real Mac; Grok Build follows xAI's docs, is tested with simulated payloads, and has not been run against a real install. Codex approval prompts aren't in its logs, so they don't raise the red marker. Grok also reads Claude Code's and Cursor's hook files, so the script drops those duplicate copies.
- Supabase free tier and Vercel Hobby are fine for a demo; Vercel Hobby is for non-commercial use.
