# Run once by update.ps1 after `docker compose up` failed on an endpoint that Docker kept from a removed container.
param([string]$Compose, [string[]]$UpArgs)
# PS 5.1 turns redirected native stderr into a terminating error under EAP=Stop, which the caller sets.
$ErrorActionPreference = 'Continue'

function Write-Info([string]$Message) { Write-Host "==> $Message" }
function Write-Ok([string]$Message) { Write-Host "[ok] $Message" }
function Stop-Recover([string]$Message) { Write-Host "[x] $Message"; exit 1 }

$ids = @(docker compose -f $Compose ps -a -q)
if ($LASTEXITCODE -ne 0) { Stop-Recover "The stack's containers could not be listed, so no stale network endpoint was looked for." }
$found = $false
foreach ($raw in $ids) {
  $id = "$raw".Trim()
  if (-not $id) { continue }
  $line = @(docker inspect -f '{{.State.Status}} {{.Name}} {{.State.Error}}' $id) -join ' '
  if ($LASTEXITCODE -ne 0) { continue }
  $parts = @($line -split ' ', 3)
  if ($parts.Count -lt 2 -or $parts[0] -ne 'created') { continue }
  $cname = $parts[1].TrimStart('/')
  $err = if ($parts.Count -ge 3) { $parts[2] } else { '' }
  if ($err -cnotmatch 'endpoint with name ([^ ]*) already exists in network ') { continue }
  $name = $Matches[1]
  if (-not $name -or $name -cne $cname) { continue }
  docker rm $id | Out-Null
  if ($LASTEXITCODE -ne 0) { Stop-Recover "Could not remove the container $cname, which Docker left in state created." }
  Write-Info "Removed the container $cname, which Docker left in state created: its network endpoint already existed."
  $nets = @(docker network ls --format '{{.Name}}')
  if ($LASTEXITCODE -ne 0) { Stop-Recover "The networks could not be listed, so the stale endpoint $name was not removed." }
  foreach ($rawNet in $nets) {
    $net = "$rawNet".Trim()
    if (-not $net) { continue }
    $members = @(docker network inspect -f '{{range .Containers}}{{println .Name}}{{end}}' $net 2>$null)
    if ($LASTEXITCODE -ne 0) { continue }
    if (-not ($members | Where-Object { "$_".TrimEnd("`r") -ceq $name })) { continue }
    docker network disconnect -f $net $name
    if ($LASTEXITCODE -ne 0) { Stop-Recover "Could not remove the stale endpoint $name from the network $net." }
    Write-Info "Removed the stale endpoint $name from the network $net."
  }
  $found = $true
}
if (-not $found) { Stop-Recover "No container of the stack was left in state created by a stale network endpoint, so nothing was recovered." }

Write-Info "Running docker compose up again..."
docker compose -f $Compose @UpArgs
if ($LASTEXITCODE -ne 0) { Stop-Recover "docker compose up failed again after the stale network endpoints were removed." }
Write-Ok "The stack came up after the stale network endpoints were removed."
exit 0
