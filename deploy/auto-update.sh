#!/usr/bin/env bash
# Keeps the bot on the newest main: every few minutes (ticket-bot-update.timer) it checks GitHub, and when main has
# moved it pulls, installs, restarts the bot and checks /healthz. If the bot doesn't come back healthy within two
# minutes it goes back to the version it was on and restarts that, so a bad update never leaves the bot down.
#
# Settings (in /etc/default/ticket-bot-update, all optional):
#   BOT_DIR=/srv/ticket-bot   SERVICE=ticket-bot   PORT=3000   BRANCH=main
#   NODE_BIN=/usr/bin         (the folder holding node and npm, if they came from nvm: dirname "$(which node)")
set -euo pipefail
BOT_DIR=${BOT_DIR:-/srv/ticket-bot}; SERVICE=${SERVICE:-ticket-bot}; PORT=${PORT:-3000}; BRANCH=${BRANCH:-main}
[ -n "${NODE_BIN:-}" ] && export PATH="$NODE_BIN:$PATH"
OWNER=$(stat -c %U "$BOT_DIR")
as_owner() { runuser -u "$OWNER" -- env PATH="$PATH" HOME="$(getent passwd "$OWNER" | cut -d: -f6)" "$@"; }
log() { echo "[auto-update] $*"; }
cd "$BOT_DIR"

exec 9>/run/ticket-bot-update.lock; flock -n 9 || exit 0   # one run at a time

as_owner git fetch -q origin "$BRANCH"
OLD=$(as_owner git rev-parse HEAD); NEW=$(as_owner git rev-parse "origin/$BRANCH")
[ "$OLD" = "$NEW" ] && exit 0
BAD=/var/lib/ticket-bot-update.bad   # a version that didn't come up healthy: skipped until main moves on
[ "$(cat "$BAD" 2>/dev/null)" = "$NEW" ] && exit 0
if ! as_owner git merge-base --is-ancestor "$OLD" "$NEW"; then
  log "Local commits that aren't on GitHub: not updating. Put them on GitHub, or run: git reset --hard origin/$BRANCH"; exit 1
fi
if [ -n "$(as_owner git status --porcelain --untracked-files=no)" ]; then
  log "Files changed by hand on the server: not updating. See them with: git status"; exit 1
fi

install_and_restart() {
  if ! as_owner git diff --quiet "$1" "$2" -- package.json package-lock.json; then as_owner npm ci --omit=dev --no-audit --no-fund; fi
  systemctl restart "$SERVICE"
}
healthy() {
  for _ in $(seq 1 24); do
    sleep 5
    if curl -fsS "http://127.0.0.1:$PORT/healthz" 2>/dev/null | grep -q '"discord":true'; then return 0; fi
  done
  return 1
}

log "Updating $(as_owner git log -1 --format=%h "$OLD") → $(as_owner git log -1 --format='%h %s' "$NEW")"
as_owner git merge -q --ff-only "$NEW"
install_and_restart "$OLD" "$NEW"
if healthy; then log "Up on $(as_owner node -p 'require("./package.json").version')"; exit 0; fi

echo "$NEW" > "$BAD"
log "Not healthy after the update: going back to $(as_owner git log -1 --format=%h "$OLD")"
as_owner git reset -q --hard "$OLD"
install_and_restart "$NEW" "$OLD"
healthy && log "Back up on the old version" || log "Still not healthy on the old version either: check journalctl -u $SERVICE"
exit 1
