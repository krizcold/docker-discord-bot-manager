# dbm - run the Discord Bot Manager console inside the manager container.
#
#   ./dbm.ps1                              # the terminal application, when run in a terminal
#   ./dbm.ps1 --new                        # the same, on its new screen, which shows no bots yet
#   ./dbm.ps1 bots list                    # exec into the manager container
#   $env:DBM_CONTAINER="name"; ./dbm.ps1   # override the container name
#
# dbm reaches the manager only over its local socket inside the container; nothing remote.
param([Parameter(ValueFromRemainingArguments = $true)] $Args)

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  [Console]::Error.WriteLine("[Error] docker is not on PATH, so dbm cannot reach the manager container.")
  exit 1
}

$container = if ($env:DBM_CONTAINER) { $env:DBM_CONTAINER } else { "discordbotmanagerapp" }
if (-not [Console]::IsInputRedirected -and -not [Console]::IsOutputRedirected) {
  docker exec -it $container node /app/dist/cli/dbm.js @Args
  $status = $LASTEXITCODE
  # The program opens with no argument or with flags alone; --help prints on the normal screen.
  $program = $true
  foreach ($arg in $Args) {
    if ($arg -cnotlike "--*" -or $arg -ceq "--help" -or $arg -clike "--help=*") { $program = $false }
  }
  # A session cut by a manager restart leaves the terminal with the mouse and paste mode on, on the alternate screen, with
  # no cursor. Only the program uses the alternate screen; a console without VT processing would print the sequences.
  # The rest is reset after every run: --timeout 5 opens the program too, and its 5 looks like a verb here.
  if ($Host.UI.SupportsVirtualTerminal) {
    $esc = [char]27
    $reset = "$esc[?1000l$esc[?1006l$esc[?2004l$esc[?25h"
    if ($program) { $reset = "$reset$esc[?1049l" }
    [Console]::Write($reset)
  }
  exit $status
}
docker exec -i $container node /app/dist/cli/dbm.js @Args
exit $LASTEXITCODE
