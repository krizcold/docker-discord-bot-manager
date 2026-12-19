#!/bin/sh
#
# Run once by update.sh and the self-update helper after `docker compose up` failed on an endpoint that
# Docker kept from a removed container. Usage: sh stack-recover.sh <project or ""> <compose file> <up args...>
#
project=$1
file=$2
shift 2

compose() {
  if [ -n "$project" ]; then docker compose -p "$project" -f "$file" "$@"; else docker compose -f "$file" "$@"; fi
}
info() { printf '==> %s\n' "$*"; }
ok() { printf '[ok] %s\n' "$*"; }
fail() { printf '[x] %s\n' "$*"; exit 1; }

ids=$(compose ps -a -q) || fail "The stack's containers could not be listed, so no stale network endpoint was looked for."
found=0
for id in $ids; do
  line=$(docker inspect -f '{{.State.Status}} {{.Name}} {{.State.Error}}' "$id") || continue
  status=${line%% *}
  rest=${line#* }
  cname=${rest%% *}
  cname=${cname#/}
  err=${rest#* }
  [ "$status" = created ] || continue
  name=$(printf '%s\n' "$err" | sed -n 's/.*endpoint with name \([^ ]*\) already exists in network .*/\1/p')
  [ -n "$name" ] && [ "$name" = "$cname" ] || continue
  docker rm "$id" >/dev/null || fail "Could not remove the container $cname, which Docker left in state created."
  info "Removed the container $cname, which Docker left in state created: its network endpoint already existed."
  for net in $(docker network ls --format '{{.Name}}'); do
    docker network inspect -f '{{range .Containers}}{{println .Name}}{{end}}' "$net" 2>/dev/null | grep -qxF "$name" || continue
    docker network disconnect -f "$net" "$name" || fail "Could not remove the stale endpoint $name from the network $net."
    info "Removed the stale endpoint $name from the network $net."
  done
  found=1
done
[ "$found" = 1 ] || fail "No container of the stack was left in state created by a stale network endpoint, so nothing was recovered."

info "Running docker compose up again..."
compose "$@" || fail "docker compose up failed again after the stale network endpoints were removed."
ok "The stack came up after the stale network endpoints were removed."
