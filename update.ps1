# Update the Bot Manager on Windows (standalone). Run from the cloned repo root.
# HOST_DATA_DIR must be set first, same as the initial start:
#   $env:HOST_DATA_DIR = "C:/dbm/data"
#   ./update.ps1
$ErrorActionPreference = 'Stop'
Set-Location -Path $PSScriptRoot

$compose = if ((Test-Path .env) -and (Select-String -Path .env -Pattern '^AUTHELIA_HOST=' -Quiet)) {
  'docker-compose.remote.yml'
} else {
  'docker-compose.standalone.yml'
}
if (-not (Test-Path $compose)) { throw "$compose not found - run this from the cloned repo root." }
Write-Host "==> Updating via $compose"

$runAgain = ''
# The standalone stack needs HOST_DATA_DIR; recover it from the running manager if unset.
# PS 5.1: native stderr redirected under EAP=Stop becomes a terminating NativeCommandError,
# so relax EAP around the 2>$null calls whose failure must stay non-fatal.
if ($compose -eq 'docker-compose.standalone.yml' -and -not $env:HOST_DATA_DIR) {
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $envLines = docker inspect discordbotmanagerapp --format '{{range .Config.Env}}{{println .}}{{end}}' 2>$null
  $ErrorActionPreference = $prevEap
  if ($LASTEXITCODE -ne 0) { $envLines = $null }
  $hd = $envLines | Where-Object { $_ -like 'HOST_DATA_DIR=*' } | Select-Object -First 1
  if ($hd) { $env:HOST_DATA_DIR = $hd.Substring('HOST_DATA_DIR='.Length) }
  else { throw 'Set $env:HOST_DATA_DIR first (e.g. $env:HOST_DATA_DIR = "C:/dbm/data"), then re-run.' }
  $runAgain = "`$env:HOST_DATA_DIR = '$([Management.Automation.Language.CodeGeneration]::EscapeSingleQuotedStringContent($env:HOST_DATA_DIR))'; .\update.ps1"
}

# Keep the locally-written admin hash; otherwise the tracked-file change blocks the pull.
$prevEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
git -c safe.directory='*' update-index --skip-worktree authelia/users_database.yml 2>$null
$ErrorActionPreference = $prevEap

Write-Host "==> Pulling latest code..."
git -c safe.directory='*' pull --ff-only
if ($LASTEXITCODE -ne 0) { throw "git pull failed (exit $LASTEXITCODE) - resolve the errors above and re-run." }

Write-Host "==> Preparing the manager's image (a build can take a few minutes) ..."
function Invoke-ManagerBuild([string[]]$Flags = @()) {
  $prevBuildCommit = $env:BUILD_COMMIT
  $env:BUILD_COMMIT = (git -c safe.directory='*' rev-parse HEAD)
  docker compose -f $compose build @Flags
  if ($null -eq $prevBuildCommit) { Remove-Item Env:BUILD_COMMIT -ErrorAction SilentlyContinue } else { $env:BUILD_COMMIT = $prevBuildCommit }
}
Invoke-ManagerBuild
$composeExit = $LASTEXITCODE
if ($composeExit -ne 0) { throw "docker compose build failed (exit $composeExit) - see the errors above." }

# The check of the built image and its sentences are the texts of image-check.sh.
$checkFile = if (Test-Path image-check.sh) { [IO.File]::ReadAllText("$PSScriptRoot/image-check.sh") -replace "`r", '' } else { '' }
function Get-ImageText([string]$Name) {
  if ($checkFile -cnotmatch "(?ms)^$Name=(['`"])(.+?)\1$") { throw 'image-check.sh is missing or damaged, so the manager''s image was not checked. Nothing was recreated or started, so this run changed nothing about a manager that was running. Put the file back with:  git checkout -- image-check.sh  and re-run.' }
  return $Matches[2]
}
# built when the manager's service has a build section, pulled when it has none, or nothing when compose does not say.
function Get-ImageOrigin {
  $config = docker compose -f $compose config --format json
  if ($LASTEXITCODE -ne 0) { return }
  try { $service = ($config -join "`n" | ConvertFrom-Json).services.discordbotmanagerapp } catch { return }
  if (-not $service) { return }
  if ($service.build) { return 'built' }
  return 'pulled'
}
# whole or damaged, or nothing when the check gave no verdict.
function Get-ImageVerdict {
  $said = "$(docker run --rm --network none --entrypoint sh $image -c $check)".Trim()
  if ($said -ceq 'damaged' -or ($said -ceq 'whole' -and $LASTEXITCODE -eq 0)) { return $said }
}
$check = Get-ImageText 'IMAGE_CHECK'
$image = "$(docker compose -f $compose config --images discordbotmanagerapp)".Trim()
if ($LASTEXITCODE -ne 0) { $image = '' }
$origin = Get-ImageOrigin
$verdict = if ($image -and $origin) { Get-ImageVerdict }
if ($verdict -ceq 'damaged') {
  if ($origin -cne 'built') {
    # Not in the throw: Windows PowerShell breaks the long lines of an error, and a command broken in two cannot be pasted.
    Write-Host "$(Get-ImageText 'IMAGE_PULLED')`n  docker image rm $image`n  docker pull $image`n$(Get-ImageText 'IMAGE_IN_USE')"
    if ($runAgain) { Write-Host "$(Get-ImageText 'IMAGE_DATA_DIR')`n  $runAgain" }
    throw (Get-ImageText 'IMAGE_KEPT')
  }
  Write-Host "==> $(Get-ImageText 'IMAGE_DAMAGED')"
  Invoke-ManagerBuild '--no-cache'
  if ($LASTEXITCODE -ne 0) { throw "$(Get-ImageText 'IMAGE_REBUILD_FAILED') $(Get-ImageText 'IMAGE_KEPT')" }
  $verdict = Get-ImageVerdict
  if ($verdict -ceq 'damaged') { throw "$(Get-ImageText 'IMAGE_STILL_DAMAGED') $(Get-ImageText 'IMAGE_KEPT')" }
}
if ($verdict -cne 'whole') { throw "$(Get-ImageText 'IMAGE_UNCHECKED') $(Get-ImageText 'IMAGE_KEPT')" }

# A recreate cuts short any database restore, dump, rescue or operation the manager is running. The running
# container's own dbm asks it, so the probe speaks that image's transport; a manager that is not running has
# nothing to cut short.
$prevEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
$running = docker ps --format '{{.Names}}' 2>$null
$ErrorActionPreference = $prevEap
if ($running -contains 'discordbotmanagerapp') {
  $probe = "let b;try{b=JSON.parse(require('child_process').execSync('node /app/dist/cli/dbm.js api GET /api/manager/lanes --json',{encoding:'utf8',stdio:['ignore','pipe','ignore']}));}catch(e){process.exit(2);}if(!b||b.success!==true)process.exit(2);console.log(b.blocker||'');"
  $ErrorActionPreference = 'Continue'
  $answer = docker exec discordbotmanagerapp node -e $probe 2>$null
  $probeExit = $LASTEXITCODE
  $ErrorActionPreference = $prevEap
  if ($probeExit -ne 0) { throw 'The manager did not say whether a database lane is running, so the stack was not recreated. Wait and re-run, or stop the manager first (docker stop discordbotmanagerapp) and re-run.' }
  if ("$answer".Trim()) { throw "The stack was not recreated: $("$answer".Trim()), and a recreate would cut it short. Re-run once it ends." }
}

Write-Host "==> Recreating..."
docker compose -f $compose up -d
$upExit = $LASTEXITCODE
if ($upExit -ne 0) {
  & "$PSScriptRoot/stack-recover.ps1" -Compose $compose -UpArgs @('up', '-d')
  if ($LASTEXITCODE -ne 0) { throw "docker compose up failed (exit $upExit) - see the errors above." }
}

# compose recreates Authelia only when its image or compose config changed, and Authelia reads its bind-mounted
# files only when it starts, so restart it when they changed after that, in this run or in an earlier one that failed.
function Get-AutheliaBehind {
  $ErrorActionPreference = 'Continue'
  $stamp = "$(docker inspect -f '{{.State.StartedAt}}' authelia 2>$null)".Trim()
  # .NET reads at most seven decimals, and docker prints nine.
  $stamp = $stamp -replace '(\.\d{7})\d+', '$1'
  $started = [DateTime]::MinValue
  $utc = [Globalization.DateTimeStyles]::AdjustToUniversal
  if (-not [DateTime]::TryParse($stamp, [Globalization.CultureInfo]::InvariantCulture, $utc, [ref]$started)) { return 'Docker did not say when Authelia started' }
  foreach ($f in 'authelia/configuration.yml', 'authelia/users_database.yml') {
    if ((Test-Path $f) -and (Get-Item $f).LastWriteTimeUtc -gt $started) { return 'Authelia started before its settings files last changed' }
  }
}
$prevEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
$services = docker compose -f $compose config --services 2>$null
$ErrorActionPreference = $prevEap
if ($services -contains 'authelia') {
  $behind = Get-AutheliaBehind
  if ($behind) {
    Write-Host "==> $behind - restarting Authelia (this logs everyone out)..."
    docker compose -f $compose restart authelia
    if ($LASTEXITCODE -ne 0) { throw "Restarting Authelia failed (exit $LASTEXITCODE) - run:  docker compose -f $compose restart authelia" }
    Write-Host "[ok] Authelia restarted."
  }
}

Write-Host "[ok] Bot Manager updated."
docker compose -f $compose ps
