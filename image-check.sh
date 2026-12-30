#!/bin/sh
#
# Read by update.sh and setup.sh, whose info and die it uses. After a build of the manager's image,
# `whole_image <compose file>` returns only when that image's files are whole; else it ends the script.
# `whole_image <compose file> first` is for a server that has no manager yet, and `whole_image <compose file> again
# <command>` for a run that read the data folder from the manager's container: the command gives that folder again.
# update.ps1 reads the texts below: one NAME='...' or NAME="..." each, with nothing for a shell to replace.
# The self-update has the same check and sentences in src/manager/imageCheck.ts; a test compares the two.
#
# No double quote in the check: Windows PowerShell 5.1 would strip it on its way to docker.
IMAGE_CHECK='bad() { echo damaged; exit 1; }
[ -s dist/index.js ] || bad
empty=$(find dist -type f -name \*.js -size 0c) || exit 2
case $empty in ?*) bad ;; esac
empty=$(find node_modules -type f -name package.json -size 0c) || exit 2
case $empty in ?*) bad ;; esac
node --check dist/index.js 2>/dev/null
case $? in 0) echo whole ;; 1) bad ;; *) exit 2 ;; esac'
IMAGE_DAMAGED="The image just built holds empty or damaged files, which a hard stop of the machine during an earlier build can leave in Docker's build cache, so it is built once more without the cache..."
IMAGE_STILL_DAMAGED="The image built once more without the cache holds empty or damaged files too."
IMAGE_REBUILD_FAILED="The image just built holds empty or damaged files, and the build without the cache failed."
IMAGE_PULLED="The image this stack runs from holds empty or damaged files. It was pulled and not built here, so building again cannot repair it. Remove that image and pull it again with these two commands, then run this script again:"
IMAGE_IN_USE="If Docker answers that a container is using the image, remove that container first (docker rm -f and the id Docker names), then give the two commands again. When it is the manager's own container, the manager is offline from then until this script has run again."
IMAGE_DATA_DIR="This run read the stack's data folder from the manager's container. If you remove that container, run this script again with that folder:"
IMAGE_UNCHECKED="The check of the manager's image could not run to its end, so it can't be confirmed that the image's files are whole."
IMAGE_KEPT="Nothing was recreated or started, so this run changed nothing about a manager that was running. Check that Docker answers and that this machine's disk has free space and no errors, then try again."
IMAGE_NOT_STARTED="The manager was not started. Check that Docker answers and that this machine's disk has free space and no errors, then try again."

# Prints built when the manager's service has a build section, pulled when it has none, or nothing when compose does
# not say. The config holds secrets, so it is never printed.
image_origin() {
  config=$(docker compose -f "$1" config) || return 0
  printf '%s\n' "$config" | awk '
    /^ *$/ { next }
    { match($0, /^ */); n = RLENGTH }
    n == 0 { inside = ($1 == "services:"); service = mine = 0; next }
    inside && !service { service = n }
    inside && n == service { mine = ($1 == "discordbotmanagerapp:"); key = 0; next }
    mine && !key { key = n; said = 1 }
    mine && n == key && $1 == "build:" { built = 1 }
    END { if (said) print (built ? "built" : "pulled") }'
}

# Prints whole or damaged, or nothing when the check gave no verdict.
image_verdict() {
  verdict=$(docker run --rm --network none --entrypoint sh "$1" -c "$IMAGE_CHECK") || [ "$verdict" = damaged ] || return 0
  printf '%s\n' "$verdict"
}

whole_image() {
  left=$IMAGE_KEPT
  [ "${2:-}" != first ] || left=$IMAGE_NOT_STARTED
  verdict=
  image=$(docker compose -f "$1" config --images discordbotmanagerapp) || image=
  origin=$(image_origin "$1")
  [ -z "$image" ] || [ -z "$origin" ] || verdict=$(image_verdict "$image")
  if [ "$verdict" = damaged ]; then
    [ "$origin" = built ] || die "$IMAGE_PULLED
  docker image rm $image
  docker pull $image
$IMAGE_IN_USE
${3:+$IMAGE_DATA_DIR
  $3
}$left"
    info "$IMAGE_DAMAGED"
    docker compose -f "$1" build --no-cache || die "$IMAGE_REBUILD_FAILED $left"
    verdict=$(image_verdict "$image")
    [ "$verdict" != damaged ] || die "$IMAGE_STILL_DAMAGED $left"
  fi
  [ "$verdict" = whole ] || die "$IMAGE_UNCHECKED $left"
}
