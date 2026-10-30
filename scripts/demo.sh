#!/usr/bin/env bash
# Seed the hub with a realistic day of agent activity so the calendar has something to show.
#   scripts/demo.sh [hub-url]      (AGENT_CAL_TOKEN is used if set)
set -eu
URL="${1:-${AGENT_CAL_URL:-http://127.0.0.1:4577}}"
now=$(( $(date +%s) * 1000 ))
min() { echo $(( now - $1 * 60000 )); }

send() {   # agent hook session cwd minutes-ago [tool detail prompt usage-json]
  jq -cn --arg agent "$1" --arg hook "$2" --arg session "$3" --arg cwd "$4" --argjson ts "$(min "$5")" \
    --arg tool "${6:-}" --arg detail "${7:-}" --arg prompt "${8:-}" --argjson usage "${9:-null}" --arg final "${10:-}" \
    '{agent:$agent,hook:$hook,session:$session,cwd:$cwd,tool:$tool,detail:$detail,prompt:$prompt,ts:$ts}
     + (if $usage then {usage:$usage} else {} end) + (if $final != "" then {final:$final} else {} end)' |
    curl -sS -f -m 4 -o /dev/null -X POST "$URL/events" -H 'content-type: application/json' \
      ${AGENT_CAL_TOKEN:+-H "authorization: Bearer $AGENT_CAL_TOKEN"} --data @-
}

# Claude: two finished turns, then one waiting for approval
C=demo-claude; P=/Users/me/work/api-service
send claude SessionStart $C $P 300
send claude UserPromptSubmit $C $P 290 "" "" "add rate limiting to the login endpoint"
for m in 280 270 255 240; do send claude PreToolUse $C $P $m Edit src/auth/login.ts; done
send claude Stop $C $P 225 "" "" "" '[{"model":"claude-opus-5-5","input":800,"output":42000,"cache_write_5m":0,"cache_write_1h":2900000,"cache_read":310000}]' $'Done. I added a sliding-window rate limiter (5 attempts per minute) to `/login` in `src/auth/login.ts`.\n\nShould I also apply it to `/register` and `/reset-password`?'
send claude UserPromptSubmit $C $P 150 "" "" "write tests for the rate limiter"
for m in 140 120 100; do send claude PreToolUse $C $P $m Bash "npm test"; done
send claude Stop $C $P 85 "" "" "" '[{"model":"claude-opus-5-5","input":1500,"output":98000,"cache_write_5m":0,"cache_write_1h":7400000,"cache_read":520000}]' $'All tests pass: 14 passed, 0 failed.\n\n```\nnpm test\n  ✓ blocks the 6th request\n  ✓ window resets after 60s\n```\nWant me to open a PR?'
send claude UserPromptSubmit $C $P 20 "" "" "clean up the build output"
send claude PreToolUse $C $P 12 Bash "rm -rf dist build"
send claude PermissionRequest $C $P 10 Bash "rm -rf dist build"

# Cursor: one long turn that finished, one running right now
U=demo-cursor; W=/Users/me/personal/portfolio
send cursor beforeSubmitPrompt $U $W 200 "" "" "redesign the hero section"
for m in 190 170 150 130 110; do send cursor afterFileEdit $U $W $m "" src/Hero.tsx; done
send cursor stop $U $W 95
send cursor beforeSubmitPrompt $U $W 18 "" "" "fix mobile layout"
send cursor afterFileEdit $U $W 3 "" src/Hero.css

# Codex: a quick run this morning
X=demo-codex; D=/Users/me/data/etl
send codex UserPromptSubmit $X $D 400 "" "" "profile the slow nightly job"
for m in 395 385 375; do send codex PreToolUse $X $D $m Bash "python profile.py"; done
send codex Stop $X $D 365 "" "" "" '[{"model":"gpt-5.6-sol","input":180000,"output":21000,"cache_write_5m":0,"cache_write_1h":0,"cache_read":1600000}]' $'The nightly job spends 71% of its time in `load_orders()`, mostly row-by-row inserts.\n\nWant me to batch them?'

echo "seeded demo data at $URL"
