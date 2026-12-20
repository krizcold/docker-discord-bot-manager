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
}

# Keep the locally-written admin hash; otherwise the tracked-file change blocks the pull.
$prevEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
git -c safe.directory='*' update-index --skip-worktree authelia/users_database.yml 2>$null
$ErrorActionPreference = $prevEap

function Get-AuthHash {
  $text = foreach ($f in 'authelia/configuration.yml', 'authelia/users_database.yml') {
    if (Test-Path $f) { (Get-FileHash -Algorithm SHA256 -Path $f).Hash } else { 'missing' }
  }
  $text -join ','
}
$oldAuth = Get-AuthHash

Write-Host "==> Pulling latest code..."
git -c safe.directory='*' pull --ff-only
if ($LASTEXITCODE -ne 0) { throw "git pull failed (exit $LASTEXITCODE) - resolve the errors above and re-run." }

Write-Host "==> Rebuilding..."
$prevBuildCommit = $env:BUILD_COMMIT
$env:BUILD_COMMIT = (git -c safe.directory='*' rev-parse HEAD)
docker compose -f $compose build
$composeExit = $LASTEXITCODE
if ($null -eq $prevBuildCommit) { Remove-Item Env:BUILD_COMMIT -ErrorAction SilentlyContinue } else { $env:BUILD_COMMIT = $prevBuildCommit }
if ($composeExit -ne 0) { throw "docker compose build failed (exit $composeExit) - see the errors above." }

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

# compose recreates Authelia only when its image or compose config changed, not when its
# bind-mounted files did, so restart it when the pull changed them.
if ((Get-AuthHash) -ne $oldAuth) {
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $services = docker compose -f $compose config --services 2>$null
  $ErrorActionPreference = $prevEap
  if ($services -contains 'authelia') {
    Write-Host "==> Authelia's configuration changed - restarting Authelia (this logs every admin session out)..."
    docker compose -f $compose restart authelia
    if ($LASTEXITCODE -ne 0) { throw "Restarting Authelia failed (exit $LASTEXITCODE) - run:  docker compose -f $compose restart authelia" }
    Write-Host "[ok] Authelia restarted."
  }
}

Write-Host "[ok] Bot Manager updated."
docker compose -f $compose ps
