#!/usr/bin/env bash
# One-command deploy to Vercel (free Hobby plan) with Supabase Postgres.
#
#   scripts/deploy.sh
#
# You need: `vercel login` done, and a Supabase project. When asked, paste the *Transaction pooler*
# connection string (Supabase dashboard -> Connect -> Transaction pooler, port 6543) with your real
# DB password filled in. It is read silently and sent straight to Vercel; it is never printed or saved.
#
# The dashboard password and the hook token are generated for you and saved to .env.deploy (mode 600).
set -eu
cd "$(dirname "$0")/.."

PROJECT="${VERCEL_PROJECT:-agent-tracker}"
SECRETS=".env.deploy"

command -v vercel >/dev/null || { echo "vercel CLI not found (npm i -g vercel)"; exit 1; }
vercel whoami >/dev/null 2>&1 || { echo "not logged in: run  vercel login"; exit 1; }
echo "Vercel account: $(vercel whoami 2>/dev/null | tail -1)"

# --- generate the two secrets once, reuse on later deploys
umask 077
touch "$SECRETS"; chmod 600 "$SECRETS"
ensure_key() {   # name value-if-missing
  grep -q "^$1=" "$SECRETS" || { printf '%s=%s\n' "$1" "$2" >>"$SECRETS"; echo "Generated $1 in $SECRETS"; }
}
ensure_key AGENT_TRACKER_TOKEN "$(openssl rand -hex 24)"                                  # used by agent-cal.sh (Bearer)
ensure_key AGENT_TRACKER_PASSWORD "$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-20)"  # admin (owner) dashboard login
ensure_key AGENT_TRACKER_SECRET "$(openssl rand -hex 32)"                                 # signs login cookies
ensure_key AGENT_TRACKER_OWNER_NAME "$(id -F 2>/dev/null | cut -d' ' -f1 || echo Admin)"   # shown in the dashboard
# shellcheck disable=SC1090
. "./$SECRETS"

# --- database URL: from .env.deploy or the environment, else a silent prompt
if [ -z "${DATABASE_URL:-}" ]; then
  echo
  echo "Paste the Supabase *Transaction pooler* connection string (input hidden):"
  read -r -s DATABASE_URL; echo
fi
case "$DATABASE_URL" in
  postgres://*|postgresql://*) ;;
  *) echo "That does not look like a postgres:// URL."; exit 1 ;;
esac
case "$DATABASE_URL" in
  *"[YOUR-PASSWORD]"*) echo "Replace [YOUR-PASSWORD] with your real database password first."; exit 1 ;;
esac

# --- link (creates the project on first run)
vercel link --yes --project "$PROJECT" >/dev/null
echo "Linked project: $PROJECT"

setenv() {   # name value
  vercel env rm "$1" production --yes >/dev/null 2>&1 || true
  printf '%s' "$2" | vercel env add "$1" production >/dev/null
  echo "  set $1"
}
echo "Setting environment variables (production)…"
setenv DATABASE_URL "$DATABASE_URL"
setenv AGENT_TRACKER_TOKEN "$AGENT_TRACKER_TOKEN"
setenv AGENT_TRACKER_PASSWORD "$AGENT_TRACKER_PASSWORD"
setenv AGENT_TRACKER_SECRET "$AGENT_TRACKER_SECRET"
setenv AGENT_TRACKER_OWNER_NAME "$AGENT_TRACKER_OWNER_NAME"

echo "Deploying…"
LOG="$(mktemp)"
# the deployment URL goes to stdout; progress and JSON hints go to stderr
OUT="$(vercel deploy --prod --yes 2>"$LOG")" || { cat "$LOG"; rm -f "$LOG"; exit 1; }
rm -f "$LOG"
URL="$(printf '%s\n' "$OUT" | grep -Eo 'https://[A-Za-z0-9.-]+\.vercel\.app' | head -1)"
# prefer the stable production alias: per-deployment URLs can sit behind Vercel's own login wall
ALIAS="$(vercel inspect "$URL" 2>&1 | grep -Eo 'https://[A-Za-z0-9.-]+\.vercel\.app' | grep -v -F "$URL" | head -1 || true)"
[ -n "$ALIAS" ] && URL="$ALIAS"
echo
echo "Deployed. Dashboard: ${URL:-<run: vercel ls>}"
echo "Admin login: the AGENT_TRACKER_PASSWORD in $SECRETS. Add people with: scripts/users.sh add \"Name\""
if [ -n "$URL" ]; then
  grep -v '^AGENT_CAL_URL=' "$SECRETS" >"$SECRETS.tmp" || true
  echo "AGENT_CAL_URL=$URL" >>"$SECRETS.tmp" && mv "$SECRETS.tmp" "$SECRETS" && chmod 600 "$SECRETS"
fi

if [ -n "$URL" ] && [ -t 0 ]; then
  echo
  read -r -p "Point this Mac's agent hooks at it now (runs agent-cal.sh setup)? [y/N] " go
  case "$go" in y|Y|yes) bin/agent-cal.sh setup --url "$URL" --token "$AGENT_TRACKER_TOKEN" ;; esac
fi
