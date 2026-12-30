#!/usr/bin/env bash
#
# Update the Bot Manager in place: pull the latest code and rebuild + recreate the
# stack. Run from the cloned repo root (the same one you ran setup.sh / compose in).
# The standalone (non-remote) stack takes HOST_DATA_DIR from the environment, .env or the manager container.
#
set -uo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

c_bold=$'\033[1m'; c_grn=$'\033[32m'; c_red=$'\033[31m'; c_off=$'\033[0m'
info() { printf '%s==>%s %s\n' "$c_bold" "$c_off" "$*"; }
ok()   { printf '%s[ok]%s %s\n' "$c_grn" "$c_off" "$*"; }
die()  { printf '%s[x]%s %s\n'  "$c_red" "$c_off" "$*" >&2; exit 1; }

# Remote stack if an Authelia host is configured, otherwise the standalone stack.
if [ -f .env ] && grep -q '^AUTHELIA_HOST=' .env; then COMPOSE="docker-compose.remote.yml"; else COMPOSE="docker-compose.standalone.yml"; fi
[ -f "$COMPOSE" ] || die "$COMPOSE not found - run this from the cloned repo root."
info "Updating via $COMPOSE"

run_again=""
# setup.sh writes HOST_DATA_DIR into .env, which compose reads. A stack started by hand has it only in the
# shell, and sudo strips it: recover it from the manager container so `sudo ./update.sh` just works.
if [ "$COMPOSE" = "docker-compose.standalone.yml" ] && [ -z "${HOST_DATA_DIR:-}" ] && ! grep -q '^HOST_DATA_DIR=.' .env 2>/dev/null; then
  HOST_DATA_DIR="$(docker inspect discordbotmanagerapp --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null | sed -n 's/^HOST_DATA_DIR=//p' | head -n1)"
  [ -n "$HOST_DATA_DIR" ] && export HOST_DATA_DIR || die "HOST_DATA_DIR is not set and there is no manager container to read it from. Re-run as:  sudo HOST_DATA_DIR=/your/data/dir ./update.sh"
  run_again="sudo HOST_DATA_DIR='$(printf '%s' "$HOST_DATA_DIR" | sed "s/'/'\\\\''/g")' ./update.sh"
fi

# Keep the locally-written admin hash; otherwise the tracked-file change blocks the pull.
git -c safe.directory='*' update-index --skip-worktree authelia/users_database.yml 2>/dev/null || true

info "Pulling latest code..."
git -c safe.directory='*' pull --ff-only || die "git pull failed - resolve it by hand, then re-run."

# A recreate cuts short any database restore, dump, rescue or operation the manager is running. The running
# container's own dbm asks it, so the probe speaks that image's transport; a manager that is not running has
# nothing to cut short.
lane_check() {
  docker ps --format '{{.Names}}' 2>/dev/null | grep -qx discordbotmanagerapp || return 0
  local answer
  answer="$(docker exec discordbotmanagerapp node -e "let b;try{b=JSON.parse(require('child_process').execSync('node /app/dist/cli/dbm.js api GET /api/manager/lanes --json',{encoding:'utf8',stdio:['ignore','pipe','ignore']}));}catch(e){process.exit(2);}if(!b||b.success!==true)process.exit(2);console.log(b.blocker||'');" 2>/dev/null)" \
    || die "The manager did not say whether a database lane is running, so the stack was not recreated. Wait and re-run, or stop the manager first (docker stop discordbotmanagerapp) and re-run."
  [ -z "$answer" ] || die "The stack was not recreated: $answer, and a recreate would cut it short. Re-run once it ends."
}

info "Preparing the manager's image (a build can take a few minutes) ..."
commit="$(git -c safe.directory='*' rev-parse HEAD)"
BUILD_COMMIT="$commit" docker compose -f "$COMPOSE" build || die "docker compose build failed."
. ./image-check.sh
BUILD_COMMIT="$commit" whole_image "$COMPOSE" again "$run_again" || die "image-check.sh is missing or damaged, so the manager's image was not checked. Nothing was recreated or started, so this run changed nothing about a manager that was running. Put the file back with:  git checkout -- image-check.sh  and re-run."

lane_check
info "Recreating..."
docker compose -f "$COMPOSE" up -d || sh ./stack-recover.sh "" "$COMPOSE" up -d || die "docker compose up failed."

# compose recreates Authelia only when its image or compose config changed, and Authelia reads its bind-mounted
# files only when it starts, so restart it when they changed after that, in this run or in an earlier one that failed.
authelia_behind() {
  local started changed="" f
  started="$(docker inspect -f '{{.State.StartedAt}}' authelia 2>/dev/null)"
  case "$started" in ????-??-??T*) ;; *) echo "Docker did not say when Authelia started"; return ;; esac
  for f in authelia/configuration.yml authelia/users_database.yml; do
    [ ! -f "$f" ] || changed="$changed$(find "$f" -newermt "$started" 2>&1)"
  done
  [ -z "$changed" ] || echo "Authelia started before its settings files last changed"
}
if docker compose -f "$COMPOSE" config --services 2>/dev/null | grep -qx authelia; then
  behind="$(authelia_behind)"
  if [ -n "$behind" ]; then
    info "$behind - restarting Authelia (this logs everyone out)..."
    docker compose -f "$COMPOSE" restart authelia || die "Restarting Authelia failed - run:  docker compose -f $COMPOSE restart authelia"
    ok "Authelia restarted."
  fi
fi

ok "Bot Manager updated."
docker compose -f "$COMPOSE" ps || true
