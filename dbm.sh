#!/usr/bin/env bash
# dbm - run the Discord Bot Manager console inside the manager container.
#
#   ./dbm.sh                           # the terminal application, when run in a terminal
#   ./dbm.sh --new                     # the same, on its new screen, which shows no bots yet
#   ./dbm.sh bots list                 # exec into the manager container
#   DBM_CONTAINER=name ./dbm.sh ...    # override the container name
#   MANAGER_SOCKET=/tmp/dbm/manager.sock DBM_LOCAL=1 ./dbm.sh bots list
#                                      # host-native (dev build in ./dist), with the
#                                      # MANAGER_SOCKET the native manager was started with
#
# dbm reaches the manager only over its local socket; nothing remote.
set -euo pipefail

if [ "${DBM_LOCAL:-}" = "1" ]; then
  exec node "$(dirname "$0")/dist/cli/dbm.js" "$@"
fi

container="${DBM_CONTAINER:-discordbotmanagerapp}"
if [ -t 0 ] && [ -t 1 ]; then
  # The program opens with no argument or with flags alone; --help prints on the normal screen.
  program=1
  for arg in "$@"; do
    case "$arg" in
      --help | --help=*) program=0 ;;
      --*) ;;
      *) program=0 ;;
    esac
  done
  status=0
  docker exec -it "$container" node /app/dist/cli/dbm.js "$@" || status=$?
  # A session cut by a manager restart leaves the terminal with the mouse and paste mode on, on the alternate screen, with
  # no cursor. Only the program uses the alternate screen; leaving it elsewhere restores a saved cursor over the output.
  # The rest is reset after every run: --timeout 5 opens the program too, and its 5 looks like a verb here.
  printf '\033[?1000l\033[?1006l\033[?2004l\033[?25h'
  if [ "$program" = 1 ]; then printf '\033[?1049l'; fi
  exit "$status"
fi
exec docker exec -i "$container" node /app/dist/cli/dbm.js "$@"
