#!/usr/bin/env bash
# End-to-end check: server (in-memory Postgres) + agent-cal.sh hook script + redaction + auth.
set -u
cd "$(dirname "$0")/.."
# never let an exported production config leak into the test server (it would write to the real database)
unset DATABASE_URL AGENT_TRACKER_TOKEN AGENT_TRACKER_PASSWORD AGENT_CAL_URL AGENT_CAL_TOKEN VERCEL
PORT=$((20000 + RANDOM % 20000))
TMP="$(mktemp -d)"; trap 'kill $SRV 2>/dev/null; rm -rf "$TMP"' EXIT
fail=0
ok()  { printf '  ok   %s\n' "$1"; }
bad() { printf '  FAIL %s\n' "$1"; fail=1; }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

AGENT_TRACKER_DB_DIR=memory:// PORT=$PORT AGENT_TRACKER_TOKEN=tok AGENT_TRACKER_PASSWORD=pw AGENT_TRACKER_HOSTED=1 \
  node server/server.mjs >"$TMP/srv.log" 2>&1 & SRV=$!
for _ in $(seq 40); do curl -s -f localhost:$PORT/healthz >/dev/null && break; sleep 0.25; done

export GROK_HOME="$TMP/grok"; mkdir -p "$GROK_HOME"
export AGENT_CAL_NO_LAUNCHD=1          # never touch the real launchd from tests
export AGENT_CAL_HOME="$TMP/home" AGENT_CAL_CLAUDE_FILE="$TMP/claude.json" AGENT_CAL_CODEX_FILE="$TMP/codex.json" AGENT_CAL_CURSOR_FILE="$TMP/cursor.json"
mkdir -p "$TMP/home"; echo '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"keep-me"}]}]},"model":"x"}' >"$TMP/claude.json"
bin/agent-cal.sh setup --yes --url "http://127.0.0.1:$PORT" --token tok >/dev/null 2>&1
A="$AGENT_CAL_HOME/agent-cal.sh"

echo "policy rules (unit)"
node test/policy.test.mjs | sed 's/^/  /'
check "all policy rule checks pass" "node test/policy.test.mjs >/dev/null"

echo "setup"
check "claude hook installed"        "grep -q agent-cal.sh '$TMP/claude.json'"
check "Claude's Stop hook gets a 90s timeout (it may wait for a reply)" "jq -e '[.hooks.Stop[].hooks[] | select(.command | contains(\"agent-cal.sh\")) | .timeout] | any(. == 90)' '$TMP/claude.json' >/dev/null"
check "PermissionRequest gets a 330s timeout (it may wait up to 300s for an approval)" "jq -e '[.hooks.PermissionRequest[].hooks[] | select(.command | contains(\"agent-cal.sh\")) | .timeout] | any(. == 330)' '$TMP/claude.json' >/dev/null"
check "grok hooks file created under GROK_HOME" "jq -e '.hooks.PreToolUse[0].hooks[0].command | endswith(\"event grok\")' '$TMP/grok/hooks/agent-tracker.json' >/dev/null"
check "codex is tracked by log sync, not hooks" "[ ! -s '$TMP/codex.json' ] || ! grep -q agent-cal.sh '$TMP/codex.json'"
check "existing hook kept"           "jq -e '.hooks.Stop[0].hooks[0].command == \"keep-me\"' '$TMP/claude.json' >/dev/null"
check "unrelated keys kept"          "jq -e '.model == \"x\"' '$TMP/claude.json' >/dev/null"
before="$(jq -S . "$TMP/claude.json")"; bin/agent-cal.sh setup --yes --url "http://127.0.0.1:$PORT" --token tok >/dev/null 2>&1
check "setup is idempotent"          "[ \"\$before\" = \"\$(jq -S . '$TMP/claude.json')\" ]"

echo "events"
echo '{"hook_event_name":"UserPromptSubmit","session_id":"s","cwd":"/w/proj","prompt":"ship it token=SECRET123 sk-ABCDEFGH12345678"}' | "$A" event claude
echo '{"hook_event_name":"PermissionRequest","session_id":"s","tool_name":"Bash","tool_input":{"command":"rm -rf build"}}' | "$A" event claude
out="$(echo '{"hook_event_name":"beforeShellExecution","conversation_id":"c","command":"ls"}' | "$A" event cursor)"
check "cursor before* replies allow" "[ \"\$out\" = '{\"continue\":true,\"permission\":\"allow\"}' ]"
echo 'garbage' | "$A" event claude; check "garbage stdin exits 0" "[ \$? -eq 0 ]"
dup="$(echo '{"hook_event_name":"beforeSubmitPrompt","conversation_id":"dupe","prompt":"x"}' | "$A" event claude)"
check "Cursor running Claude's hooks still gets its allow reply" "[ \"\$dup\" = '{\"continue\":true,\"permission\":\"allow\"}' ]"
sleep 2.5
sess="$(curl -s -u x:pw localhost:$PORT/api/sessions)"
check "claude session is waiting"    "echo '$sess' | jq -e 'map(select(.id==\"owner:claude:s\" and .state==\"waiting\")) | length == 1' >/dev/null"
check "cursor session recorded"      "echo '$sess' | jq -e 'map(select(.id==\"owner:cursor:c\")) | length == 1' >/dev/null"
check "Cursor's copy of a Claude hook is not double-counted" "echo '$sess' | jq -e 'map(select(.id==\"owner:claude:dupe\")) | length == 0' >/dev/null"
raw="$(curl -s -H 'authorization: Bearer tok' localhost:$PORT/api/raw)"
check "secrets redacted"             "! echo '$raw' | grep -q -e SECRET123 -e sk-ABCDEFGH"
cal="$(curl -s -u x:pw "localhost:$PORT/api/calendar?start=$(date -u -v-1d +%FT%TZ)&end=$(date -u -v+1d +%FT%TZ)")"
check "calendar has turn + approval" "echo '$cal' | jq -e 'map(.extendedProps.kind) | (index(\"turn\") != null) and (index(\"approval\") != null)' >/dev/null"

echo "what a waiting agent asks (reels)"
need() { curl -s -u x:pw localhost:$PORT/api/sessions | jq -c --arg id "$1" '.[] | select(.id == $id) | {state, need}'; }
check "a permission prompt carries the full command" "need owner:claude:s | jq -e '.need.kind == \"permission\" and .need.tool == \"Bash\" and .need.detail == \"rm -rf build\"' >/dev/null"
jq -cn '{hook_event_name:"PreToolUse",session_id:"nq",cwd:"/w/nq",tool_name:"AskUserQuestion",tool_input:{questions:[{question:"Which database?",header:"DB",multiSelect:false,options:[{label:"Postgres",description:"solid token=SECRET999"},{label:"SQLite",description:"simple"}]}]}}' | "$A" event claude
sleep 1
check "a multiple-choice question makes the session wait" "need owner:claude:nq | jq -e '.state == \"waiting\"' >/dev/null"
check "its question, header and options reach the hub" "need owner:claude:nq | jq -e '.need.kind == \"question\" and .need.questions[0].q == \"Which database?\" and .need.questions[0].header == \"DB\" and ([.need.questions[0].options[].label] == [\"Postgres\",\"SQLite\"])' >/dev/null"
check "secrets in the options are redacted" "! need owner:claude:nq | grep -q SECRET999"
jq -cn '{hook_event_name:"Notification",session_id:"nq",cwd:"/w/nq",message:"Claude needs your permission to use AskUserQuestion"}' | "$A" event claude
sleep 1
check "a later notification keeps the question" "need owner:claude:nq | jq -e '.need.kind == \"question\"' >/dev/null"
jq -cn '{hook_event_name:"PostToolUse",session_id:"nq",cwd:"/w/nq",tool_name:"AskUserQuestion"}' | "$A" event claude
sleep 1
check "once answered, the question is gone" "need owner:claude:nq | jq -e '.state == \"running\" and .need == null' >/dev/null"
jq -cn '{hook_event_name:"PreToolUse",session_id:"np",cwd:"/w/np",tool_name:"ExitPlanMode",tool_input:{plan:"1. add the table\n2. write the test"}}' | "$A" event claude
sleep 1
check "a plan to approve shows its text" "need owner:claude:np | jq -e '.state == \"waiting\" and .need.kind == \"plan\" and (.need.plan | contains(\"write the test\"))' >/dev/null"
jq -cn '{hook_event_name:"Stop",session_id:"ns",cwd:"/w/ns",last_assistant_message:"I found two ways:\n1. Patch it\n2. Rewrite it\nWhich one should I do?"}' | "$A" event claude
sleep 1
check "a question it stopped on needs your attention" "need owner:claude:ns | jq -e '.state == \"idle\" and .need.kind == \"reply\" and (.need.text | contains(\"Which one\"))' >/dev/null"
curl -s -o /dev/null -X POST localhost:$PORT/events -H 'authorization: Bearer tok' -H 'content-type: application/json' \
  -d "{\"agent\":\"codex\",\"hook\":\"PermissionRequest\",\"session\":\"nc\",\"cwd\":\"/w/nc\",\"tool\":\"exec\",\"detail\":\"npm publish\",\"ts\":$(($(date +%s)*1000))}"
check "an agent without details still shows its tool and command" "need owner:codex:nc | jq -e '.need.kind == \"permission\" and .need.tool == \"exec\" and .need.detail == \"npm publish\"' >/dev/null"

echo "auth"
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
check "ingest without token -> 401"  "[ \$(code -X POST localhost:$PORT/events -d '{}') = 401 ]"
check "page without login -> /login" "[ \"\$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' localhost:$PORT/)\" = \"303 http://localhost:$PORT/login\" ]"
check "login page is served"         "[ \$(code localhost:$PORT/login) = 200 ]"
check "api without login -> 401"     "[ \$(code localhost:$PORT/api/sessions) = 401 ]"
check "api has no basic-auth popup"  "! curl -s -D- -o /dev/null localhost:$PORT/api/sessions | grep -qi www-authenticate"
check "basic auth still works (curl)" "[ \$(code -u x:pw localhost:$PORT/api/sessions) = 200 ]"
check "wrong password -> 401"        "[ \$(code -X POST localhost:$PORT/login -d password=nope) = 401 ]"
JAR="$TMP/jar"
login="$(curl -s -o /dev/null -c "$JAR" -w '%{http_code}' -X POST localhost:$PORT/login --data-urlencode password=pw)"
check "right password -> 303 + cookie" "[ \"$login\" = 303 ] && grep -q at_session '$JAR'"
check "cookie opens the dashboard"   "[ \$(code -b '$JAR' localhost:$PORT/) = 200 ]"
check "cookie opens the api"         "[ \$(code -b '$JAR' localhost:$PORT/api/sessions) = 200 ]"
check "forged cookie rejected"       "[ \$(code -H 'cookie: at_session=9999999999999.forged' localhost:$PORT/api/sessions) = 401 ]"
check "expired cookie rejected"      "[ \$(code -H 'cookie: at_session=1000.AAAA' localhost:$PORT/api/sessions) = 401 ]"
check "logout clears the cookie"     "curl -s -D- -o /dev/null -b '$JAR' localhost:$PORT/logout | grep -qi 'max-age=0'"
check "oversized body -> 413"        "[ \$(head -c 300000 /dev/zero | tr '\\0' a | curl -s -o /dev/null -w '%{http_code}' -X POST localhost:$PORT/events -H 'authorization: Bearer tok' --data-binary @-) = 413 ]"

echo "grok + codex approvals"
echo '{"hookEventName":"UserPromptSubmit","sessionId":"g1","cwd":"/w/grokproj","prompt":"fix it"}' | GROK_HOOK_EVENT=UserPromptSubmit "$A" event grok
echo '{"hookEventName":"PreToolUse","sessionId":"g1","cwd":"/w/grokproj","toolName":"Bash","toolInput":{"command":"ls -la"}}' | GROK_HOOK_EVENT=PreToolUse "$A" event grok
# Grok also runs the Claude and Cursor hook files: those copies must be dropped
echo '{"hookEventName":"PreToolUse","sessionId":"g1","toolName":"Bash","toolInput":{"command":"ls -la"}}' | GROK_HOOK_EVENT=PreToolUse "$A" event claude
echo '{"hookEventName":"beforeShellExecution","sessionId":"g1","command":"ls -la"}' | GROK_HOOK_EVENT=beforeShellExecution "$A" event cursor >/dev/null
echo '{"hook_event_name":"UserPromptSubmit","session_id":"cxa","cwd":"/w/cxa","prompt":"go"}' | "$A" event codex
sleep 1
echo '{"hook_event_name":"PermissionRequest","session_id":"cxa","cwd":"/w/cxa","tool_name":"Bash","tool_input":{"command":"rm -rf build"}}' | "$A" event codex
sleep 2.5
GS="$(curl -s -u x:pw localhost:$PORT/api/sessions)"
check "grok session tracked from camelCase payload" "echo '$GS' | jq -e 'map(select(.id==\"owner:grok:g1\" and .state==\"running\" and .summary==\"Bash: ls -la\")) | length == 1' >/dev/null"
check "Claude/Cursor copies of Grok events dropped" "echo '$GS' | jq -e 'map(select(.id | test(\"(claude|cursor):g1\"))) | length == 0' >/dev/null"
check "codex permission request -> needs approval" "echo '$GS' | jq -e 'map(select(.id==\"owner:codex:cxa\" and .state==\"waiting\")) | length == 1' >/dev/null"

echo "codex log sync"
RO="$TMP/rollouts/2026/10/28"; mkdir -p "$RO"
UUID="0a1b2c3d-1111-2222-3333-444455556666"; RF="$RO/rollout-2026-10-28T10-00-00-$UUID.jsonl"
tsx() { date -u -v-"$1"M +%Y-%m-%dT%H:%M:%S.123Z; }
{
  echo "{\"timestamp\":\"$(tsx 20)\",\"type\":\"session_meta\",\"payload\":{\"id\":\"$UUID\",\"cwd\":\"/w/synced\"}}"
  echo "{\"timestamp\":\"$(tsx 20)\",\"type\":\"turn_context\",\"payload\":{\"model\":\"gpt-5.6-sol\",\"cwd\":\"/w/synced\"}}"
  echo "{\"timestamp\":\"$(tsx 19)\",\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"first task token=SECRET999 here\"}}"
  echo "{\"timestamp\":\"$(tsx 18)\",\"type\":\"response_item\",\"payload\":{\"type\":\"function_call\",\"name\":\"js\",\"arguments\":\"{\\\"title\\\":\\\"look around\\\"}\"}}"
  echo "{\"timestamp\":\"$(tsx 17)\",\"type\":\"response_item\",\"payload\":{\"type\":\"custom_tool_call\",\"name\":\"exec\",\"input\":\"const r = await tools.exec_command({\\\"cmd\\\":\\\"ls -la\\\"})\"}}"
  echo "{\"timestamp\":\"$(tsx 16)\",\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\",\"info\":{\"total_token_usage\":{\"input_tokens\":1100000,\"cached_input_tokens\":1000000,\"output_tokens\":50000}}}}"
  echo "{\"timestamp\":\"$(tsx 15)\",\"type\":\"event_msg\",\"payload\":{\"type\":\"task_complete\"}}"
  echo "{\"timestamp\":\"$(tsx 10)\",\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"second task\"}}"
  echo "{\"timestamp\":\"$(tsx 9)\",\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\",\"info\":{\"total_token_usage\":{\"input_tokens\":2200000,\"cached_input_tokens\":2000000,\"output_tokens\":100000}}}}"
  echo "{\"timestamp\":\"$(tsx 8)\",\"type\":\"event_msg\",\"payload\":{\"type\":\"task_complete\"}}"
} >"$RF"
export AGENT_CAL_CODEX_SESSIONS="$TMP/rollouts"
"$A" event codex </dev/null   # no-op sanity: must not break anything
"$A" codex-sync >/dev/null
sleep 1
ST="$(curl -s -u x:pw localhost:$PORT/api/sessions)"
CAL="$(curl -s -u x:pw "localhost:$PORT/api/calendar?start=$(date -u -v-1d +%FT%TZ)&end=$(date -u -v+1d +%FT%TZ)")"
check "log sync created the session with its project" "echo '$ST' | jq -e 'map(select(.id==\"owner:codex:$UUID\" and .project==\"synced\")) | length == 1' >/dev/null"
check "log sync: two turns, tool calls counted"       "echo '$CAL' | jq -e '[.[] | select(.extendedProps.session==\"owner:codex:$UUID\" and .extendedProps.kind==\"turn\")] | length == 2 and (.[0].extendedProps.tools >= 2)' >/dev/null"
check "log sync: session cost \$3.60 (4*0.1M+0.4*2M+20*0.1M)" "echo '$ST' | jq -e '.[] | select(.id==\"owner:codex:$UUID\") | (.cost - 3.6 | fabs) < 0.0001' >/dev/null"
check "log sync: each turn priced separately (\$1.80 each)" "echo '$CAL' | jq -e '[.[] | select(.extendedProps.session==\"owner:codex:$UUID\" and .extendedProps.kind==\"turn\") | .extendedProps.cost] | all((. - 1.8 | fabs) < 0.0001)' >/dev/null"
check "log sync redacts secrets in prompts"           "! curl -s -u x:pw localhost:$PORT/api/calendar?start=2020-01-01T00:00:00Z\&end=2099-01-01T00:00:00Z | grep -q SECRET999"
"$A" codex-sync >/dev/null
check "second sync run adds nothing (cursor kept)"    "curl -s -u x:pw 'localhost:$PORT/api/calendar?start=$(date -u -v-1d +%FT%TZ)&end=$(date -u -v+1d +%FT%TZ)' | jq -e '[.[] | select(.extendedProps.session==\"owner:codex:$UUID\" and .extendedProps.kind==\"turn\")] | length == 2' >/dev/null"
{
  echo "{\"timestamp\":\"$(tsx 4)\",\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"third task\"}}"
  echo "{\"timestamp\":\"$(tsx 3)\",\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\",\"info\":{\"total_token_usage\":{\"input_tokens\":3300000,\"cached_input_tokens\":3000000,\"output_tokens\":150000}}}}"
  echo "{\"timestamp\":\"$(tsx 2)\",\"type\":\"event_msg\",\"payload\":{\"type\":\"task_complete\"}}"
} >>"$RF"
"$A" codex-sync >/dev/null
check "new log lines show up as a third turn"         "curl -s -u x:pw 'localhost:$PORT/api/calendar?start=$(date -u -v-1d +%FT%TZ)&end=$(date -u -v+1d +%FT%TZ)' | jq -e '[.[] | select(.extendedProps.session==\"owner:codex:$UUID\" and .extendedProps.kind==\"turn\")] | length == 3' >/dev/null"
check "batch endpoint accepts an array"  "[ \"\$(curl -s -X POST localhost:$PORT/events -H 'authorization: Bearer tok' -H 'content-type: application/json' -d '[{\"agent\":\"claude\",\"hook\":\"Stop\",\"session\":\"b1\"},{\"agent\":\"claude\",\"hook\":\"Stop\",\"session\":\"b2\"}]' | jq -r .n)\" = 2 ]"
check "batch over 200 events -> 400"     "[ \$(jq -nc '[range(0;201) | {agent:\"claude\",hook:\"Stop\",session:\"x\"}]' | curl -s -o /dev/null -w '%{http_code}' -X POST localhost:$PORT/events -H 'authorization: Bearer tok' -H 'content-type: application/json' --data @-) = 400 ]"
unset AGENT_CAL_CODEX_SESSIONS

echo "usage"
TR="$TMP/claude-transcript.jsonl"
cat >"$TR" <<'EOF'
{"type":"user","message":{"role":"user","content":"hi"}}
{"type":"assistant","message":{"id":"m1","model":"claude-opus-5-5","usage":{"input_tokens":1000,"output_tokens":500,"cache_creation_input_tokens":2000,"cache_read_input_tokens":10000,"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":2000}}}}
{"type":"assistant","message":{"id":"m1","model":"claude-opus-5-5","usage":{"input_tokens":1000,"output_tokens":500,"cache_creation_input_tokens":2000,"cache_read_input_tokens":10000,"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":2000}}}}
{"type":"assistant","message":{"id":"m2","model":"claude-sonnet-5-5","usage":{"input_tokens":0,"output_tokens":1000000,"cache_creation_input_tokens":0,"cache_read_input_tokens":0}}}
EOF
echo '{"hook_event_name":"UserPromptSubmit","session_id":"u1","cwd":"/w/usage","prompt":"go"}' | "$A" event claude
sleep 1
jq -cn --arg t "$TR" '{hook_event_name:"Stop",session_id:"u1",cwd:"/w/usage",transcript_path:$t}' | "$A" event claude
CX="$TMP/codex-sessions/2026/10/28"; mkdir -p "$CX"
cat >"$CX/rollout-2026-10-28T10-00-00-cx1.jsonl" <<'EOF'
{"type":"turn_context","payload":{"model":"gpt-5.6-sol"}}
{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":1100000,"cached_input_tokens":1000000,"output_tokens":50000}}}}
EOF
echo '{"hook_event_name":"UserPromptSubmit","session_id":"cx1","cwd":"/w/cx","prompt":"go"}' | "$A" event codex
sleep 1
echo '{"hook_event_name":"Stop","session_id":"cx1","cwd":"/w/cx"}' | AGENT_CAL_CODEX_SESSIONS="$TMP/codex-sessions" "$A" event codex
sleep 2.5
# opus: 1000*4 + 500*20 + 2000*8 (1h write) + 10000*0.2 = 32,000 µ$ = $0.032 (duplicate line counted once)
# sonnet: 1M output * $10 = $10.  codex: 100k*4 + 1M*0.4 + 50k*20 = $1.80
U="$(curl -s -u x:pw localhost:$PORT/api/usage)"
check "claude cost = \$10.032 (dedupes reply lines)" "echo '$U' | jq -e '.byAgent[] | select(.agent==\"claude\") | (.cost - 10.032 | fabs) < 0.0001' >/dev/null"
check "codex cost = \$1.80 (found log by session id)" "curl -s -u x:pw localhost:$PORT/api/sessions | jq -e '.[] | select(.id==\"owner:codex:cx1\") | (.cost - 1.8 | fabs) < 0.0001' >/dev/null"
check "per-model breakdown lists each model"   "echo '$U' | jq -e '[.byModel[].model] | (index(\"claude-opus-5-5\") != null) and (index(\"claude-sonnet-5-5\") != null) and (index(\"gpt-5.6-sol\") != null)' >/dev/null"
check "session row carries its cost"       "curl -s -u x:pw localhost:$PORT/api/sessions | jq -e '.[] | select(.id==\"owner:codex:cx1\") | .cost > 1.79' >/dev/null"
jq -cn --arg t "$TR" '{hook_event_name:"Stop",session_id:"u1",cwd:"/w/usage",transcript_path:$t}' | "$A" event claude
sleep 2.5
check "same totals again are not double-counted" "curl -s -u x:pw localhost:$PORT/api/usage | jq -e '.byAgent[] | select(.agent==\"claude\") | (.cost - 10.032 | fabs) < 0.0001' >/dev/null"

echo "inbox + replies"
api_post() { curl -s -u x:pw -X POST "localhost:$PORT$1" -H 'content-type: application/json' -d "$2"; }
mkdir -p "$TMP/ibproj" "$TMP/bin" "$TMP/cproj/x"
mk_transcript() {   # file text
  jq -cn --arg t "$2" '{type:"assistant",message:{id:"m1",model:"claude-opus-5-5",content:[{type:"text",text:$t}],usage:{input_tokens:1,output_tokens:1}}}' >"$1"
}
mk_transcript "$TMP/t1.jsonl" $'Which database should I use? Postgres or SQLite?\nI saw token=SECRET777 in the env.'
jq -cn --arg t "$TMP/t1.jsonl" '{hook_event_name:"Stop",session_id:"ib1",cwd:"/w/inbox",transcript_path:$t}' | "$A" event claude
mk_transcript "$TMP/t2.jsonl" "All done. I deployed the change."
jq -cn --arg t "$TMP/t2.jsonl" --arg c "$TMP/ibproj" '{hook_event_name:"Stop",session_id:"ib2",cwd:$c,transcript_path:$t}' | "$A" event claude
mk_transcript "$TMP/t3.jsonl" "Finished the refactor."
jq -cn --arg t "$TMP/t3.jsonl" '{hook_event_name:"Stop",session_id:"ib3",cwd:"/w/nowhere",transcript_path:$t}' | "$A" event claude
jq -cn '{hook_event_name:"Stop",session_id:"ib4",cwd:"/w/inbox4",last_assistant_message:"Picked from the payload, not the file. Okay?"}' | "$A" event claude
sleep 3
check "Stop payload's last_assistant_message is used (no transcript needed)" "curl -s -u x:pw 'localhost:$PORT/api/inbox/thread?session=owner:claude:ib4&read=0' | jq -e '.messages[0].text | startswith(\"Picked from the payload\")' >/dev/null"
IB="$(curl -s -u x:pw localhost:$PORT/api/inbox)"
check "agent's last message lands in the inbox"   "echo '$IB' | jq -e '.threads | map(select(.session==\"owner:claude:ib1\")) | length == 1' >/dev/null"
check "a trailing question is flagged as waiting" "echo '$IB' | jq -e '.threads[] | select(.session==\"owner:claude:ib1\") | .waiting and .unread == 1 and .canReply' >/dev/null"
check "a plain result is not flagged"             "echo '$IB' | jq -e '.threads[] | select(.session==\"owner:claude:ib2\") | .waiting == false' >/dev/null"
TH="$(curl -s -u x:pw "localhost:$PORT/api/inbox/thread?session=owner:claude:ib1")"
check "thread keeps newlines in the agent message" "echo '$TH' | jq -e '.messages[0].text | contains(\"\\n\")' >/dev/null"
check "secrets are redacted in agent messages"    "! echo '$TH' | grep -q SECRET777"
check "opening a thread marks it read"            "curl -s -u x:pw localhost:$PORT/api/inbox | jq -e '.threads[] | select(.session==\"owner:claude:ib1\") | .unread == 0' >/dev/null"
echo '{"hook_event_name":"beforeSubmitPrompt","conversation_id":"cr1","prompt":"how many tickets?","workspace_roots":["/w/cur"]}' | "$A" event cursor >/dev/null
echo '{"hook_event_name":"afterAgentResponse","conversation_id":"cr1","text":"There are 7 open tickets.","workspace_roots":["/w/cur"]}' | "$A" event cursor >/dev/null; sleep 1.5
check "Cursor's reply (afterAgentResponse) lands in the inbox" "curl -s -u x:pw 'localhost:$PORT/api/inbox/thread?session=owner:cursor:cr1&read=0' | jq -e 'any(.messages[]; .role == \"agent\" and .text == \"There are 7 open tickets.\")' >/dev/null"
check "mark all read clears every unread count"  "curl -s -u x:pw -X POST localhost:$PORT/api/inbox/read-all -H 'content-type: application/json' -d '{}' | jq -e '.marked >= 0' >/dev/null && curl -s -u x:pw localhost:$PORT/api/inbox | jq -e '.unread == 0 and all(.threads[]; .unread == 0)' >/dev/null"
echo "live replies (streaming)"
lpost() { curl -s -X POST -H 'authorization: Bearer tok' -H 'content-type: application/json' "localhost:$PORT/api/live" -d "$1"; }
lthread() { curl -s -u x:pw "localhost:$PORT/api/inbox/thread?session=owner:$1&read=0"; }
echo '{"hook_event_name":"UserPromptSubmit","session_id":"st1","cwd":"/w/st","prompt":"explain the build"}' | "$A" event claude >/dev/null; sleep 1.5
check "a draft is taken while the session works"      "lpost '{\"agent\":\"claude\",\"session\":\"st1\",\"text\":\"The build has two steps\",\"tool\":\"Bash: npm run build\"}' | jq -e '.ok == true' >/dev/null"
check "the open thread shows the draft"               "lthread claude:st1 | jq -e '.live.text == \"The build has two steps\" and .live.tool == \"Bash: npm run build\"' >/dev/null"
LAT="$(lthread claude:st1 | jq -r .live.at)"; LLAST="$(lthread claude:st1 | jq -r '[.messages[].id] | max // 0')"
check "the held request returns at once when you are behind" "curl -s -u x:pw 'localhost:$PORT/api/inbox/live?session=owner:claude:st1&since=0&last=$LLAST&wait=5' | jq -e '.live.text == \"The build has two steps\"' >/dev/null"
( sleep 1; lpost '{"agent":"claude","session":"st1","text":"The build has two steps: compile and bundle"}' >/dev/null ) &
T0=$SECONDS; LR="$(curl -s -u x:pw "localhost:$PORT/api/inbox/live?session=owner:claude:st1&since=$LAT&last=$LLAST&wait=10")"
check "the held request wakes up when the reply grows" "echo '$LR' | jq -e '.live.text | endswith(\"compile and bundle\")' >/dev/null && [ \$((SECONDS - T0)) -lt 6 ]"
check "the hub keeps at most 4000 characters of a draft" "lpost \"{\\\"agent\\\":\\\"claude\\\",\\\"session\\\":\\\"st1\\\",\\\"text\\\":\\\"$(printf 'x%.0s' $(seq 5000))\\\"}\" | jq -e .ok >/dev/null && [ \$(lthread claude:st1 | jq -r '.live.text | length') -eq 4000 ]"
curl -s -X POST -H 'authorization: Bearer tok' -H 'content-type: application/json' localhost:$PORT/events -d '{"agent":"claude","hook":"Stop","session":"st1","cwd":"/w/st","final":"Two steps: compile, then bundle."}' >/dev/null
check "the finished reply replaces the draft"         "lthread claude:st1 | jq -e '.live == null and (.messages | last | .text == \"Two steps: compile, then bundle.\")' >/dev/null"
check "a late draft after the turn ended is dropped"  "lpost '{\"agent\":\"claude\",\"session\":\"st1\",\"text\":\"late\"}' | jq -e '.ok == false' >/dev/null && lthread claude:st1 | jq -e '.live == null' >/dev/null"
check "a draft for an unknown session is dropped"     "lpost '{\"agent\":\"claude\",\"session\":\"nope\",\"text\":\"x\"}' | jq -e '.ok == false' >/dev/null"
check "a draft without a token is refused"            "[ \$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' localhost:$PORT/api/live -d '{}') = 401 ]"
# the Mac watcher reads the chat files themselves
CP="$TMP/cprojects/-w-st2"; mkdir -p "$CP"; export AGENT_CAL_CLAUDE_PROJECTS="$TMP/cprojects"
echo '{"hook_event_name":"UserPromptSubmit","session_id":"st2","cwd":"/w/st2","prompt":"fix it"}' | "$A" event claude >/dev/null; sleep 1.5
printf '%s\n' '{"type":"user","message":{"role":"user","content":"fix it"}}' \
  '{"type":"assistant","message":{"content":[{"type":"text","text":"Looking at the failing test. key sk-abcdefghijklmnop1234"},{"type":"tool_use","name":"Bash","input":{"command":"npm test"}}]}}' >"$CP/st2.jsonl"
"$A" live >/dev/null 2>&1
check "the watcher sends the reply as Claude writes it" "lthread claude:st2 | jq -e '(.live.text | startswith(\"Looking at the failing test\")) and .live.tool == \"Bash: npm test\"' >/dev/null"
check "the watcher redacts secrets"                  "lthread claude:st2 | jq -e '(.live.text | contains(\"sk-abc\") | not) and (.live.text | contains(\"[redacted]\"))' >/dev/null"
printf '%s' '{"type":"assistant","message":{"content":[{"type":"text","text":"half a li' >>"$CP/st2.jsonl"
"$A" live >/dev/null 2>&1
check "a half-written line waits"                    "lthread claude:st2 | jq -e '.live.text | contains(\"half\") | not' >/dev/null"
printf '%s\n' 'ne"}]}}' '{"type":"user","message":{"content":[{"type":"tool_result","content":"ok"}]}}' >>"$CP/st2.jsonl"
"$A" live >/dev/null 2>&1
check "it reads only the new lines and keeps the reply so far" "lthread claude:st2 | jq -e '(.live.text | startswith(\"Looking\")) and (.live.text | endswith(\"half a line\"))' >/dev/null"
printf '%s\n' '{"type":"user","message":{"role":"user","content":"now the docs"}}' '{"type":"assistant","message":{"content":[{"type":"text","text":"Updating the README."}]}}' >>"$CP/st2.jsonl"
echo '{"hook_event_name":"UserPromptSubmit","session_id":"st2","cwd":"/w/st2","prompt":"now the docs"}' | "$A" event claude >/dev/null; sleep 1.5
"$A" live >/dev/null 2>&1
check "a new prompt starts a fresh draft"            "lthread claude:st2 | jq -e '.live.text == \"Updating the README.\"' >/dev/null"
check "with streaming off, nothing is sent"          "printf '%s\n' '{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"secret plan\"}]}}' >>'$CP/st2.jsonl'; AGENT_CAL_STREAM=0 '$A' live >/dev/null 2>&1; lthread claude:st2 | jq -e '.live.text == \"Updating the README.\"' >/dev/null"
unset AGENT_CAL_CLAUDE_PROJECTS
check "empty reply is rejected"                   "[ \$(curl -s -o /dev/null -w '%{http_code}' -u x:pw -X POST localhost:$PORT/api/inbox/reply -H 'content-type: application/json' -d '{\"session\":\"owner:claude:ib1\",\"text\":\"  \"}') = 400 ]"
check "reply to a Cursor session is rejected"     "[ \$(curl -s -o /dev/null -w '%{http_code}' -u x:pw -X POST localhost:$PORT/api/inbox/reply -H 'content-type: application/json' -d '{\"session\":\"owner:cursor:c\",\"text\":\"hi\"}') = 400 ]"
check "reply without json content type -> 415"    "[ \$(curl -s -o /dev/null -w '%{http_code}' -u x:pw -X POST localhost:$PORT/api/inbox/reply -d 'x=1') = 415 ]"

# the hub hands a reply to a Mac exactly once
api_post /api/inbox/reply '{"session":"owner:claude:ib1","text":"Use Postgres."}' >/dev/null
P1="$(curl -s -H 'authorization: Bearer tok' localhost:$PORT/api/replies/pending)"
check "Mac receives the reply with agent, native session and cwd" "echo '$P1' | jq -e 'length == 1 and .[0].agent == \"claude\" and .[0].session == \"ib1\" and .[0].cwd == \"/w/inbox\" and .[0].text == \"Use Postgres.\"' >/dev/null"
check "a claimed reply is not handed out twice"   "[ \"\$(curl -s -H 'authorization: Bearer tok' localhost:$PORT/api/replies/pending)\" = '[]' ]"
RID="$(echo "$P1" | jq -r '.[0].id')"
curl -s -o /dev/null -X POST localhost:$PORT/api/replies/ack -H 'authorization: Bearer tok' -H 'content-type: application/json' -d "{\"id\":$RID,\"ok\":true}"
check "ack marks the reply delivered"             "curl -s -u x:pw 'localhost:$PORT/api/inbox/thread?session=owner:claude:ib1&read=0' | jq -e '[.messages[] | select(.role==\"user\")][0].status == \"delivered\"' >/dev/null"
check "pending endpoint needs the Bearer token"   "[ \$(code localhost:$PORT/api/replies/pending) = 401 ]"

# the Mac side: fake claude/codex record how they were called
for a in claude codex; do
  cat >"$TMP/bin/$a" <<EOF
#!/bin/bash
printf '%s|%s\n' "\$PWD" "\$*" >>"$TMP/$a.calls"
[ "\${FAKE_RC:-0}" = 0 ] || { echo "boom: fake failure" >&2; exit "\$FAKE_RC"; }
EOF
  chmod +x "$TMP/bin/$a"
done
export AGENT_CAL_DELIVER_PATH="$TMP/bin:$PATH" AGENT_CAL_CLAUDE_PROJECTS="$TMP/cproj"
touch "$TMP/cproj/x/ib2.jsonl"
api_post /api/inbox/reply '{"session":"owner:claude:ib2","text":"hello agent"}' >/dev/null
"$A" deliver; sleep 1.5
check "replies are OFF by default: nothing delivered" "[ ! -e '$TMP/claude.calls' ]"
"$A" enable-replies --yes >/dev/null
check "enable-replies turns the flag on"          "grep -q 'AGENT_CAL_REPLIES=1' '$TMP/home/config'"
"$A" deliver; sleep 2
check "claude is resumed in the session's folder with the reply" "grep -q -F \"$TMP/ibproj|-p --resume ib2 [Reply from your Agent Tracker inbox] hello agent\" '$TMP/claude.calls'"
check "the reply shows as delivered"              "curl -s -u x:pw 'localhost:$PORT/api/inbox/thread?session=owner:claude:ib2&read=0' | jq -e '[.messages[]|select(.role==\"user\")][0].status == \"delivered\"' >/dev/null"
check "delivery is logged locally"                "grep -q 'hello agent' '$TMP/home/deliveries.log'"
api_post /api/inbox/reply '{"session":"owner:claude:ib2","text":"this one fails"}' >/dev/null
FAKE_RC=1 "$A" deliver; sleep 2
check "a failing agent run is reported with its error" "curl -s -u x:pw 'localhost:$PORT/api/inbox/thread?session=owner:claude:ib2&read=0' | jq -e '[.messages[]|select(.role==\"user\")] | last | .status == \"failed\" and (.note | contains(\"boom\"))' >/dev/null"
api_post /api/inbox/reply '{"session":"owner:claude:ib3","text":"not on this mac"}' >/dev/null
"$A" deliver; sleep 1.5
check "a session that is not on this Mac is released, not failed" "curl -s -u x:pw 'localhost:$PORT/api/inbox/thread?session=owner:claude:ib3&read=0' | jq -e '[.messages[]|select(.role==\"user\")][0].status == \"pending\"' >/dev/null"
api_post /api/inbox/reply "{\"session\":\"owner:codex:$UUID\",\"text\":\"codex reply\"}" >/dev/null
AGENT_CAL_CODEX_SESSIONS="$TMP/rollouts" "$A" deliver; sleep 2
check "codex is resumed by session id"            "grep -q -F \"|exec resume $UUID [Reply from your Agent Tracker inbox] codex reply\" '$TMP/codex.calls'"
"$A" disable-replies >/dev/null
check "disable-replies turns it off"              "grep -q 'AGENT_CAL_REPLIES=0' '$TMP/home/config'"
unset AGENT_CAL_DELIVER_PATH AGENT_CAL_CLAUDE_PROJECTS

echo "live reply (inside the agent's own window)"
"$A" enable-replies --yes >/dev/null
post_ev() { curl -s -o /dev/null -X POST "localhost:$PORT/events" -H 'authorization: Bearer tok' -H 'content-type: application/json' -d "$1"; }
export AGENT_CAL_DELIVER_PATH="$TMP/bin:$PATH" AGENT_CAL_CLAUDE_PROJECTS="$TMP/cproj"
: >"$TMP/claude.calls"
( echo '{"hook_event_name":"Stop","session_id":"lv1","cwd":"/w/lv","last_assistant_message":"Shall I continue?"}' | AGENT_CAL_LIVE_WAIT=25 "$A" event claude >"$TMP/live1.out" ) &
LP=$!
sleep 3
api_post /api/inbox/reply '{"session":"owner:claude:lv1","text":"yes, continue please","mode":"live"}' >/dev/null
wait $LP
"$A" deliver; sleep 1.5
check "a reply sent while the hook waits comes back as a Stop 'block' decision" "jq -e '.decision == \"block\" and (.reason | contains(\"[Reply from your Agent Tracker inbox] yes, continue please\"))' '$TMP/live1.out' >/dev/null"
check "that reply shows as delivered"             "curl -s -u x:pw 'localhost:$PORT/api/inbox/thread?session=owner:claude:lv1&read=0' | jq -e '[.messages[]|select(.role==\"user\")][0].status == \"delivered\"' >/dev/null"
check "the background delivery did not also run it" "! grep -q 'yes, continue' '$TMP/claude.calls'"
check "the live delivery is logged"               "grep -q 'live: yes, continue' '$TMP/home/deliveries.log'"

t0=$(date +%s); out="$(echo '{"hook_event_name":"Stop","session_id":"lv3","cwd":"/w/lv","last_assistant_message":"All done."}' | AGENT_CAL_LIVE_WAIT=25 "$A" event claude)"; dt=$(( $(date +%s) - t0 ))
check "a result that is not a question does not wait" "[ -z \"\$out\" ] && [ $dt -le 4 ]"
t0=$(date +%s); out="$(echo '{"hook_event_name":"Stop","session_id":"lv4","cwd":"/w/lv","last_assistant_message":"Shall I go on?"}' | AGENT_CAL_HEADLESS=1 AGENT_CAL_LIVE_WAIT=25 "$A" event claude)"; dt=$(( $(date +%s) - t0 ))
check "the headless background run never waits"    "[ -z \"\$out\" ] && [ $dt -le 4 ]"

# the two modes never cross: the background job leaves live messages alone, the Stop hook leaves background ones alone
post_ev '{"agent":"claude","hook":"Stop","session":"lv2","cwd":"/w/lv2","final":"Which one?"}'
touch "$TMP/cproj/x/lv2.jsonl"
api_post /api/inbox/reply '{"session":"owner:claude:lv2","text":"take the second","mode":"live"}' >/dev/null
"$A" deliver; sleep 1.5
check "background delivery never takes a live-chat message"  "! grep -q 'take the second' '$TMP/claude.calls'"
check "the live-chat message stays queued"         "curl -s -u x:pw 'localhost:$PORT/api/inbox/thread?session=owner:claude:lv2&read=0' | jq -e '[.messages[]|select(.role==\"user\")][0] | .status == \"pending\" and .mode == \"live\"' >/dev/null"
check "the Stop hook's poll receives it"            "curl -s -H 'authorization: Bearer tok' 'localhost:$PORT/api/replies/live?agent=claude&session=lv2' | jq -e '.text == \"take the second\"' >/dev/null"
api_post /api/inbox/reply '{"session":"owner:claude:lv2","text":"background only"}' >/dev/null
check "the Stop hook never takes a background message"      "curl -s -H 'authorization: Bearer tok' 'localhost:$PORT/api/replies/live?agent=claude&session=lv2' | jq -e '.id == null' >/dev/null"
check "live endpoint needs the Bearer token"       "[ \$(code 'localhost:$PORT/api/replies/live?agent=claude&session=lv2') = 401 ]"

# a message queued for the live chat starts as the next task the moment the agent stops: no waiting, no question needed
post_ev '{"agent":"claude","hook":"Stop","session":"lv6","cwd":"/w/lv6","final":"First task finished."}'
api_post /api/inbox/reply '{"session":"owner:claude:lv6","text":"next task: add tests","mode":"live"}' >/dev/null
t0=$(date +%s); out="$(echo '{"hook_event_name":"Stop","session_id":"lv6","cwd":"/w/lv6","last_assistant_message":"Second task finished."}' | "$A" event claude)"; dt=$(( $(date +%s) - t0 ))
check "a queued live message is delivered at the next Stop, at once" "echo '$out' | jq -e '.decision == \"block\" and (.reason | contains(\"next task: add tests\"))' >/dev/null && [ $dt -le 5 ]"
check "it shows as started in the live chat"       "curl -s -u x:pw 'localhost:$PORT/api/inbox/thread?session=owner:claude:lv6&read=0' | jq -e '[.messages[]|select(.role==\"user\")][0] | .status == \"delivered\" and .mode == \"live\"' >/dev/null"

# API rules
check "live mode is rejected for Codex sessions"   "[ \$(curl -s -o /dev/null -w '%{http_code}' -u x:pw -X POST localhost:$PORT/api/inbox/reply -H 'content-type: application/json' -d '{\"session\":\"owner:codex:$UUID\",\"text\":\"x\",\"mode\":\"live\"}') = 400 ]"
check "an unknown mode is rejected"                "[ \$(curl -s -o /dev/null -w '%{http_code}' -u x:pw -X POST localhost:$PORT/api/inbox/reply -H 'content-type: application/json' -d '{\"session\":\"owner:claude:lv2\",\"text\":\"x\",\"mode\":\"sideways\"}') = 400 ]"
post_ev '{"agent":"claude","hook":"Stop","session":"lv7","cwd":"/w/lv7","final":"Idle."}'
touch "$TMP/cproj/x/lv7.jsonl"
LID="$(api_post /api/inbox/reply '{"session":"owner:claude:lv7","text":"actually do it now","mode":"live"}' | jq -r .id)"
api_post /api/inbox/background "{\"id\":$LID}" >/dev/null
"$A" deliver; sleep 2
check "a queued live message can be switched to background and is then delivered" "grep -q 'actually do it now' '$TMP/claude.calls'"
check "a message that already started cannot be switched" "[ \$(curl -s -o /dev/null -w '%{http_code}' -u x:pw -X POST localhost:$PORT/api/inbox/background -H 'content-type: application/json' -d \"{\\\"id\\\":$LID}\") = 404 ]"

"$A" disable-replies >/dev/null
t0=$(date +%s); out="$(echo '{"hook_event_name":"Stop","session_id":"lv5","cwd":"/w/lv","last_assistant_message":"Shall I go on?"}' | AGENT_CAL_LIVE_WAIT=25 "$A" event claude)"; dt=$(( $(date +%s) - t0 ))
check "with replies off the Stop hook never waits" "[ -z \"\$out\" ] && [ $dt -le 4 ]"
unset AGENT_CAL_DELIVER_PATH AGENT_CAL_CLAUDE_PROJECTS

echo "your own prompts in the thread"
jq -cn '{hook_event_name:"UserPromptSubmit",session_id:"ps1",cwd:"/w/ps",prompt:"please refactor the parser\nand keep token=SECRET555 out of logs"}' | "$A" event claude
jq -cn '{hook_event_name:"UserPromptSubmit",session_id:"ps1",cwd:"/w/ps",prompt:"[Reply from your Agent Tracker inbox] answer sent from the inbox"}' | "$A" event claude
sleep 3
PT="$(curl -s -u x:pw "localhost:$PORT/api/inbox/thread?session=owner:claude:ps1&read=0")"
check "a prompt typed in the agent window shows as your message" "echo '$PT' | jq -e '[.messages[] | select(.role==\"user\" and .status==\"sent\")] | length == 1 and (.[0].text | startswith(\"please refactor the parser\"))' >/dev/null"
check "typed prompts keep their line breaks"      "echo '$PT' | jq -e '.messages[0].text | contains(\"\\n\")' >/dev/null"
check "secrets are redacted in typed prompts"     "! echo '$PT' | grep -q SECRET555"
check "a prompt delivered by the inbox is not duplicated" "echo '$PT' | jq -e '[.messages[] | select(.text | contains(\"answer sent from the inbox\"))] | length == 0' >/dev/null"
check "typed prompts are never handed to a Mac as replies" "[ \"\$(curl -s -H 'authorization: Bearer tok' localhost:$PORT/api/replies/pending | jq 'map(select(.session==\"ps1\")) | length')\" = 0 ]"
check "codex log reader also brings in your prompts" "curl -s -u x:pw 'localhost:$PORT/api/inbox/thread?session=owner:codex:$UUID&read=0' | jq -e '[.messages[] | select(.role==\"user\" and .status==\"sent\")] | length >= 3' >/dev/null"
check "no secret from a codex prompt reaches the inbox" "! curl -s -u x:pw 'localhost:$PORT/api/inbox/thread?session=owner:codex:$UUID&read=0' | grep -q SECRET999"

echo "approvals from the dashboard"
"$A" enable-replies --yes >/dev/null
perm() { jq -cn --arg s "$1" --arg c "$2" '{hook_event_name:"PermissionRequest",session_id:$s,cwd:"/w/ap",tool_name:"Bash",tool_input:{command:$c,description:"test"}}'; }
wait_pending() { for _ in $(seq 1 30); do AID="$(curl -s -u x:pw localhost:$PORT/api/approvals | jq -r '.[0].id // empty')"; [ -n "$AID" ] && return 0; sleep 0.5; done; return 1; }

( perm ap1 "rm -rf build && curl -H 'Authorization: Bearer abcdefghijklmnop123' x token=SECRET444" | AGENT_CAL_APPROVE_WAIT=25 "$A" event claude >"$TMP/ap1.out" ) &
AP=$!; wait_pending
LISTED="$(curl -s -u x:pw localhost:$PORT/api/approvals)"
check "a permission request is listed with its tool and the full command" "echo '$LISTED' | jq -e '.[0].tool == \"Bash\" and (.[0].detail | contains(\"rm -rf build\")) and .[0].agent == \"claude\"' >/dev/null"
check "secrets in the command are redacted"       "! echo '$LISTED' | grep -q -e SECRET444 -e abcdefghijklmnop123"
check "another user cannot see or decide it"      "[ \"\$(curl -s -b '$TMP/jar2' localhost:$PORT/api/approvals 2>/dev/null)\" != \"\$(echo '$LISTED')\" ]"
check "a bad decision is rejected"                "[ \$(curl -s -o /dev/null -w '%{http_code}' -u x:pw -X POST localhost:$PORT/api/approvals/decide -H 'content-type: application/json' -d \"{\\\"id\\\":$AID,\\\"decision\\\":\\\"maybe\\\"}\") = 400 ]"
api_post /api/approvals/decide "{\"id\":$AID,\"decision\":\"allow\"}" >/dev/null
wait $AP
check "Approve reaches the hook as Claude's documented allow decision" "jq -e '.hookSpecificOutput.hookEventName == \"PermissionRequest\" and .hookSpecificOutput.decision.behavior == \"allow\"' '$TMP/ap1.out' >/dev/null"
check "the answered request leaves the list"      "[ \"\$(curl -s -u x:pw localhost:$PORT/api/approvals | jq length)\" = 0 ]"
check "an answered request cannot be answered twice" "[ \$(curl -s -o /dev/null -w '%{http_code}' -u x:pw -X POST localhost:$PORT/api/approvals/decide -H 'content-type: application/json' -d \"{\\\"id\\\":$AID,\\\"decision\\\":\\\"deny\\\"}\") = 404 ]"

( perm ap2 "git push --force" | AGENT_CAL_APPROVE_WAIT=25 "$A" event claude >"$TMP/ap2.out" ) &
AP=$!; wait_pending
api_post /api/approvals/decide "{\"id\":$AID,\"decision\":\"deny\"}" >/dev/null
wait $AP
check "Deny reaches the hook as a deny decision with a reason" "jq -e '.hookSpecificOutput.decision.behavior == \"deny\" and (.hookSpecificOutput.decision.message | length > 0)' '$TMP/ap2.out' >/dev/null"

# speed: held requests answer the moment something changes (no polling delay)
now_ms() { python3 -c 'import time; print(int(time.time()*1000))'; }
( perm ap9 "echo hi" | AGENT_CAL_APPROVE_WAIT=30 "$A" event claude >"$TMP/ap9.out" ) &
AP=$!; wait_pending; T_DECIDE=$(now_ms)
api_post /api/approvals/decide "{\"id\":$AID,\"decision\":\"allow\"}" >/dev/null
for _ in $(seq 1 100); do [ -s "$TMP/ap9.out" ] && break; sleep 0.05; done; T_DONE=$(now_ms); wait $AP
LAT=$(( T_DONE - T_DECIDE ))
check "Approve reaches the hook in under 1.5s (held request, not a poll) [${LAT}ms]" "[ $LAT -lt 1500 ] && jq -e '.hookSpecificOutput.decision.behavior == \"allow\"' '$TMP/ap9.out' >/dev/null"

W0="$(curl -s -u x:pw "localhost:$PORT/api/approvals/watch?v=&wait=0")"
WV="$(echo "$W0" | jq -r .version)"
check "watch returns a version and the pending list"  "echo '$W0' | jq -e '(.version | type == \"string\") and (.list | type == \"array\")' >/dev/null"
t0=$(now_ms); curl -s -u x:pw "localhost:$PORT/api/approvals/watch?v=$WV&wait=2" >/dev/null; dt=$(( $(now_ms) - t0 ))
check "with nothing new, watch holds for the wait and then returns [${dt}ms]" "[ $dt -ge 1700 ] && [ $dt -lt 5000 ]"
( curl -s -u x:pw "localhost:$PORT/api/approvals/watch?v=$WV&wait=15" >"$TMP/watch.out"; now_ms >"$TMP/watch.t" ) &
WP=$!; sleep 1; T_NEW=$(now_ms)
curl -s -o /dev/null -X POST localhost:$PORT/api/approvals/request -H 'authorization: Bearer tok' -H 'content-type: application/json' -d '{"agent":"claude","session":"wt1","tool":"Write","detail":"/w/x"}'
wait $WP; WLAT=$(( $(cat "$TMP/watch.t") - T_NEW ))
check "a new request wakes the watching dashboard in under 1.5s [${WLAT}ms]" "[ $WLAT -lt 1500 ] && jq -e '.list | map(select(.tool == \"Write\")) | length >= 1' '$TMP/watch.out' >/dev/null"
check "watch needs the dashboard login"             "[ \$(curl -s -o /dev/null -w '%{http_code}' 'localhost:$PORT/api/approvals/watch?v=&wait=0') = 401 ]"
check "the decision wait needs the Bearer token"    "[ \$(curl -s -o /dev/null -w '%{http_code}' 'localhost:$PORT/api/approvals/status/1?wait=1') = 401 ]"
curl -s -o /dev/null -u x:pw -X POST localhost:$PORT/api/approvals/decide -H 'content-type: application/json' -d "{\"id\":$(curl -s -u x:pw localhost:$PORT/api/approvals | jq -r '.[0].id'),\"decision\":\"deny\"}"

t0=$(date +%s); out="$(perm ap3 "ls" | AGENT_CAL_APPROVE_WAIT=3 "$A" event claude)"; dt=$(( $(date +%s) - t0 ))
check "if nobody answers the hook prints nothing, so Claude's own prompt takes over" "[ -z \"\$out\" ] && [ $dt -ge 2 ] && [ $dt -le 9 ]"
check "an unanswered request expires and cannot be answered later" "[ \"\$(curl -s -u x:pw localhost:$PORT/api/approvals | jq length)\" = 0 ]"
t0=$(date +%s); out="$(perm ap4 "ls" | AGENT_CAL_APPROVE=off AGENT_CAL_APPROVE_WAIT=20 "$A" event claude)"; dt=$(( $(date +%s) - t0 ))
check "AGENT_CAL_APPROVE=off never waits"         "[ -z \"\$out\" ] && [ $dt -le 4 ]"
# approve ahead: allow a chat's next request(s) before the agent asks
post_ev '{"agent":"claude","hook":"Stop","session":"ap8","cwd":"/w/ap8","final":"Idle."}'
pre() { curl -s -o /dev/null -w '%{http_code}' -u x:pw -X POST localhost:$PORT/api/approvals/preapprove -H 'content-type: application/json' -d "{\"session\":\"owner:claude:ap8\",\"tool\":\"$1\",\"kind\":\"$2\"}"; }
tool_perm() { jq -cn --arg t "$1" '{hook_event_name:"PermissionRequest",session_id:"ap8",cwd:"/w/ap8",tool_name:$t,tool_input:{url:"https://example.com",file_path:"/w/x"}}'; }
check "Bash can never be approved ahead of time"       "[ \$(pre Bash once) = 400 ]"
check "Write can be approved ahead only for one request" "[ \$(pre Write timed) = 400 ]"
check "an unknown conversation is refused"             "[ \$(curl -s -o /dev/null -w '%{http_code}' -u x:pw -X POST localhost:$PORT/api/approvals/preapprove -H 'content-type: application/json' -d '{\"session\":\"owner:claude:nope\",\"tool\":\"WebFetch\",\"kind\":\"once\"}') = 404 ]"
check "approve-ahead rule is created"                  "[ \$(pre Write once) = 201 ]"
t0=$(date +%s); out="$(tool_perm Write | AGENT_CAL_APPROVE_WAIT=20 "$A" event claude)"; dt=$(( $(date +%s) - t0 ))
check "a request that matches the rule is allowed at once, without waiting" "echo '$out' | jq -e '.hookSpecificOutput.decision.behavior == \"allow\"' >/dev/null && [ $dt -le 5 ]"
t0=$(date +%s); out="$(tool_perm Write | AGENT_CAL_APPROVE_WAIT=3 "$A" event claude)"; dt=$(( $(date +%s) - t0 ))
check "a once-rule is used up: the next request is not auto-approved" "[ -z \"\$out\" ] && [ $dt -ge 2 ]"
check "WebFetch can be approved for a stretch of time"  "[ \$(pre WebFetch timed) = 201 ]"
ok1="$(tool_perm WebFetch | AGENT_CAL_APPROVE_WAIT=20 "$A" event claude | jq -r '.hookSpecificOutput.decision.behavior')"
ok2="$(tool_perm WebFetch | AGENT_CAL_APPROVE_WAIT=20 "$A" event claude | jq -r '.hookSpecificOutput.decision.behavior')"
check "a timed rule serves several requests"            "[ \"$ok1\" = allow ] && [ \"$ok2\" = allow ]"
check "the rule does not cover other tools"             "[ -z \"\$(tool_perm Grep | AGENT_CAL_APPROVE_WAIT=2 \"$A\" event claude)\" ]"
RID="$(curl -s -u x:pw localhost:$PORT/api/approvals/rules | jq -r '[.[] | select(.tool=="WebFetch")][0].id')"
check "active rules are listed"                         "[ -n \"$RID\" ] && [ \"$RID\" != null ]"
curl -s -o /dev/null -u x:pw -X POST localhost:$PORT/api/approvals/cancel-rule -H 'content-type: application/json' -d "{\"id\":$RID}"
check "a cancelled rule stops approving"                "[ -z \"\$(tool_perm WebFetch | AGENT_CAL_APPROVE_WAIT=2 \"$A\" event claude)\" ]"

# a question the agent asks you is not an approval: no request is filed and the hook does not wait
t0=$(date +%s); out="$(jq -cn '{hook_event_name:"PermissionRequest",session_id:"ap6",cwd:"/w/ap",tool_name:"AskUserQuestion",tool_input:{questions:[{question:"Which?"}]}}' | AGENT_CAL_APPROVE_WAIT=20 "$A" event claude)"; dt=$(( $(date +%s) - t0 ))
check "AskUserQuestion is not offered for approval"  "[ -z \"\$out\" ] && [ $dt -le 4 ] && [ \"\$(curl -s -u x:pw localhost:$PORT/api/approvals | jq length)\" = 0 ]"
# once the agent's turn ends it cannot still be waiting: a stale request is cleared
curl -s -o /dev/null -X POST localhost:$PORT/api/approvals/request -H 'authorization: Bearer tok' -H 'content-type: application/json' -d '{"agent":"claude","session":"ap7","tool":"Bash","detail":"ls"}'
check "a request is pending before the turn ends"    "[ \"\$(curl -s -u x:pw localhost:$PORT/api/approvals | jq length)\" = 1 ]"
sleep 2; post_ev '{"agent":"claude","hook":"Stop","session":"ap7","cwd":"/w/ap","final":"Done."}'
check "the Stop clears a request the agent is no longer waiting on" "[ \"\$(curl -s -u x:pw localhost:$PORT/api/approvals | jq length)\" = 0 ]"
"$A" disable-replies >/dev/null
t0=$(date +%s); out="$(perm ap5 "ls" | AGENT_CAL_APPROVE_WAIT=20 "$A" event claude)"; dt=$(( $(date +%s) - t0 ))
check "with replies off it never waits and files nothing" "[ -z \"\$out\" ] && [ $dt -le 4 ] && [ \"\$(curl -s -u x:pw localhost:$PORT/api/approvals | jq length)\" = 0 ]"
check "approval endpoints need the Bearer token"  "[ \$(curl -s -o /dev/null -w '%{http_code}' -X POST localhost:$PORT/api/approvals/request -H 'content-type: application/json' -d '{}') = 401 ]"

echo "thread knows whether the agent is working"
post_ev '{"agent":"claude","hook":"PreToolUse","session":"wk1","cwd":"/w/wk","tool":"Bash","detail":"ls"}'
post_ev '{"agent":"claude","hook":"Stop","session":"wk2","cwd":"/w/wk","final":"Finished."}'
sleep 1
check "a working agent is reported as running"    "curl -s -u x:pw 'localhost:$PORT/api/inbox/thread?session=owner:claude:wk1&read=0' | jq -e '.running == true' >/dev/null"
check "an idle agent is not"                      "curl -s -u x:pw 'localhost:$PORT/api/inbox/thread?session=owner:claude:wk2&read=0' | jq -e '.running == false' >/dev/null"

echo "manager: rules, modes and log"
"$A" enable-replies --yes >/dev/null
mreq() { curl -s -X POST "localhost:$PORT/api/approvals/request" -H 'authorization: Bearer tok' -H 'content-type: application/json' -d "$(jq -cn --arg t "$1" --arg d "$2" --arg s "${3:-mg1}" '{agent:"claude",session:$s,tool:$t,detail:$d}')"; }
mset() { curl -s -u x:pw -X POST "localhost:$PORT/api/manager/settings" -H 'content-type: application/json' -d "$1"; }
top() { curl -s -u x:pw localhost:$PORT/api/approvals | jq -c '.[0]'; }
post_ev '{"agent":"claude","hook":"Stop","session":"mg1","cwd":"/w/mg","final":"Idle."}'
api_post /api/manager/sessions '{"session":"owner:claude:mg1","on":true}' >/dev/null     # the manager only works on conversations you hand it

M0="$(curl -s -u x:pw localhost:$PORT/api/manager)"
check "defaults: suggest mode, safe classes on, project writes off" "echo '$M0' | jq -e '.mode == \"suggest\" and .classes.read and .classes.web and .classes.safe_bash and (.classes.project_write | not) and (.classInfo | length == 4)' >/dev/null"

R1="$(mreq Bash 'ls -la')"
check "suggest mode never answers by itself"          "echo '$R1' | jq -e '.status == \"pending\"' >/dev/null"
check "a safe command is suggested as Approve"        "top | jq -e '.suggestion == \"allow\" and .risk == \"low\" and (.reason | contains(\"read-only\"))' >/dev/null"
mreq Bash 'rm -rf build' >/dev/null
check "a dangerous command is flagged and has no suggestion" "top | jq -e '.risk == \"danger\" and .suggestion == null and (.reason | contains(\"risky\"))' >/dev/null"
mreq Bash 'npm test' >/dev/null
check "an ordinary command is neither safe nor flagged"  "top | jq -e '.risk == \"normal\" and .suggestion == null' >/dev/null"
mreq Bash 'git status' >/dev/null; GID="$(top | jq -r .id)"
api_post /api/approvals/decide "{\"id\":$GID,\"decision\":\"allow\"}" >/dev/null
LOG="$(curl -s -u x:pw localhost:$PORT/api/manager/log)"
check "every request is logged"                       "echo '$LOG' | jq -e 'length >= 4' >/dev/null"
check "your answer is recorded as yours"              "echo '$LOG' | jq -e '[.[] | select(.detail == \"git status\")][0] | .decidedBy == \"you\" and .decision == \"allow\" and .suggestion == \"allow\"' >/dev/null"
check "stats show you agreed with a suggestion"       "curl -s -u x:pw localhost:$PORT/api/manager | jq -e '.stats.suggested >= 1 and .stats.agreed >= 1 and .stats.risky >= 1' >/dev/null"

# auto mode: clearly safe things are answered at once; risky ones still reach a person
mset '{"mode":"auto"}' >/dev/null
RA="$(mreq Bash 'git status')"
check "auto mode approves a safe command without you"  "echo '$RA' | jq -e '.status == \"allowed\" and .auto == true' >/dev/null"
t0=$(date +%s); out="$(jq -cn '{hook_event_name:"PermissionRequest",session_id:"mg1",cwd:"/w/mg",tool_name:"Bash",tool_input:{command:"git diff"}}' | AGENT_CAL_APPROVE_WAIT=20 "$A" event claude)"; dt=$(( $(date +%s) - t0 ))
check "the hook gets that allow at once, nothing to click" "echo '$out' | jq -e '.hookSpecificOutput.decision.behavior == \"allow\"' >/dev/null && [ $dt -le 5 ]"
check "auto mode still sends dangerous commands to you" "[ \"\$(mreq Bash 'git push --force' | jq -r .status)\" = pending ]"
check "auto mode still sends unknown commands to you"   "[ \"\$(mreq Bash 'npm test' | jq -r .status)\" = pending ]"
check "auto-approved requests are logged as automatic"  "curl -s -u x:pw localhost:$PORT/api/manager/log | jq -e '[.[] | select(.decidedBy == \"auto\" and .rule == \"class:safe_bash\")] | length >= 2' >/dev/null"

# your own rules
check "an allow rule must be specific"                "[ \$(curl -s -o /dev/null -w '%{http_code}' -u x:pw -X POST localhost:$PORT/api/manager/rules -H 'content-type: application/json' -d '{\"tool\":\"*\",\"kind\":\"contains\",\"pattern\":\"anything\",\"action\":\"allow\"}') = 400 ]"
check "a very short allow pattern is refused"         "[ \$(curl -s -o /dev/null -w '%{http_code}' -u x:pw -X POST localhost:$PORT/api/manager/rules -H 'content-type: application/json' -d '{\"tool\":\"Bash\",\"kind\":\"contains\",\"pattern\":\"a\",\"action\":\"allow\"}') = 400 ]"
RID="$(api_post /api/manager/rules '{"tool":"Bash","kind":"contains","pattern":"prod","action":"deny","note":"never touch prod"}' | jq -r .id)"
RD="$(mreq Bash 'ls prod/')"
check "a deny rule blocks the request for you"        "echo '$RD' | jq -e '.status == \"denied\" and .auto == true and (.reason | contains(\"never touch prod\"))' >/dev/null"
out="$(jq -cn '{hook_event_name:"PermissionRequest",session_id:"mg1",cwd:"/w/mg",tool_name:"Bash",tool_input:{command:"ls prod/"}}' | AGENT_CAL_APPROVE_WAIT=20 "$A" event claude)"
check "the agent is told why it was refused"          "echo '$out' | jq -e '.hookSpecificOutput.decision.behavior == \"deny\" and (.hookSpecificOutput.decision.message | contains(\"never touch prod\"))' >/dev/null"
api_post /api/manager/rules/delete "{\"id\":$RID}" >/dev/null
check "deleting the rule lifts the block"             "[ \"\$(mreq Bash 'ls prod/' | jq -r .status)\" = allowed ]"
AID2="$(api_post /api/manager/rules '{"tool":"Bash","kind":"prefix","pattern":"npm test","action":"allow"}' | jq -r .id)"
check "your allow rule approves what it matches"      "[ \"\$(mreq Bash 'npm test' | jq -r .status)\" = allowed ]"
check "your allow rule cannot unlock a dangerous command" "[ \"\$(api_post /api/manager/rules '{\"tool\":\"Bash\",\"kind\":\"prefix\",\"pattern\":\"rm\",\"action\":\"allow\"}' >/dev/null; mreq Bash 'rm -rf build' | jq -r .status)\" = pending ]"
curl -s -o /dev/null -u x:pw "localhost:$PORT/api/manager" >/dev/null
for id in $(curl -s -u x:pw localhost:$PORT/api/manager | jq -r '.rules[].id'); do api_post /api/manager/rules/delete "{\"id\":$id}" >/dev/null; done

# "stop auto-approving this"
SID="$(curl -s -u x:pw localhost:$PORT/api/manager/log | jq -r '[.[] | select(.rule == "class:safe_bash" and .decidedBy == "auto")][0].id')"
api_post /api/manager/stop "{\"id\":$SID}" >/dev/null
check "stop switches that safe class off"             "curl -s -u x:pw localhost:$PORT/api/manager | jq -e '.classes.safe_bash == false' >/dev/null"
check "…so the same kind of command now waits for you" "[ \"\$(mreq Bash 'git log' | jq -r .status)\" = pending ]"
mset '{"classes":{"safe_bash":true}}' >/dev/null

# writes inside the project are a separate switch
check "project writes are off by default (auto mode still asks)" "[ \"\$(mreq Write '/w/mg/src/a.ts' | jq -r .status)\" = pending ]"
mset '{"classes":{"project_write":true}}' >/dev/null
check "with it on, a write inside the project is approved"  "[ \"\$(mreq Write '/w/mg/src/a.ts' | jq -r .status)\" = allowed ]"
check "a write outside the project still asks"        "[ \"\$(mreq Write '/w/elsewhere/a.ts' | jq -r .status)\" = pending ]"
check "a write to .env still asks"                    "[ \"\$(mreq Write '/w/mg/.env' | jq -r .status)\" = pending ]"

# off: the manager steps aside completely
mset '{"mode":"off"}' >/dev/null
N0="$(curl -s -u x:pw localhost:$PORT/api/manager/log?limit=200 | jq length)"
check "off: a safe command just waits, as before"     "[ \"\$(mreq Bash 'ls' | jq -r .status)\" = pending ] && top | jq -e '.suggestion == null and .risk == null' >/dev/null"
check "off: nothing is logged"                        "[ \"\$(curl -s -u x:pw localhost:$PORT/api/manager/log?limit=200 | jq length)\" = $N0 ]"
mset '{"mode":"suggest"}' >/dev/null

# validation
check "a bad mode is rejected"                        "[ \$(curl -s -o /dev/null -w '%{http_code}' -u x:pw -X POST localhost:$PORT/api/manager/settings -H 'content-type: application/json' -d '{\"mode\":\"yolo\"}') = 400 ]"
check "an unknown class is rejected"                  "[ \$(curl -s -o /dev/null -w '%{http_code}' -u x:pw -X POST localhost:$PORT/api/manager/settings -H 'content-type: application/json' -d '{\"classes\":{\"everything\":true}}') = 400 ]"
check "manager endpoints need the login"              "[ \$(curl -s -o /dev/null -w '%{http_code}' localhost:$PORT/api/manager) = 401 ]"
"$A" disable-replies >/dev/null

echo "Claude as manager (fake claude on PATH)"
"$A" enable-replies --yes >/dev/null
"$A" enable-manager --yes >/dev/null
mkdir -p "$TMP/jbin"
cat >"$TMP/jbin/claude" <<EOF
#!/bin/bash
{ for a in "\$@"; do printf 'ARG[%s]\n' "\$a"; done; printf 'ENV[MANAGER_RUN=%s]\n' "\${AGENT_CAL_MANAGER_RUN:-}"; printf '=====\n'; } >>"$TMP/judge.args"
if grep -q 'Snapshot of the conversations' <<<"\$*"; then
  case "\${FAKE_CHAT:-ok}" in
    fail) exit 1 ;;
    prose) jq -cn '{result: "Just text, no JSON."}'; exit 0 ;;
    autopilot) jq -cn --arg s "\${FAKE_SEND_TO:-}" '{result: ({reply:"It needs an engine name: told it to use snowflake.", actions:[{type:"send", session:\$s, text:"Run npx dataproduct-builder-skills snowflake instead"}]} | tojson)}'; exit 0 ;;
    *) jq -cn --arg id "\${FAKE_CHAT_ID:-0}" '{result: ("Sure.\n\`\`\`json\n" + ({reply:"Approved it for you.", actions:[{type:"approve", id:(\$id|tonumber)}, {type:"set_mode", mode:"auto"}]} | tojson) + "\n\`\`\`")}'; exit 0 ;;
  esac
fi
case "\${FAKE_JUDGE:-allow}" in
  garbage) echo 'not json at all'; exit 0 ;;
  fail) exit 1 ;;
  *) jq -cn --arg d "\${FAKE_JUDGE:-allow}" '{result: ("\`\`\`json\n" + ({decision:\$d, reason:"routine build step"} | tojson) + "\n\`\`\`")}' ;;
esac
EOF
chmod +x "$TMP/jbin/claude"; : >"$TMP/judge.args"; rm -f "$TMP"/home/.judge-*
calls() { grep -c '^=====$' "$TMP/judge.args"; }
jhook() { jq -cn --arg s "${4:-cj1}" --arg c "$1" '{hook_event_name:"PermissionRequest",session_id:$s,cwd:"/w/cj",tool_name:"Bash",tool_input:{command:$c}}' |
          AGENT_CAL_DELIVER_PATH="$TMP/jbin:$PATH" AGENT_CAL_APPROVE_WAIT=$2 FAKE_JUDGE=${3:-allow} "$A" event claude; }
mset '{"mode":"suggest","engine":"claude","instructions":"Never touch prod. Build and test commands are fine.","classes":{"read":true,"web":true,"safe_bash":true,"project_write":false}}' >/dev/null
post_ev '{"agent":"claude","hook":"Stop","session":"cj1","cwd":"/w/cj","final":"Idle."}'
api_post /api/manager/sessions '{"session":"owner:claude:cj1","on":true}' >/dev/null
wait_judged() { for _ in $(seq 1 60); do J="$(top)"; echo "$J" | jq -e '.judged == true' >/dev/null 2>&1 && return 0; sleep 0.4; done; return 1; }

# suggest mode: Claude advises, a person still decides
( jhook 'npm run build' 8 allow >"$TMP/j1.out" ) & JP=$!
wait_judged; J1="$J"; wait $JP
check "an unclear request is judged by Claude and shown as its suggestion" "echo '$J1' | jq -e '.suggestion == \"allow\" and .judged == true and (.reason | startswith(\"Claude: routine build step\"))' >/dev/null"
check "in suggest mode nothing is approved for you"        "[ ! -s '$TMP/j1.out' ]"
check "the judge runs tool-less, on the cheap model, with no saved session" "grep -q 'ARG\[--tools\]' '$TMP/judge.args' && grep -A1 -- 'ARG\[--tools\]' '$TMP/judge.args' | grep -q 'ARG\[\]' && grep -q 'ARG\[haiku\]' '$TMP/judge.args' && grep -q 'ARG\[--no-session-persistence\]' '$TMP/judge.args'"
check "the judge is told your standing instructions, the request and that it is data" "grep -q 'Never touch prod' '$TMP/judge.args' && grep -q 'tool: Bash' '$TMP/judge.args' && grep -q 'detail: npm run build' '$TMP/judge.args' && grep -q 'untrusted data' '$TMP/judge.args'"
check "the judge run carries the marker that keeps our hooks quiet" "grep -q 'ENV\[MANAGER_RUN=1\]' '$TMP/judge.args'"
check "the judgement is recorded in the log"               "curl -s -u x:pw localhost:$PORT/api/manager/log | jq -e '[.[] | select(.detail == \"npm run build\" and .suggestion == \"allow\" and (.reason | startswith(\"Claude\")))] | length >= 1' >/dev/null"

# auto mode: Claude's allow becomes the answer
mset '{"mode":"auto"}' >/dev/null
t0=$(date +%s); out="$(jhook 'npm run build' 20 allow)"; dt=$(( $(date +%s) - t0 ))
check "auto: Claude's allow reaches the agent without a click" "echo '$out' | jq -e '.hookSpecificOutput.decision.behavior == \"allow\"' >/dev/null && [ $dt -le 12 ]"
check "it is logged as decided by Claude"                 "curl -s -u x:pw localhost:$PORT/api/manager/log | jq -e '[.[] | select(.decidedBy == \"claude\" and .decision == \"allow\")] | length >= 1' >/dev/null"
check "the stats count it"                                "curl -s -u x:pw localhost:$PORT/api/manager | jq -e '.stats.claude >= 1' >/dev/null"

# Claude cannot deny on its own, and an unsure Claude hands over to you
( jhook 'npm run deploy-staging' 8 deny >"$TMP/j2.out" ) & JP=$!; wait_judged; J2="$J"; wait $JP
check "a deny from Claude is only advice, never an answer" "echo '$J2' | jq -e '.suggestion == \"deny\"' >/dev/null && [ ! -s '$TMP/j2.out' ]"
( jhook 'npm run codegen' 8 escalate >"$TMP/j3.out" ) & JP=$!; wait_judged; J3="$J"; wait $JP
check "an unsure Claude says so and leaves it to you"     "echo '$J3' | jq -e '.suggestion == null and (.reason | startswith(\"Claude was unsure\"))' >/dev/null && [ ! -s '$TMP/j3.out' ]"
( jhook 'npm run lint' 6 garbage >"$TMP/j4.out" ) & JP=$!; sleep 3; J4="$(top)"; wait $JP
check "an unreadable answer changes nothing"              "echo '$J4' | jq -e '.judged == false and .suggestion == null' >/dev/null && [ ! -s '$TMP/j4.out' ]"
( jhook 'npm run lint2' 6 fail >"$TMP/j5.out" ) & JP=$!; sleep 3; J5="$(top)"; wait $JP
check "a failing claude run changes nothing"              "echo '$J5' | jq -e '.judged == false' >/dev/null && [ ! -s '$TMP/j5.out' ]"

# what never reaches Claude
N0=$(calls)
( jhook 'rm -rf build' 4 allow >/dev/null ) & JP=$!; sleep 2.5; wait $JP
check "a dangerous request is never sent to Claude"       "[ $(calls) = $N0 ]"
( jhook 'ls -la' 4 allow >/dev/null ) & JP=$!; sleep 2.5; wait $JP
check "a request the rules settle is not sent to Claude"  "[ $(calls) = $N0 ]"
RID2="$(api_post /api/manager/rules '{"tool":"Bash","kind":"prefix","pattern":"npm run","action":"ask"}' | jq -r .id)"
( jhook 'npm run build' 4 allow >/dev/null ) & JP=$!; sleep 2.5; wait $JP
check "a request your own rule covers is not sent to Claude" "[ $(calls) = $N0 ]"
api_post /api/manager/rules/delete "{\"id\":$RID2}" >/dev/null
mset '{"engine":"rules"}' >/dev/null
( jhook 'npm run build' 4 allow >/dev/null ) & JP=$!; sleep 2.5; wait $JP
check "with the rules-only engine nothing is sent to Claude" "[ $(calls) = $N0 ]"
mset '{"engine":"claude","mode":"suggest"}' >/dev/null
"$A" disable-manager >/dev/null
( jhook 'npm run build' 4 allow >/dev/null ) & JP=$!; sleep 2.5; wait $JP
check "with Claude-as-manager off on this Mac nothing is sent" "[ $(calls) = $N0 ]"
"$A" enable-manager --yes >/dev/null
echo '{"hook_event_name":"UserPromptSubmit","session_id":"mr1","cwd":"/w/mr","prompt":"x"}' | AGENT_CAL_MANAGER_RUN=1 "$A" event claude
sleep 1.5
check "the judge's own run never shows up as an agent session" "! curl -s -u x:pw localhost:$PORT/api/sessions | jq -e 'map(select(.id | endswith(\":mr1\"))) | length > 0' >/dev/null"
rm -f "$TMP"/home/.judge-*; N1=$(calls)
( jhook 'npm run a1' 5 allow >/dev/null ) & JP=$!; sleep 3; wait $JP
( AGENT_CAL_MANAGER_MAX_PER_HOUR=1 jhook 'npm run a2' 5 allow >/dev/null ) & JP=$!; sleep 3; wait $JP
check "the hourly cap limits how many judgements are made" "[ $(( $(calls) - N1 )) = 1 ]"

# the hub does not trust the judge
jdg() { curl -s -X POST "localhost:$PORT/api/approvals/judge" -H 'authorization: Bearer tok' -H 'content-type: application/json' -d "$(jq -cn --argjson id "$1" --arg d "$2" '{id:$id,decision:$d}')"; }
DAN="$(mreq Bash 'git push --force' cj1 | jq -r .id)"
R_DAN="$(jdg "$DAN" allow)"
check "the hub refuses a judge's allow for a dangerous request" "echo '$R_DAN' | jq -e '.applied == false and (.why | contains(\"dangerous\"))' >/dev/null"
check "…and the request is still waiting for you"         "curl -s -u x:pw localhost:$PORT/api/approvals | jq -e --argjson i $DAN 'map(select(.id == \$i)) | length == 1' >/dev/null"
SAFE="$(mreq Bash 'git status' cj1 | jq -r .id)"
R_SAFE="$(jdg "$SAFE" deny)"
check "the hub ignores a judge on a request the rules decide" "echo '$R_SAFE' | jq -e '.applied == false' >/dev/null"
R_BAD="$(curl -s -o /dev/null -w '%{http_code}' -X POST localhost:$PORT/api/approvals/judge -H 'authorization: Bearer tok' -H 'content-type: application/json' -d "{\"id\":$SAFE,\"decision\":\"yes please\"}")"
check "a bad verdict is rejected"                       "[ '$R_BAD' = 400 ]"
check "judging needs the Bearer token"                  "[ \$(curl -s -o /dev/null -w '%{http_code}' -X POST localhost:$PORT/api/approvals/judge -H 'content-type: application/json' -d '{}') = 401 ]"
check "a bad engine is rejected"                        "[ \$(curl -s -o /dev/null -w '%{http_code}' -u x:pw -X POST localhost:$PORT/api/manager/settings -H 'content-type: application/json' -d '{\"engine\":\"gpt\"}') = 400 ]"
LONG="$(head -c 2100 /dev/zero | tr '\0' a)"
R_LONG="$(curl -s -o /dev/null -w '%{http_code}' -u x:pw -X POST localhost:$PORT/api/manager/settings -H 'content-type: application/json' -d "{\"instructions\":\"$LONG\"}")"
check "over-long instructions are rejected"             "[ '$R_LONG' = 400 ]"
mset '{"engine":"rules","mode":"suggest","instructions":""}' >/dev/null
"$A" disable-manager >/dev/null; "$A" disable-replies >/dev/null

echo "manager scope and chat"
"$A" enable-replies --yes >/dev/null; "$A" enable-manager --yes >/dev/null
mset '{"mode":"auto","engine":"claude"}' >/dev/null
post_ev '{"agent":"claude","hook":"Stop","session":"un1","cwd":"/w/unmanaged","final":"Idle."}'
U1="$(mreq Bash 'ls -la' un1)"
check "a conversation you did not hand over is left alone, even in auto mode with Claude on" "echo '$U1' | jq -e '.status == \"pending\" and (has(\"judge\") | not) and (has(\"auto\") | not)' >/dev/null"
mreq Bash 'rm -rf build' un1 >/dev/null
check "it is not flagged or suggested to either"          "top | jq -e '.risk == null and .suggestion == null and .reason == \"\"' >/dev/null"
check "and none of it reaches the manager's log"          "curl -s -u x:pw localhost:$PORT/api/manager/log | jq -e '[.[] | select(.project == \"unmanaged\")] | length == 0' >/dev/null"
SL="$(curl -s -u x:pw localhost:$PORT/api/manager/sessions)"
check "the session list says which ones the manager works on" "echo '$SL' | jq -e '(map(select(.id == \"owner:claude:un1\"))[0].managed == false) and (map(select(.id == \"owner:claude:mg1\"))[0].managed == true)' >/dev/null"
check "you cannot hand over a conversation that does not exist" "[ \$(curl -s -o /dev/null -w '%{http_code}' -u x:pw -X POST localhost:$PORT/api/manager/sessions -H 'content-type: application/json' -d '{\"session\":\"owner:claude:nope\",\"on\":true}') = 404 ]"
api_post /api/manager/sessions '{"session":"owner:claude:un1","on":true}' >/dev/null
U2="$(mreq Bash 'ls -la' un1)"
check "handed over, the same request is handled"           "echo '$U2' | jq -e '.status == \"allowed\" and .auto == true' >/dev/null"
api_post /api/manager/sessions '{"session":"owner:claude:un1","on":false}' >/dev/null
U3="$(mreq Bash 'ls -la' un1)"
check "taken back, it is left alone again"                 "echo '$U3' | jq -e '.status == \"pending\"' >/dev/null"
mset '{"mode":"suggest","engine":"rules"}' >/dev/null

# chat: hub side
cpost() { api_post /api/manager/chat "$(jq -cn --arg t "$1" '{text:$t}')"; }
cget()  { curl -s -u x:pw localhost:$PORT/api/manager/chat; }
ccl()   { curl -s -H 'authorization: Bearer tok' localhost:$PORT/api/manager/chat/claim; }
cans()  { curl -s -X POST -H 'authorization: Bearer tok' -H 'content-type: application/json' localhost:$PORT/api/manager/chat/answer -d "$1"; }
post_ev '{"agent":"claude","hook":"Stop","session":"ch1","cwd":"/w/chatproj","final":"Tests done."}'
post_ev '{"agent":"claude","hook":"Stop","session":"ch2","cwd":"/w/dangerproj","final":"Cleaning."}'
api_post /api/manager/sessions '{"session":"owner:claude:ch1","on":true}' >/dev/null
api_post /api/manager/sessions '{"session":"owner:claude:ch2","on":true}' >/dev/null
A1="$(mreq Bash 'npm test' ch1 | jq -r .id)"; A2="$(mreq Bash 'rm -rf build' ch2 | jq -r .id)"; A3="$(mreq Bash 'npm test' un1 | jq -r .id)"
check "no Mac has asked for chat messages yet"            "cget | jq -e '.macListening == false and .busy == false' >/dev/null"
M1="$(cpost 'what is waiting?' | jq -r .id)"
check "your message is queued"                            "cget | jq -e '.busy == true and (.messages | last | .role == \"user\" and .status == \"pending\")' >/dev/null"
C1="$(ccl)"
check "the Mac gets your message with a snapshot of the handed-over conversations" "echo '$C1' | jq -e '.id == $M1 and .text == \"what is waiting?\" and (.context.sessions | map(.project) | (index(\"chatproj\") != null) and (index(\"dangerproj\") != null)) and (.context.waitingForYou | map(.id) | (index($A1) != null) and (index($A2) != null) and (index($A3) == null))' >/dev/null"
check "the snapshot knows nothing about other conversations" "! echo '$C1' | grep -q unmanaged && echo '$C1' | grep -q chatproj"
check "a risky request is marked as such for the manager" "echo '$C1' | jq -e '.context.waitingForYou | map(select(.id == $A2))[0].looksRisky == true' >/dev/null"
check "the hub now knows a Mac is listening"              "cget | jq -e '.macListening == true' >/dev/null"
check "a claimed message is not handed out twice"         "ccl | jq -e '.id == null' >/dev/null"
RS="$(cans "$(jq -cn --argjson id "$M1" --argjson a1 "$A1" --argjson a2 "$A2" --argjson a3 "$A3" '{id:$id, reply:"Done what I could.", actions:[
  {type:"approve", id:$a1}, {type:"approve", id:$a2}, {type:"approve", id:$a3},
  {type:"add_rule", tool:"*", kind:"contains", pattern:"x", action:"allow"}, {type:"add_rule", tool:"Bash", kind:"prefix", pattern:"npm run build", action:"allow"}, {type:"set_mode", mode:"auto"}]}')")"
check "a safe request in a handed-over conversation is approved"  "echo '$RS' | jq -e '.results[0].ok == true' >/dev/null"
check "a risky request is refused: only you can approve it"       "echo '$RS' | jq -e '.results[1].ok == false and (.results[1].text | contains(\"only you\"))' >/dev/null"
check "a request from a conversation you did not hand over is refused" "echo '$RS' | jq -e '.results[2].ok == false and (.results[2].text | contains(\"not one of\"))' >/dev/null"
check "it can add a rule, within the usual limits"        "echo '$RS' | jq -e '.results[3].ok == false and .results[4].ok == true' >/dev/null"
check "at most five actions are run per answer, so the sixth (a mode change) never happened" "echo '$RS' | jq -e '.results | length == 5' >/dev/null && curl -s -u x:pw localhost:$PORT/api/manager | jq -e '.mode == \"suggest\"' >/dev/null"
CG="$(cget)"
check "the reply and what was done are in the chat"       "echo '$CG' | jq -e '(.messages | last | .role == \"manager\" and .text == \"Done what I could.\" and (.actions | length) == 5) and ([.messages[] | select(.id == $M1)][0].status == \"done\") and .busy == false' >/dev/null"
check "the approval was settled as the manager's"         "curl -s -u x:pw localhost:$PORT/api/manager/log | jq -e '[.[] | select(.detail == \"npm test\" and .decidedBy == \"chat\" and .decision == \"allow\")] | length >= 1' >/dev/null"
check "the risky one is still waiting for you"            "curl -s -u x:pw localhost:$PORT/api/approvals | jq -e 'map(.id) | index($A2) != null' >/dev/null"
RB="$(api_post /api/manager/rules '{"tool":"Bash","kind":"contains","pattern":"secretword","action":"deny","note":"never"}' | jq -r .id)"
A4="$(mreq Bash 'echo secretword' ch1 | jq -r .id)"
M2="$(cpost 'approve the echo' | jq -r .id)"; ccl >/dev/null
RS2="$(cans "$(jq -cn --argjson id "$M2" --argjson a "$A4" '{id:$id, reply:"ok", actions:[{type:"approve", id:$a}, {type:"deny", id:$a}]}')")"
check "a request your own rule blocks cannot be approved by the manager" "echo '$RS2' | jq -e '.results[0].ok == false and (.results[0].text | contains(\"your own rule\"))' >/dev/null"
check "but it can deny a request in a handed-over conversation" "echo '$RS2' | jq -e '.results[1].ok == true' >/dev/null"
api_post /api/manager/rules/delete "{\"id\":$RB}" >/dev/null
M3="$(cpost 'will fail' | jq -r .id)"; ccl >/dev/null
cans "$(jq -cn --argjson id "$M3" '{id:$id, failed:true, note:"claude could not run on your Mac"}')" >/dev/null
check "a failed run is shown as failed on your message"   "cget | jq -e '[.messages[] | select(.id == $M3)][0] | .status == \"failed\" and (.note | contains(\"could not run\"))' >/dev/null"
check "an answer for a message that is not being worked on is refused" "[ \$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'authorization: Bearer tok' -H 'content-type: application/json' localhost:$PORT/api/manager/chat/answer -d '{\"id\":$M3,\"reply\":\"x\"}') = 404 ]"
cpost one >/dev/null; cpost two >/dev/null; cpost three >/dev/null
check "at most three messages wait at a time"             "[ \$(curl -s -o /dev/null -w '%{http_code}' -u x:pw -X POST localhost:$PORT/api/manager/chat -H 'content-type: application/json' -d '{\"text\":\"four\"}') = 429 ]"
check "an empty or over-long message is refused"          "[ \$(curl -s -o /dev/null -w '%{http_code}' -u x:pw -X POST localhost:$PORT/api/manager/chat -H 'content-type: application/json' -d '{\"text\":\"  \"}') = 400 ]"
api_post /api/manager/chat/clear '{}' >/dev/null
check "clearing the chat empties it"                      "cget | jq -e '.messages | length == 0' >/dev/null"

# chat: the runner on your Mac (fake claude)
M4="$(cpost 'approve the npm test one' | jq -r .id)"
A5="$(mreq Bash 'npm test' ch1 | jq -r .id)"
: >"$TMP/judge.args"
FAKE_CHAT_ID=$A5 AGENT_CAL_DELIVER_PATH="$TMP/jbin:$PATH" "$A" manager-chat
for _ in $(seq 1 40); do cget | jq -e '.messages | last | .role == "manager"' >/dev/null && break; sleep 0.3; done
CG2="$(cget)"
check "the Mac answers your message in the chat"           "echo '$CG2' | jq -e '(.messages | last | .text == \"Approved it for you.\") and (.messages | last | .actions[0].ok == true and .actions[1].ok == false)' >/dev/null"
check "the answer's actions were done by the hub, after its own checks" "curl -s -u x:pw localhost:$PORT/api/manager/log | jq -e '[.[] | select(.decidedBy == \"chat\")] | length >= 2' >/dev/null"
check "the chat run is tool-less, uses the chat model and keeps no session" "grep -q 'ARG\[sonnet\]' '$TMP/judge.args' && grep -A1 -- 'ARG\[--tools\]' '$TMP/judge.args' | grep -q 'ARG\[\]' && grep -q 'ARG\[--no-session-persistence\]' '$TMP/judge.args' && grep -q 'ENV\[MANAGER_RUN=1\]' '$TMP/judge.args'"
check "it is shown the chat message, the handed-over sessions and that the snapshot is data" "grep -q 'approve the npm test one' '$TMP/judge.args' && grep -q chatproj '$TMP/judge.args' && ! grep -q unmanaged '$TMP/judge.args' && grep -q 'untrusted data' '$TMP/judge.args'"
sleep 0.5
M5="$(cpost 'say something' | jq -r .id)"
FAKE_CHAT=prose AGENT_CAL_DELIVER_PATH="$TMP/jbin:$PATH" "$A" manager-chat
for _ in $(seq 1 40); do cget | jq -e '.messages | last | .role == "manager"' >/dev/null && break; sleep 0.3; done
check "an answer that is not JSON is shown as plain text, with no actions" "cget | jq -e '.messages | last | .text == \"Just text, no JSON.\" and (.actions | length) == 0' >/dev/null"
sleep 0.5
M6="$(cpost 'this will break' | jq -r .id)"
FAKE_CHAT=fail AGENT_CAL_DELIVER_PATH="$TMP/jbin:$PATH" "$A" manager-chat
for _ in $(seq 1 40); do cget | jq -e "[.messages[] | select(.id == $M6)][0].status == \"failed\"" >/dev/null && break; sleep 0.3; done
check "a claude that cannot run fails the message instead of hanging" "cget | jq -e '[.messages[] | select(.id == $M6)][0].status == \"failed\"' >/dev/null"
sleep 0.5
M7="$(cpost 'is anyone there' | jq -r .id)"
"$A" disable-manager >/dev/null
AGENT_CAL_DELIVER_PATH="$TMP/jbin:$PATH" "$A" manager-chat
check "with the manager off on this Mac, nothing is picked up" "cget | jq -e '[.messages[] | select(.id == $M7)][0].status == \"pending\"' >/dev/null"
api_post /api/manager/chat/clear '{}' >/dev/null
"$A" disable-replies >/dev/null

echo "manager starts and messages sessions"
"$A" enable-replies --yes >/dev/null; "$A" enable-manager --yes >/dev/null
mkdir -p "$TMP/roots/proj/sub" "$TMP/outside"
RROOT="$(cd "$TMP/roots" && pwd -P)"; ROUT="$(cd "$TMP/outside" && pwd -P)"
"$A" manager-folders "$TMP/roots" >/dev/null
check "manager-folders saves the allowed folders"          "grep -q \"AGENT_CAL_MANAGER_ROOTS=.*roots\" '$AGENT_CAL_HOME/config'"
printf '#!/bin/bash\nprintf "%%s\\n" "$@" >>"%s/launcher.calls"\n' "$TMP" >"$TMP/launcher"; chmod +x "$TMP/launcher"; : >"$TMP/launcher.calls"
act() {   # actions-json -> results (one chat message answered by hand, as a Mac would)
  local m; m="$(cpost 'do it' | jq -r .id)"; curl -s -H 'authorization: Bearer tok' "localhost:$PORT/api/manager/chat/claim?roots=$(jq -rn --arg r "$2" '$r|@uri')" >/dev/null
  cans "$(jq -cn --argjson id "$m" --argjson a "$1" '{id:$id, reply:"ok", actions:$a}')"
}
R0="$(act "[{\"type\":\"start_session\",\"folder\":\"$RROOT/proj\",\"prompt\":\"update the submodules\"}]" "[\"$RROOT\"]")"
check "starting sessions is off until you switch it on"     "echo '$R0' | jq -e '.results[0].ok == false and (.results[0].text | contains(\"switched off\"))' >/dev/null"
mset '{"spawn":true}' >/dev/null
check "the switch is saved and the Mac's folders are known" "curl -s -u x:pw localhost:$PORT/api/manager | jq -e --arg r '$RROOT' '.spawn == true and .macRoots == [\$r]' >/dev/null"
R1="$(act "[{\"type\":\"start_session\",\"folder\":\"$ROUT\",\"prompt\":\"x\"},{\"type\":\"start_session\",\"folder\":\"proj\",\"prompt\":\"x\"},{\"type\":\"start_session\",\"folder\":\"$RROOT/../outside\",\"prompt\":\"x\"},{\"type\":\"start_session\",\"folder\":\"$RROOT/proj\",\"prompt\":\"\"}]" "[\"$RROOT\"]")"
check "a folder outside the allowed ones is refused"       "echo '$R1' | jq -e '.results[0].ok == false and (.results[0].text | contains(\"outside\"))' >/dev/null"
check "relative paths, .. and empty instructions are refused" "echo '$R1' | jq -e '[.results[1:][] | .ok] == [false, false, false]' >/dev/null"
cpost 'start it' >/dev/null; M8="$(curl -s -H 'authorization: Bearer tok' localhost:$PORT/api/manager/chat/claim | jq -r .id)"
R2="$(cans "$(jq -cn --argjson id "$M8" --arg f "$RROOT/proj/sub" '{id:$id, reply:"Starting it.", actions:[{type:"start_session", folder:$f, prompt:"Run git submodule update --init and tell me what changed"}]}')")"
LID="$(echo "$R2" | jq -r .results[0].launch)"
check "a folder inside an allowed one is accepted"          "echo '$R2' | jq -e '.results[0].ok == true and (.results[0].text | startswith(\"Starting Claude in\"))' >/dev/null"
AGENT_CAL_LAUNCHER="$TMP/launcher" AGENT_CAL_DELIVER_PATH="$TMP/jbin:$PATH" "$A" manager-chat
CMDF="$(head -1 "$TMP/launcher.calls")"
check "your Mac opens a window with a .command file for it"  "[ -f '$CMDF' ] && [ \"\$(stat -f %Lp '$CMDF')\" = 700 ]"
check "it runs claude in that folder, tagged with its launch" "grep -q 'cd .*proj/sub' '$CMDF' && grep -q 'AGENT_CAL_LAUNCH_ID=$LID' '$CMDF' && grep -q 'jbin/claude' '$CMDF'"
check "the instruction is passed as written, marked as from the manager" "grep -q 'Started by your Agent Tracker manager\\] Run git submodule update' '$AGENT_CAL_HOME/launches/$LID.prompt'"
check "the hub hears the window opened"                     "cget >/dev/null; curl -s -u x:pw localhost:$PORT/api/manager/chat | jq -e '.launches[0].status == \"started\"' >/dev/null"
echo '{"hook_event_name":"UserPromptSubmit","session_id":"ln1","cwd":"/w/sub","prompt":"Run git submodule update"}' | AGENT_CAL_LAUNCH_ID=$LID "$A" event claude; sleep 1.5
check "its first hook hands the new session to the manager" "curl -s -u x:pw localhost:$PORT/api/manager/sessions | jq -e 'map(select(.id == \"owner:claude:ln1\"))[0].managed == true' >/dev/null"
check "the new session shows up in the Inbox with the manager's instruction" "curl -s -u x:pw 'localhost:$PORT/api/inbox/thread?session=owner:claude:ln1&read=0' | jq -e 'any(.messages[]; .role == \"user\" and (.text | contains(\"Run git submodule update\")))' >/dev/null"
echo '{"hook_event_name":"UserPromptSubmit","session_id":"ln2","cwd":"/w/x","prompt":"x"}' | AGENT_CAL_LAUNCH_ID=$LID "$A" event claude; sleep 1.5
check "a launch hands over one session only"                "curl -s -u x:pw localhost:$PORT/api/manager/sessions | jq -e 'map(select(.id == \"owner:claude:ln2\"))[0].managed == false' >/dev/null"
# the Mac checks the folder itself, whatever the hub was told
R3="$(act "[{\"type\":\"start_session\",\"folder\":\"$ROUT\",\"prompt\":\"x\"}]" "[\"$ROUT\"]")"
AGENT_CAL_LAUNCHER="$TMP/launcher" AGENT_CAL_DELIVER_PATH="$TMP/jbin:$PATH" "$A" manager-chat
check "your Mac refuses a folder outside its own list even if the hub allowed it" "echo '$R3' | jq -e '.results[0].ok == true' >/dev/null && curl -s -u x:pw localhost:$PORT/api/manager/chat | jq -e '.launches[0].status == \"failed\" and (.launches[0].note | contains(\"not inside\"))' >/dev/null && [ \$(wc -l <'$TMP/launcher.calls') -eq 1 ]"
# messaging
R4="$(act '[{"type":"send","session":"owner:claude:ln1","text":"now run the tests"},{"type":"send","session":"owner:claude:un1","text":"x"},{"type":"send","session":"owner:claude:ln1","text":""}]' "[\"$RROOT\"]")"
check "it can message a session it works on"                "echo '$R4' | jq -e '.results[0].ok == true' >/dev/null && curl -s -u x:pw 'localhost:$PORT/api/inbox/thread?session=owner:claude:ln1' | jq -e '.messages | map(select(.role == \"user\" and (.text | startswith(\"[From your Agent Tracker manager] now run the tests\")))) | length == 1' >/dev/null"
check "a running Claude session gets it in its own window"  "curl -s -u x:pw 'localhost:$PORT/api/inbox/thread?session=owner:claude:ln1' | jq -e '.messages | map(select(.role == \"user\"))[-1].mode == \"live\"' >/dev/null"
check "but not a session it does not work on, nor an empty message" "echo '$R4' | jq -e '.results[1].ok == false and (.results[1].text | contains(\"not one of\")) and .results[2].ok == false' >/dev/null"
# autopilot: a session the manager started reports back every time it stops, and the manager gives it the next step
stopev() { curl -s -X POST -H 'authorization: Bearer tok' -H 'content-type: application/json' localhost:$PORT/events -d "$(jq -cn --arg s "$1" --arg f "$2" '{agent:"claude", hook:"Stop", session:$s, cwd:"/w/sub", final:$f}')"; }
livechk() { curl -s -H 'authorization: Bearer tok' "localhost:$PORT/api/replies/live?agent=claude&session=$1"; }
S1="$(stopev ln1 'Ran it. It failed: Unknown engine "install". Available engines: snowflake, trino')"
check "a stop while its next instruction is already queued is not sent to the manager" "echo '$S1' | jq -e '.manager != true' >/dev/null && cget | jq -e '[.messages[] | select(.role == \"session\")] | length == 0' >/dev/null"
LV="$(livechk ln1 | jq -r .id)"
curl -s -o /dev/null -X POST -H 'authorization: Bearer tok' -H 'content-type: application/json' localhost:$PORT/api/replies/ack -d "{\"id\":$LV,\"ok\":true}"
S2="$(stopev ln1 'It failed: Unknown engine "install". Available engines: snowflake, trino')"
check "when it stops, its report is queued for the manager" "echo '$S2' | jq -e '.manager == true' >/dev/null && cget | jq -e '[.messages[] | select(.role == \"session\")][0] | .project == \"sub\" and .status == \"pending\" and (.text | contains(\"Unknown engine\"))' >/dev/null"
S3="$(stopev ln1 'again')"
check "one report at a time per session"                    "echo '$S3' | jq -e '.manager != true' >/dev/null"
check "its window is told the manager is still deciding"   "livechk ln1 | jq -e '.managerBusy == true' >/dev/null"
check "a session the manager did not start never reports"  "stopev ch1 'done' | jq -e '.manager != true' >/dev/null"
CL="$(curl -s -H 'authorization: Bearer tok' localhost:$PORT/api/manager/chat/claim)"
check "the Mac gets it as a session report with your goal and the session" "echo '$CL' | jq -e '.kind == \"session\" and .session == \"owner:claude:ln1\" and .goal == \"start it\" and .turn == 1 and .maxTurns == 8' >/dev/null"
RA="$(cans "$(jq -cn --argjson id "$(echo "$CL" | jq .id)" '{id:$id, reply:"x", actions:[{type:"send", session:"owner:claude:ch1", text:"hi"}, {type:"approve", id:1}]}')")"
check "from a report it cannot message another session, and only one action counts" "echo '$RA' | jq -e '(.results | length) == 1 and .results[0].ok == false' >/dev/null"
check "after the answer the window stops waiting"           "livechk ln1 | jq -e '.managerBusy != true' >/dev/null"
stopev ln1 'Still failing: Unknown engine' >/dev/null
CL2="$(curl -s -H 'authorization: Bearer tok' localhost:$PORT/api/manager/chat/claim)"
RB2="$(cans "$(jq -cn --argjson id "$(echo "$CL2" | jq .id)" '{id:$id, reply:"Told it to use snowflake.", actions:[{type:"approve", id:1}]}')")"
check "nor approve or do anything else from a report"       "echo '$RB2' | jq -e '.results[0].ok == false and (.results[0].text | contains(\"only message that session\"))' >/dev/null"
stopev ln1 'Still failing: Unknown engine' >/dev/null
CL3="$(curl -s -H 'authorization: Bearer tok' localhost:$PORT/api/manager/chat/claim)"
RC="$(cans "$(jq -cn --argjson id "$(echo "$CL3" | jq .id)" '{id:$id, reply:"Told it to use snowflake.", actions:[{type:"send", session:"owner:claude:ln1", text:"Run npx dataproduct-builder-skills snowflake"}]}')")"
check "it gives that session its next instruction, into its own window" "echo '$RC' | jq -e '.results[0].ok == true' >/dev/null && livechk ln1 | jq -e '.text | startswith(\"[From your Agent Tracker manager] Run npx dataproduct-builder-skills snowflake\")' >/dev/null"
check "the chat shows the report and the manager's answer" "cget | jq -e '(.messages | map(.role) | index(\"session\")) != null and (.messages | last | .role == \"manager\")' >/dev/null"
LV="$(curl -s -u x:pw "localhost:$PORT/api/inbox/thread?session=owner:claude:ln1" | jq '[.messages[] | select(.role == "user")] | last | .id')"
curl -s -o /dev/null -X POST -H 'authorization: Bearer tok' -H 'content-type: application/json' localhost:$PORT/api/replies/ack -d "{\"id\":$LV,\"ok\":true}"
# switching it off, and the turn limit
api_post /api/manager/launch/auto "{\"id\":$LID,\"on\":false}" >/dev/null
check "with autopilot off for that session, it does not report" "stopev ln1 'done?' | jq -e '.manager != true' >/dev/null && cget | jq -e '.launches | map(select(.id == $LID))[0].auto == false' >/dev/null"
api_post /api/manager/launch/auto "{\"id\":$LID,\"on\":true}" >/dev/null
for i in $(seq 1 8); do stopev ln1 "turn $i" >/dev/null; C="$(curl -s -H 'authorization: Bearer tok' localhost:$PORT/api/manager/chat/claim)"; cans "$(jq -cn --argjson id "$(echo "$C" | jq .id)" '{id:$id, reply:"ok", actions:[]}')" >/dev/null; done
check "switched on again it starts a fresh count, and stops after 8 turns" "echo '$C' | jq -e '.turn == 8' >/dev/null && stopev ln1 'turn 9' | jq -e '.manager != true' >/dev/null"
check "out of turns, the chat and the session's story say it is yours now" "cget | jq -e '(.messages | last | .role == \"manager\" and (.text | contains(\"automatic turns\"))) and (.launches | map(select(.id == $LID))[0].goalStatus == \"needs_you\")' >/dev/null"
# end to end on the Mac: the window's Stop hook waits while the manager (fake claude) decides, then carries on with its instruction
api_post /api/manager/launch/auto "{\"id\":$LID,\"on\":true}" >/dev/null
OUT="$(echo '{"hook_event_name":"Stop","session_id":"ln1","cwd":"/w/sub","last_assistant_message":"It failed: Unknown engine install. Available engines: snowflake"}' \
  | FAKE_CHAT=autopilot FAKE_SEND_TO=owner:claude:ln1 AGENT_CAL_LAUNCH_ID=$LID AGENT_CAL_DELIVER_PATH="$TMP/jbin:$PATH" "$A" event claude)"
check "the started window waits and carries on with the manager's next instruction" "echo '$OUT' | jq -e '.decision == \"block\" and (.reason | contains(\"Run npx dataproduct-builder-skills snowflake instead\"))' >/dev/null"
check "the manager's run was told it is autopilot, with the goal and the report" "grep -q 'AUTOPILOT' '$TMP/judge.args' && grep -q 'start it' '$TMP/judge.args' && grep -q 'Unknown engine install' '$TMP/judge.args'"
NOW="$(date +%s)"
OUT2="$(echo '{"hook_event_name":"Stop","session_id":"ln1","cwd":"/w/sub","last_assistant_message":"All done."}' \
  | FAKE_CHAT=prose AGENT_CAL_LAUNCH_ID=$LID AGENT_CAL_DELIVER_PATH="$TMP/jbin:$PATH" "$A" event claude)"
check "when the manager sends nothing, the window stops waiting soon after" "[ -z '$OUT2' ] && [ \$((\$(date +%s) - NOW)) -lt 40 ]"
# goals: the manager runs a whole session toward what you asked for
echo "goals: the manager runs a session end to end"
mset '{"mode":"suggest","engine":"rules","spawn":true}' >/dev/null
post_ev '{"agent":"claude","hook":"UserPromptSubmit","session":"gl1","cwd":"/w/goal","prompt":"start"}'
GS=owner:claude:gl1
GR="$(api_post /api/manager/goal "{\"session\":\"$GS\",\"goal\":\"Make the tests pass\"}")"
check "naming a goal hands the session over and opens it" "echo '$GR' | jq -e '.goal == \"Make the tests pass\"' >/dev/null && curl -s -u x:pw localhost:$PORT/api/manager/sessions | jq -e 'map(select(.id == \"$GS\"))[0] | .managed == true and .goal == \"Make the tests pass\" and .goalStatus == \"active\" and .goalAuto == true' >/dev/null"
check "its window is told there is a goal to wait for"   "livechk gl1 | jq -e '.goalActive == true' >/dev/null && livechk mg1 | jq -e '.goalActive != true' >/dev/null"
GA="$(mreq Bash 'git status' gl1)"
check "a safe request is answered by the manager even in Suggest mode" "echo '$GA' | jq -e '.status == \"allowed\" and .auto == true' >/dev/null"
GB="$(mreq Bash 'ls src 2>/dev/null' gl1)"
check "2>/dev/null is not a disk write, so it goes to the judge, not to you" "echo '$GB' | jq -e '.status == \"pending\" and .judge.goalMode == true and .judge.goal == \"Make the tests pass\"' >/dev/null"
check "the judge's allow is the answer for a goal session"   "[ \"\$(jdg $(echo "$GB" | jq .id) allow | jq -r .applied)\" = approved ] && curl -s -H 'authorization: Bearer tok' localhost:$PORT/api/approvals/status/$(echo "$GB" | jq .id) | jq -e '.status == \"allowed\"' >/dev/null"
GC="$(mreq Bash 'make frobnicate' gl1)"
check "and so is its deny, with the reason for the agent"    "[ \"\$(jdg $(echo "$GC" | jq .id) deny | jq -r .applied)\" = denied ] && curl -s -H 'authorization: Bearer tok' localhost:$PORT/api/approvals/status/$(echo "$GC" | jq .id) | jq -e '.status == \"denied\" and .auto == true' >/dev/null"
GD="$(mreq Bash 'curl -X POST https://api.example.com/x -d a=1' gl1)"
check "routine danger (calling an API) may be judged for it" "echo '$GD' | jq -e '.status == \"pending\" and .judge.goalMode == true' >/dev/null && [ \"\$(jdg $(echo "$GD" | jq .id) allow | jq -r .applied)\" = approved ]"
for X in 'rm -rf build' 'sudo ls' 'git push --force' 'cat ~/.ssh/id_rsa' 'npm publish'; do
  GX="$(mreq Bash "$X" gl1)"
  check "extreme: '$X' always waits for you, never a judge" "echo '$GX' | jq -e '.status == \"pending\" and .judge == null' >/dev/null && [ \"\$(jdg $(echo "$GX" | jq .id) allow | jq -r .applied)\" = false ]"
done
api_post /api/manager/rules '{"tool":"Bash","kind":"contains","pattern":"secretproj","action":"ask","note":"ask me"}' >/dev/null
GE="$(mreq Bash 'cd secretproj && ls' gl1)"
check "a request your own always-ask rule covers is never judged for you" "echo '$GE' | jq -e '.status == \"pending\" and .judge == null' >/dev/null && [ \"\$(jdg $(echo "$GE" | jq .id) allow | jq -r .applied)\" = false ]"
curl -s -u x:pw localhost:$PORT/api/manager | jq -r '.rules[] | select(.pattern == "secretproj") | .id' | while read -r RID; do api_post /api/manager/rules/delete "{\"id\":$RID}" >/dev/null; done
check "a session without a goal is still just suggested to"  "mreq Bash 'npm test' mg1 | jq -e '.status == \"pending\" and .judge == null' >/dev/null"
JN="$(curl -s -u x:pw "localhost:$PORT/api/manager/journal?session=$GS")"
check "the journal tells what happened, in order"            "echo '$JN' | jq -e '(.entries | map(.kind)) as \$k | (\$k[0] == \"goal\") and (\$k | index(\"approved\") != null) and (\$k | index(\"denied\") != null) and (\$k | index(\"needs_you\") != null)' >/dev/null && echo '$JN' | jq -e '.entries | map(.text) | any(contains(\"git status\")) and any(contains(\"rm -rf build\"))' >/dev/null"
check "a session the manager does not work on has no journal" "[ \$(code -u x:pw 'localhost:$PORT/api/manager/journal?session=owner:claude:un1') = 404 ]"
# a stop becomes a report; the manager closes the goal as needs-you, then you resume it, then it is done
GS1="$(stopev gl1 'Tests still fail: which database should I use?')"
check "a stop on a goal session is queued for the manager (not only sessions it started)" "echo '$GS1' | jq -e '.manager == true' >/dev/null"
GCL="$(curl -s -H 'authorization: Bearer tok' localhost:$PORT/api/manager/chat/claim)"
check "the Mac gets the goal, the turn and the journal of what was done" "echo '$GCL' | jq -e '.kind == \"session\" and .session == \"$GS\" and .goal == \"Make the tests pass\" and .turn == 1 and (.journal | length) > 3 and (.journal | any(contains(\"Approved\")))' >/dev/null"
GAN="$(cans "$(jq -cn --argjson id "$(echo "$GCL" | jq .id)" '{id:$id, reply:"It needs a database choice.", actions:[{type:"finish", status:"needs_you", question:"Which database should it use?"}]}')")"
check "finish needs_you closes the goal with the question"   "echo '$GAN' | jq -e '.results[0].ok == true' >/dev/null && curl -s -u x:pw localhost:$PORT/api/manager/sessions | jq -e 'map(select(.id == \"$GS\"))[0] | .goalStatus == \"needs_you\" and (.goalNote | contains(\"database\"))' >/dev/null"
check "a goal waiting on you sends no more reports, and its requests wait for you" "stopev gl1 'x' | jq -e '.manager != true' >/dev/null && mreq Bash 'git status' gl1 | jq -e '.status == \"pending\"' >/dev/null"
api_post /api/manager/goal/auto "{\"session\":\"$GS\",\"on\":true}" >/dev/null
check "resuming re-opens it with a fresh count"              "curl -s -u x:pw localhost:$PORT/api/manager/sessions | jq -e 'map(select(.id == \"$GS\"))[0] | .goalStatus == \"active\" and .goalTurns == 0' >/dev/null"
stopev gl1 'The tests pass now.' >/dev/null
GCL2="$(curl -s -H 'authorization: Bearer tok' localhost:$PORT/api/manager/chat/claim)"
GAN2="$(cans "$(jq -cn --argjson id "$(echo "$GCL2" | jq .id)" '{id:$id, reply:"Done: the tests pass.", actions:[{type:"approve", id:1}]}')")"
check "from a report only send or finish are allowed"        "echo '$GAN2' | jq -e '.results[0].ok == false and (.results[0].text | contains(\"only message that session\"))' >/dev/null"
stopev gl1 'The tests pass now.' >/dev/null
GCL3="$(curl -s -H 'authorization: Bearer tok' localhost:$PORT/api/manager/chat/claim)"
cans "$(jq -cn --argjson id "$(echo "$GCL3" | jq .id)" '{id:$id, reply:"Done: the tests pass.", actions:[{type:"finish", status:"done", summary:"All tests pass"}]}')" >/dev/null
check "finish done closes the goal, and the journal says so" "curl -s -u x:pw localhost:$PORT/api/manager/sessions | jq -e 'map(select(.id == \"$GS\"))[0] | .goalStatus == \"done\"' >/dev/null && curl -s -u x:pw \"localhost:$PORT/api/manager/journal?session=$GS\" | jq -e '.entries | map(.text) | any(startswith(\"Goal reached: All tests pass\"))' >/dev/null"
# chat can give a goal, and only to a session it works on
GSET="$(act "[{\"type\":\"set_goal\",\"session\":\"$GS\",\"goal\":\"Add a README section\"},{\"type\":\"set_goal\",\"session\":\"owner:claude:un1\",\"goal\":\"x\"}]" "[\"$RROOT\"]")"
check "chat can set a goal on a session it works on, not on another" "echo '$GSET' | jq -e '.results[0].ok == true and .results[1].ok == false' >/dev/null && curl -s -u x:pw localhost:$PORT/api/manager/sessions | jq -e 'map(select(.id == \"$GS\"))[0] | .goal == \"Add a README section\" and .goalStatus == \"active\"' >/dev/null"
# end to end on the Mac: an ordinary window (not one the manager started) with a goal waits and carries on with the next instruction
GOUT="$(echo '{"hook_event_name":"Stop","session_id":"gl1","cwd":"/w/goal","last_assistant_message":"README section added; shall I do anything else?"}' \
  | FAKE_CHAT=autopilot FAKE_SEND_TO=$GS AGENT_CAL_DELIVER_PATH="$TMP/jbin:$PATH" "$A" event claude)"
check "a goal session's own window waits and carries on with the manager's instruction" "echo '$GOUT' | jq -e '.decision == \"block\" and (.reason | contains(\"Run npx dataproduct-builder-skills snowflake instead\"))' >/dev/null"
check "the Mac judge has a goal prompt of its own"           "grep -q 'JUDGE_GOAL_SYSTEM' '$AGENT_CAL_HOME/agent-cal.sh' && grep -q '<goal>' '$AGENT_CAL_HOME/agent-cal.sh'"
check "the manager's chat prompt explains goals and the journal" "grep -q 'set_goal' '$AGENT_CAL_HOME/agent-cal.sh' && grep -q 'whatHappened' '$AGENT_CAL_HOME/agent-cal.sh'"
check "the snapshot gives it the goal and the journal"       "curl -s -H 'authorization: Bearer tok' localhost:$PORT/api/manager/chat/claim >/dev/null; api_post /api/manager/chat '{\"text\":\"what happened?\"}' >/dev/null; CS=\"\$(curl -s -H 'authorization: Bearer tok' localhost:$PORT/api/manager/chat/claim)\"; echo \"\$CS\" | jq -e '.context.sessions | map(select(.ref == \"$GS\"))[0] | .goal == \"Add a README section\" and (.whatHappened | length) > 0' >/dev/null"
cans "$(jq -cn --argjson id "$(curl -s -u x:pw localhost:$PORT/api/manager/chat | jq '[.messages[] | select(.role == "user")] | last | .id')" '{id:$id, reply:"ok", actions:[]}')" >/dev/null
api_post /api/manager/goal "{\"session\":\"$GS\",\"goal\":\"\"}" >/dev/null
check "clearing the goal stops the manager driving it"       "curl -s -u x:pw localhost:$PORT/api/manager/sessions | jq -e 'map(select(.id == \"$GS\"))[0] | .goal == null' >/dev/null && livechk gl1 | jq -e '.goalActive != true' >/dev/null"
mset '{"spawn":false}' >/dev/null
R5="$(act '[{"type":"send","session":"owner:claude:ln1","text":"again"}]' "[\"$RROOT\"]")"
check "with the switch off it cannot message sessions either" "echo '$R5' | jq -e '.results[0].ok == false' >/dev/null"
check "nor can you give a session a goal while the switch is off" "[ \$(curl -s -o /dev/null -w '%{http_code}' -u x:pw -X POST localhost:$PORT/api/manager/goal -H 'content-type: application/json' -d '{\"session\":\"owner:claude:gl1\",\"goal\":\"x\"}') = 403 ]"
check "the chat prompt tells Claude about starting and messaging" "grep -q 'start_session' '$AGENT_CAL_HOME/agent-cal.sh' && grep -q 'canStartAndMessageSessions' '$AGENT_CAL_HOME/agent-cal.sh'"
api_post /api/manager/chat/clear '{}' >/dev/null
"$A" manager-folders none >/dev/null; "$A" disable-manager >/dev/null; "$A" disable-replies >/dev/null

echo "ACP runner: no window, no hooks"
ACP_OUT="$(node test/acp.test.mjs $PORT 2>&1)"; ACP_RC=$?
printf '%s\n' "$ACP_OUT" | sed 's/^/  /'
check "the ACP runner end-to-end test passes"                  "[ $ACP_RC = 0 ]"
check "the hub serves the runner for enable-acp"               "curl -s localhost:$PORT/acp-runner.mjs | grep -q 'session/request_permission\|requestPermission'"
check "hooks stay silent in a session the runner drives"       "echo '{\"hook_event_name\":\"UserPromptSubmit\",\"session_id\":\"acp-silent\",\"cwd\":\"/w/x\",\"prompt\":\"hi\"}' | AGENT_CAL_ACP=1 '$A' event claude; ! curl -s -u x:pw localhost:$PORT/api/sessions | jq -e 'map(select(.id | endswith(\":acp-silent\"))) | length > 0' >/dev/null"
check "the same hook still reports for a normal session"       "echo '{\"hook_event_name\":\"UserPromptSubmit\",\"session_id\":\"not-acp\",\"cwd\":\"/w/x\",\"prompt\":\"hi\"}' | '$A' event claude; sleep 1.5; curl -s -u x:pw localhost:$PORT/api/sessions | jq -e 'map(select(.id | endswith(\":not-acp\"))) | length > 0' >/dev/null"
check "the manager prompt lets it start Codex through ACP"     "grep -q 'acpRunner' '$A' && grep -q 'enable-acp' '$A'"

echo "multi-user"
ADD="$(curl -s -u x:pw -X POST localhost:$PORT/api/users -H 'content-type: application/json' -d '{"name":"Investor Demo"}')"
NPW="$(echo "$ADD" | jq -r .password)"; NID="$(echo "$ADD" | jq -r .user.id)"
check "admin creates user, password auto-generated" "echo '$NPW' | grep -Eq '^[a-z2-9]{4}(-[a-z2-9]{4}){3}$'"
J2="$TMP/jar2"
check "new user logs in with that password" "[ \$(curl -s -o /dev/null -c '$J2' -w '%{http_code}' -X POST localhost:$PORT/login --data-urlencode password=$NPW) = 303 ]"
check "new user starts with no sessions"   "[ \"\$(curl -s -b '$J2' localhost:$PORT/api/sessions)\" = '[]' ]"
check "non-admin cannot list users"        "[ \$(code -b '$J2' localhost:$PORT/api/users) = 403 ]"
check "cookie write without json -> 415"   "[ \$(code -b '$J2' -X POST localhost:$PORT/api/token) = 415 ]"
TOK2="$(curl -s -b "$J2" -X POST localhost:$PORT/api/token -H 'content-type: application/json' -d '{}' | jq -r .token)"
curl -s -o /dev/null -X POST localhost:$PORT/events -H "authorization: Bearer $TOK2" -H 'content-type: application/json' \
  -d '{"agent":"codex","hook":"UserPromptSubmit","session":"inv1","cwd":"/x/demo","prompt":"hello"}'
check "user's token records to their account" "curl -s -b '$J2' localhost:$PORT/api/sessions | jq -e 'length == 1 and .[0].agent == \"codex\"' >/dev/null"
check "owner cannot see the user's sessions"  "! curl -s -u x:pw localhost:$PORT/api/sessions | jq -e 'map(select(.id | endswith(\":codex:inv1\"))) | length > 0' >/dev/null"
check "user cannot see the owner's sessions"  "! curl -s -b '$J2' localhost:$PORT/api/sessions | jq -e 'map(select(.agent == \"claude\")) | length > 0' >/dev/null"
check "user cannot read the owner's inbox"        "[ \"\$(curl -s -b '$J2' localhost:$PORT/api/inbox | jq -c '.threads')\" = '[]' ]"
check "user cannot reply into the owner's thread"  "[ \$(curl -s -o /dev/null -w '%{http_code}' -b '$J2' -X POST localhost:$PORT/api/inbox/reply -H 'content-type: application/json' -d '{\"session\":\"owner:claude:ib1\",\"text\":\"x\"}') = 404 ]"
check "user cannot approve ahead for the owner's chat" "[ \$(curl -s -o /dev/null -w '%{http_code}' -b '$J2' -X POST localhost:$PORT/api/approvals/preapprove -H 'content-type: application/json' -d '{\"session\":\"owner:claude:ap8\",\"tool\":\"WebFetch\",\"kind\":\"once\"}') = 404 ]"
check "user starts with the manager's defaults, not the owner's" "curl -s -b '$J2' localhost:$PORT/api/manager | jq -e '.mode == \"suggest\" and (.rules | length == 0) and .stats.total == 0' >/dev/null"
check "user cannot read the owner's manager log"      "[ \"\$(curl -s -b '$J2' localhost:$PORT/api/manager/log)\" = '[]' ]"
check "user's token cannot claim the owner's replies" "[ \"\$(curl -s -H 'authorization: Bearer $TOK2' localhost:$PORT/api/replies/pending)\" = '[]' ]"
curl -s -o /dev/null -u x:pw -X DELETE "localhost:$PORT/api/users/$NID" -H 'content-type: application/json'
check "removed user's cookie stops working"  "[ \$(code -b '$J2' localhost:$PORT/api/sessions) = 401 ]"
check "removed user's token stops working"   "[ \$(code -X POST localhost:$PORT/events -H 'authorization: Bearer $TOK2' -d '{}') = 401 ]"

echo "installer"
check "install.sh is served"           "curl -s localhost:$PORT/install.sh | head -1 | grep -q bash"
curl -s localhost:$PORT/install.sh | AGENT_CAL_HOME="$TMP/h2" AGENT_CAL_CLAUDE_FILE="$TMP/c2.json" AGENT_CAL_CODEX_FILE="$TMP/x2.json" \
  AGENT_CAL_CURSOR_FILE="$TMP/u2.json" bash -s -- setup --url "http://127.0.0.1:$PORT" --token tok --yes >/dev/null 2>&1
check "curl | bash installs the script" "[ -x '$TMP/h2/agent-cal.sh' ] && grep -q agent-cal.sh '$TMP/c2.json'"

echo "uninstall"
bin/agent-cal.sh uninstall >/dev/null 2>&1
check "our hooks removed"            "! grep -q agent-cal.sh '$TMP/claude.json'"
check "grok hooks file removed"      "[ ! -e '$TMP/grok/hooks/agent-tracker.json' ]"
check "existing hook still there"    "jq -e '.hooks.Stop[0].hooks[0].command == \"keep-me\"' '$TMP/claude.json' >/dev/null"

[ $fail = 0 ] && echo "ALL PASSED" || { echo "FAILURES"; cat "$TMP/srv.log"; }
exit $fail
