#!/usr/bin/env bash
# Manage dashboard users from the terminal (the same thing the "Manage users" panel does).
#
#   scripts/users.sh add "Priya (investor)"   create a user; prints their auto-generated password + invite
#   scripts/users.sh list                     everyone, whether their Mac is connected, last activity
#   scripts/users.sh reset <id>               new password (the old one stops working)
#   scripts/users.sh remove <id>              delete the user and all their tracked sessions
#
# Reads the hub URL and admin password from .env.deploy (written by scripts/deploy.sh).
set -eu
cd "$(dirname "$0")/.."
[ -f .env.deploy ] || { echo "no .env.deploy: run scripts/deploy.sh first"; exit 1; }
# shellcheck disable=SC1091
. ./.env.deploy
URL="${AGENT_CAL_URL:?AGENT_CAL_URL missing in .env.deploy}"

call() {   # method path [json]
  curl -sS -f -u "admin:$AGENT_TRACKER_PASSWORD" -X "$1" "$URL$2" -H 'content-type: application/json' ${3:+--data "$3"}
}

invite() {   # name password
  cat <<EOF

Hi $1, here is your Agent Tracker access:

1. Open $URL
2. Sign in with this password: $2
3. Click "Connect your Mac" and run the command it shows in Terminal.

Then start Claude Code, Cursor or Codex and watch it appear live.
EOF
}

case "${1:-}" in
  add)
    [ -n "${2:-}" ] || { echo 'usage: scripts/users.sh add "Name"'; exit 2; }
    r="$(call POST /api/users "$(jq -cn --arg n "$2" '{name:$n}')")"
    echo "Created $(echo "$r" | jq -r .user.name) (id $(echo "$r" | jq -r .user.id)). The password is shown only once:"
    invite "$(echo "$r" | jq -r .user.name)" "$(echo "$r" | jq -r .password)"
    ;;
  list)
    call GET /api/users | jq -r '["ID","NAME","MAC","SESSIONS","LAST ACTIVE"],
      (.[] | [.id, .name + (if .isAdmin then " (admin)" else "" end), (if .connected then "connected" else "not yet" end),
              (.sessions|tostring), (if .lastActivity then (.lastActivity/1000|strftime("%Y-%m-%d %H:%M")) else "never" end)]) | @tsv' |
      column -t -s $'\t'
    ;;
  reset)
    [ -n "${2:-}" ] || { echo "usage: scripts/users.sh reset <id>"; exit 2; }
    pw="$(call POST "/api/users/$2/password" '{}' | jq -r .password)"
    echo "New password for $2 (shown only once): $pw"
    ;;
  remove)
    [ -n "${2:-}" ] || { echo "usage: scripts/users.sh remove <id>"; exit 2; }
    read -r -p "Delete user $2 and all their sessions? [y/N] " ok
    case "$ok" in y|Y) call DELETE "/api/users/$2" >/dev/null && echo "removed $2" ;; *) echo "cancelled" ;; esac
    ;;
  *) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
