#!/usr/bin/env bash
#
# Bot Manager - automated install for a Linux VPS (e.g. Contabo).
# Its first question picks the stack. With web pages for the bots: the manager, Caddy
# (automatic TLS) and Authelia (login + MFA), from docker-compose.remote.yml. Without:
# the manager alone, from docker-compose.standalone.yml. The manager itself has no
# web page: open it with ssh, then sudo ./dbm.sh. Re-runnable: run it again to reconfigure, e.g. to
# change that answer or switch between sslip.io and your own domain. The manual steps in
# README.md remain the advanced alternative.
#
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

WEB_COMPOSE="docker-compose.remote.yml"
LOCAL_COMPOSE="docker-compose.standalone.yml"
MANAGER="discordbotmanagerapp"
AUTHELIA_DIR="authelia"
SECRETS_DIR="$AUTHELIA_DIR/secrets"
USERS_DB="$AUTHELIA_DIR/users_database.yml"
ENV_FILE=".env"
DEFAULT_DATA_DIR="/opt/dbm/data"
PUID=1000
PGID=1000
SECRET_NAMES="JWT_SECRET SESSION_SECRET STORAGE_ENCRYPTION_KEY"
RESET_PASSWORD=0
RESET_DEVS_PASSWORD=0
RESET_MFA=0

umask 077   # secrets, .env and users_database.yml are created 0600 from the first write

c_bold=$'\033[1m'; c_red=$'\033[31m'; c_grn=$'\033[32m'; c_yel=$'\033[33m'; c_off=$'\033[0m'
say()  { printf '%s\n' "$*"; }
info() { printf '%s==>%s %s\n' "$c_bold" "$c_off" "$*"; }
ok()   { printf '%s[ok]%s %s\n' "$c_grn" "$c_off" "$*"; }
warn() { printf '%s[!]%s %s\n'  "$c_yel" "$c_off" "$*" >&2; }
die()  { printf '%s[x]%s %s\n'  "$c_red" "$c_off" "$*" >&2; exit 1; }

usage() {
  cat <<EOF
Bot Manager server installer.

  Usage: sudo ./setup.sh [--reset-password] [--reset-devs-password] [--reset-mfa] [-h|--help]

It first asks whether the bots get public web pages (Caddy auto-TLS + Authelia login) or none.
Re-run any time to reconfigure (e.g. change that answer, or switch sslip.io <-> your own domain).
  --reset-password        Set a new admin password even if one is already configured.
  --reset-devs-password   Set a new password for the account the bots' devs share (user name devs).
  --reset-mfa             Register a fresh TOTP device (invalidates the old one).
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --reset-password) RESET_PASSWORD=1 ;;
    --reset-devs-password) RESET_DEVS_PASSWORD=1 ;;
    --reset-mfa) RESET_MFA=1 ;;
    -h|--help) usage; exit 0 ;;
    *) usage; die "Unknown argument: $1" ;;
  esac
  shift
done

# Reads existing .env (KEY=value) so re-runs keep stable defaults.
env_get() { [ -f "$ENV_FILE" ] || return 0; sed -n "s/^$1=//p" "$ENV_FILE" | head -n1; }

read_secret() { local __v; IFS= read -rsp "$2" __v || die "stdin closed (non-interactive run); run setup.sh from an interactive shell"; printf '\n' >&2; printf -v "$1" '%s' "$__v"; }

authelia_cli() { docker run --rm "$AUTHELIA_IMAGE" authelia "$@"; }
# Extract the value by shape, so a labelled or bare CLI output both parse.
gen_secret() { authelia_cli crypto rand --length 64 --charset alphanumeric 2>/dev/null | grep -oE '[A-Za-z0-9]{64}' | head -n1; }
# Authelia's CLI takes the password only as an argument, which any local account
# reads in ps, so the hash comes from the argon2 CLI, which reads it from stdin.
# The parameters are Authelia's argon2id defaults. printf is a shell builtin, so
# the password is in no argv on the host or in the container.
ARGON2_IMAGE="alpine:3.20"
gen_hash() {
  printf '%s\n' "$1" | docker run -i --rm --entrypoint sh "$ARGON2_IMAGE" \
    -c 'IFS= read -r pw; apk add --no-cache -q argon2 >/dev/null 2>&1 </dev/null || exit 1
        salt="$(head -c 16 /dev/urandom | base64 | tr -d "\n=+/" | head -c 22)"
        printf "%s" "$pw" | argon2 "$salt" -id -t 3 -k 65536 -p 4 -l 32 -e' 2>/dev/null \
    | grep -oE '\$argon2id\$[^[:space:]]+' | head -n1
}

# Asks for a password twice and puts its hash in the variable named by $1.
ask_password() {
  local pw pw2 hash
  while :; do
    read_secret pw  "$2"
    read_secret pw2 "Confirm password: "
    [ -n "$pw" ] || { warn "Password cannot be empty."; continue; }
    [ "$(printf '%s' "$pw" | wc -c)" -lt 128 ] || { warn "Password must be under 128 bytes (the argon2 hasher reads no more)."; continue; }
    [ "$pw" = "$pw2" ] || { warn "Passwords do not match."; continue; }
    break
  done
  info "Hashing the password ..."
  hash="$(gen_hash "$pw")"
  [ -n "$hash" ] || die "Failed to generate the password hash. No password was changed."
  printf -v "$1" '%s' "$hash"
}

# The value of the field $2 of the account $1 in the accounts file; without arguments, the name of every account.
read_accounts() {
  [ -f "$USERS_DB" ] || return 0
  awk -v want="${1:-}" -v key="${2:-}" '
    function plain(s,  q, n) {
      q = substr(s, 1, 1)
      if (q == "\"" || q == "\047") { s = substr(s, 2); n = index(s, q); return n ? substr(s, 1, n - 1) : "" }
      sub(/[ \t].*$/, "", s)
      return s
    }
    { sub(/\r$/, "") }
    /^[ \t]*(#|$)/ { next }
    { match($0, /^ */); at = RLENGTH; line = substr($0, at + 1) }
    at == 0 { in_users = (line ~ /^users:/); level = 0; next }
    !in_users { next }
    !level { level = at }
    at == level { name = line; sub(/:([ \t].*)?$/, "", name); name = plain(name); field = 0; if (want == "") print name; next }
    name != want { next }
    !field { field = at }
    at == field && sub("^" key ":[ \t]+", "", line) { print plain(line); exit }
  ' "$USERS_DB"
}

# The password hash of an account; nothing when it has none or still has the placeholder.
account_hash() { read_accounts "$1" password | grep -v 'REPLACE_WITH_GENERATED_HASH' | grep -E '^\$[A-Za-z0-9$=,+/._-]+$'; }

account_disabled() {
  case "$(read_accounts "$1" disabled)" in [Tt][Rr][Uu][Ee]|[Yy][Ee][Ss]|[Oo][Nn]) echo true ;; *) echo false ;; esac
}

# write_accounts knows two accounts, so any other one is lost when it writes the file.
confirm_other_accounts() {
  local others go
  others="$(read_accounts | grep -vxE 'admin|devs')" || return 0
  warn "$USERS_DB has other accounts. Setting a password writes the file again with admin and devs alone, which removes:"
  sed 's/^/      /' <<<"$others" >&2
  say  "    To keep one, copy its lines first, put them back under users: afterwards, and restart Authelia." >&2
  read -rp "Remove them and go on? [y/N]: " go
  case "$go" in [Yy]*) : ;; *) die "The accounts were left as they are. Nothing was changed." ;; esac
}

# Written beside the secrets and moved into place, so a write that fails leaves the present accounts.
write_accounts() {
  local new q="'" email
  email="${ACME_EMAIL//$q/$q$q}"
  new="$(mktemp "$SECRETS_DIR/accounts.XXXXXX")" || return 1
  if cat > "$new" <<EOF && mv -f "$new" "$USERS_DB"
# The accounts of the login in front of the bots' web pages (Authelia). Generated by setup.sh.
# 'password' is an argon2id hash. authelia/configuration.yml says what each group opens.
users:
  admin:
    disabled: ${ADMIN_DISABLED}
    displayname: 'Administrator'
    password: '${ADMIN_HASH}'
    email: '${email}'
    groups:
      - 'admins'
  devs:
    disabled: ${DEVS_DISABLED}
    displayname: 'Devs'
    password: '${DEVS_HASH}'
    email: '${email}'
    groups:
      - 'devs'
EOF
  then return 0; fi
  rm -f "$new"
  return 1
}

# Authelia reads the accounts file only when it starts, and compose does not recreate it when that file changed.
restart_authelia() {
  local running
  if running="$(docker ps --format '{{.Names}}')" && ! grep -qx authelia <<<"$running"; then return 0; fi
  info "Restarting Authelia to load the new password (for: $new_passwords) ..."
  if docker compose -f "$COMPOSE_FILE" restart authelia >/dev/null 2>&1; then
    ok "Authelia restarted with the new password."
  else
    warn "Could not restart Authelia, so it may still accept the old one. Run: sudo docker compose -f $COMPOSE_FILE restart authelia"
  fi
}

detect_public_ip() {
  local ip
  for url in https://api.ipify.org https://ifconfig.me https://icanhazip.com; do
    ip="$(curl -fsS --max-time 8 "$url" 2>/dev/null | tr -d '[:space:]')"
    case "$ip" in *.*.*.*) printf '%s' "$ip"; return 0 ;; esac
  done
  return 1
}

# A new server installs its own updates in its first minutes and holds the package lock meanwhile.
# DPkg::Lock::Timeout does not cover the lock of the package lists, so that one is waited for here.
wait_for_apt() {
  command -v apt-get >/dev/null 2>&1 || return 0
  local out tries=0
  until out="$(LC_ALL=C apt-get update -qq 2>&1)"; do
    if ! grep -qiE 'could not get lock|unable to lock|unable to acquire' <<<"$out"; then
      warn "apt-get update failed: $(tail -n1 <<<"$out")"
      return 0
    fi
    [ "$tries" -gt 0 ] || info "The server is installing packages of its own. Waiting for it to finish (up to 10 minutes) ..."
    tries=$((tries + 1))
    [ "$tries" -lt 60 ] || die "Another program still holds the package lock after 10 minutes. Re-run this script later."
    sleep 10
  done
}

install_docker() {
  local apt_conf rc=0
  wait_for_apt
  apt_conf="$(mktemp)"
  printf 'DPkg::Lock::Timeout "600";\n' > "$apt_conf"
  curl -fsSL https://get.docker.com | APT_CONFIG="$apt_conf" sh || rc=1
  rm -f "$apt_conf"
  return "$rc"
}

project_of() { sed -n 's/^name:[[:space:]]*//p' "$1" | head -n1; }
containers_of() { docker ps -a --filter "label=com.docker.compose.project=$1" --format '{{.Names}}'; }

# What serves its page through the web stack's network besides the stack itself.
web_stack_guests() {
  local nets members
  nets="$(docker network ls --format '{{.Name}}')" || return 1
  grep -qx dbm_remote <<<"$nets" || return 0
  members="$(docker network inspect -f '{{range .Containers}}{{println .Name}}{{end}}' dbm_remote)" || return 1
  grep -v '^$' <<<"$members" | grep -vxF -e "$1" || true
}

running_data_dir() {
  docker inspect "$MANAGER" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null | sed -n 's/^HOST_DATA_DIR=//p' | head -n1
}

# The folder docker compose reads from .env; nothing when it would replace something in the value ($, or \ between double quotes).
saved_data_dir_of_env() {
  local v
  v="$(env_get HOST_DATA_DIR)"
  case "$v" in
    \'*) sed -nE "s/^'([^']*[^'\\\\])'[[:space:]]*(#.*)?\$/\1/p" <<<"$v" ;;
    \"*) sed -nE 's/^"([^"$\\]*)"[[:space:]]*(#.*)?$/\1/p' <<<"$v" ;;
    *)
      v="${v%% #*}"
      v="${v%"${v##*[![:space:]]}"}"
      case "$v" in *\$*) : ;; *) printf '%s\n' "$v" ;; esac ;;
  esac
}

# The folder as a value of .env: without the quotes compose replaces $, ends the value at " #" and drops a blank at its end.
env_folder() {
  case "$1" in
    *[\$\#\"\\\`]*|*[[:space:]]) printf "'%s'" "$1" ;;
    *) printf '%s' "$1" ;;
  esac
}

# A folder as a word of a command that can be pasted into a shell.
for_shell() {
  local quote="'\\''"
  case "$1" in
    *[\$\"\\\`!]*) printf "'%s'" "${1//\'/$quote}" ;;
    *) printf '"%s"' "$1" ;;
  esac
}

# Stops when the folder that .env spells out holds files and docker compose reads another one from it: no answer could keep them.
check_misread_dir() {
  local v
  v="$(env_get HOST_DATA_DIR)"
  case "$v" in
    \"*) v="${v#\"}"; v="${v%%\"*}" ;;
    *) v="${v%% #*}"; v="${v%"${v##*[![:space:]]}"}" ;;
  esac
  case "$v" in /*) : ;; *) return 0 ;; esac
  [ -n "$(ls -A "$v" 2>/dev/null)" ] || return 0
  local how="If $v is the data folder, write HOST_DATA_DIR='$v' in .env, with the single quotes, and run this script again. If it is not, rename $v first."
  case "$v" in *\'*|*\\) how="A name that holds a single quote or ends in a backslash cannot be written there: rename the folder, write its new name in .env and run this script again." ;; esac
  die "The folder $v holds files, but HOST_DATA_DIR in .env is not written so that docker compose reads exactly that folder from it. $how Nothing was changed."
}

# Stops when an earlier install keeps its data in another folder than the answer.
check_data_dir() {
  local answer="$1" held="$2"
  [ -n "$held" ] && [ -n "$(ls -A "$held" 2>/dev/null)" ] || return 0
  [ "$(realpath -m "$held")" != "$(realpath -m "$answer")" ] || return 0
  say "" >&2
  warn "This server's manager keeps its bots and their data in $held, not in $answer."
  cat >&2 <<EOF
    A manager started on $answer would not show those bots. To keep the folder, re-run and answer $held.
    To move it:
      1. Open the manager (sudo ./dbm.sh) and stop every bot.
      2. sudo docker stop $MANAGER
      3. sudo mkdir -p $(for_shell "$(dirname "$answer")") && sudo mv -T $(for_shell "$held") $(for_shell "$answer") && sudo ln -s $(for_shell "$answer") $(for_shell "$held")
         (the link stays: the bots' files are looked up under the old name)
      4. sudo ./setup.sh, answer $answer, then start the bots in the manager.
EOF
  die "Nothing was changed."
}

# Runs ufw and shows what it answered.
ufw_do() {
  local out rc=0
  out="$(ufw "$@" 2>&1)" || rc=$?
  out="$(tr '\n' ' ' <<<"$out")"
  if [ "$rc" -eq 0 ]; then say "    ufw $*: $out"; else warn "ufw $* failed: $out"; fi
  return "$rc"
}

setup_firewall() {
  local ssh_ports sp rule failed=0 opened=""
  if ! command -v ufw >/dev/null 2>&1; then
    if [ "$WEB" -eq 1 ]; then warn "ufw not found - make sure inbound 80 + 443 are open by other means."
    else warn "ufw not found, so this script set up no firewall on the server."; fi
    return 0
  fi
  # Keep SSH reachable before flipping to default-deny. sudo strips SSH_CONNECTION,
  # so fall back to live sshd sockets, then sshd_config.
  ssh_ports=""
  sp="$(printf '%s' "${SSH_CONNECTION:-}" | awk '{print $4}')"
  case "$sp" in ''|*[!0-9]*) : ;; *) ssh_ports="$sp" ;; esac
  if [ -z "$ssh_ports" ]; then
    ssh_ports="$(ss -tlnpH 2>/dev/null | awk '/"sshd"/ {n=split($4,a,":"); print a[n]}' | grep -E '^[0-9]+$' | sort -un | xargs)"
  fi
  if [ -z "$ssh_ports" ]; then
    ssh_ports="$(awk '/^[[:space:]]*Port[[:space:]]+[0-9]+/ {print $2}' /etc/ssh/sshd_config 2>/dev/null | sort -un | xargs)"
  fi
  if [ -z "$ssh_ports" ]; then
    warn "The firewall was not enabled and no port was opened: this script could not find the port SSH listens on, and enabling it could lock you out."
    say  "    To enable it yourself, put your SSH port in place of <port>:"
    if [ "$WEB" -eq 1 ]; then say "      sudo ufw allow <port>/tcp && sudo ufw allow 80,443/tcp && sudo ufw allow 443/udp && sudo ufw enable"
    else say "      sudo ufw allow <port>/tcp && sudo ufw enable"; fi
    return 0
  fi
  info "ufw will allow SSH on port(s): $ssh_ports (Ctrl-C now if that is wrong - the firewall enables next)."
  for sp in $ssh_ports; do ufw_do allow "$sp/tcp" || failed=1; done
  if [ "$failed" -eq 1 ]; then
    warn "The firewall was not enabled and no other port was opened: ufw did not accept the SSH port, and enabling it could lock you out."
    return 0
  fi
  if [ "$WEB" -eq 1 ]; then
    for rule in 80/tcp 443/tcp 443/udp; do
      if ufw_do allow "$rule"; then opened="$opened, $rule"; else failed=1; fi
    done
  fi
  ufw_do --force enable || failed=1
  if ! grep -qi '^Status: active' <<<"$(LC_ALL=C ufw status 2>&1)"; then
    warn "ufw does not report itself active, so this server's firewall can't be confirmed. Look at it with: sudo ufw status"
  elif [ "$failed" -eq 1 ]; then
    warn "The host firewall (ufw) is active, but not every rule was accepted (see above). Allowed: SSH ($ssh_ports)$opened."
  else
    ok "The host firewall (ufw) is active. Allowed: SSH ($ssh_ports)$opened."
  fi
}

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

write_env() {
  if [ "$WEB" -eq 1 ]; then
    cat > "$ENV_FILE" <<EOF
HOST_DATA_DIR=$(env_folder "$HOST_DATA_DIR")
AUTHELIA_HOST=$AUTHELIA_HOST
COOKIE_DOMAIN=$COOKIE_DOMAIN
ACME_EMAIL=$ACME_EMAIL
TZ=$TZ_VAL
BOT_DOMAIN_BASE=$BOT_DOMAIN_BASE
ACCESS_POLICY=$ACCESS_POLICY
EOF
  else
    cat > "$ENV_FILE" <<EOF
HOST_DATA_DIR=$(env_folder "$HOST_DATA_DIR")
TZ=$TZ_VAL
EOF
  fi || die "Could not write $ENV_FILE."
  ok "Wrote $ENV_FILE"
}

# curl exits 0 only after it verified the certificate, whatever page answers behind it.
certificate_answers() {
  curl -sS -o /dev/null --noproxy '*' --max-time 10 --resolve "$AUTHELIA_HOST:443:127.0.0.1" "https://$AUTHELIA_HOST/" 2>/dev/null
}

check_certificate() {
  local logs failed=0
  info "Checking the certificate of $AUTHELIA_HOST (usually under a minute) ..."
  for _ in $(seq 1 12); do
    if certificate_answers; then ok "The certificate of $AUTHELIA_HOST is in place."; return 0; fi
    # Herestrings, not printf|grep: grep -q exits at the first match and a large
    # $logs would give printf EPIPE, failing the pipeline under pipefail.
    logs="$(docker logs --since "$deploy_started_at" caddy 2>&1)"
    if grep -F "$AUTHELIA_HOST" <<<"$logs" | grep -i 'certificate obtained successfully' >/dev/null; then
      ok "Caddy obtained the certificate of $AUTHELIA_HOST."
      return 0
    fi
    if grep -F "$AUTHELIA_HOST" <<<"$logs" | grep -iE 'could not get certificate|failed to obtain certificate|too many certificates already issued|no solvers available' >/dev/null; then failed=1; fi
    sleep 5
  done
  if [ "$failed" -eq 1 ]; then
    warn "Caddy could not get a certificate, so the bots' web pages do not open yet. Read why with: sudo docker logs caddy. Usual causes: 80/443 blocked by Contabo's external firewall, or DNS not pointing here."
  else
    warn "The certificate of $AUTHELIA_HOST can't be confirmed yet: Caddy reported neither a certificate nor an error for it. Look again in a few minutes with: sudo docker logs caddy"
  fi
}

manager_answers() { timeout 30 docker exec "$MANAGER" node /app/dist/cli/dbm.js bots list >/dev/null 2>&1; }

# Running, and not restarted within 5 seconds: a container that crashes at its start is "running" for a moment.
stays_up() {
  local before after
  before="$(docker inspect -f '{{.State.Status}} {{.State.StartedAt}}' "$1" 2>/dev/null)"
  case "$before" in 'running '*) ;; *) return 1 ;; esac
  sleep 5
  after="$(docker inspect -f '{{.State.Status}} {{.State.StartedAt}}' "$1" 2>/dev/null)"
  [ "$before" = "$after" ]
}

wait_until() {
  for _ in $(seq 1 24); do
    if "$@"; then return 0; fi
    sleep 5
  done
  return 1
}

check_services() {
  local name failed=0
  info "Asking the manager whether it works (up to a few minutes) ..."
  if wait_until manager_answers; then ok "The manager answers."
  else warn "The manager does not answer. Look at it with: sudo docker logs --tail 50 $MANAGER"; failed=1; fi
  for name in "$@"; do
    if wait_until stays_up "$name"; then ok "$name is running."
    else warn "$name does not stay running. Look at it with: sudo docker logs --tail 50 $name"; failed=1; fi
  done
  [ "$failed" -eq 0 ] || die "The install is not finished: the lines above name what does not work. Re-run this script once it is fixed."
}

# ── Preflight ───────────────────────────────────────────────────────────────
[ "$(id -u)" -eq 0 ] || die "Run as root: sudo ./setup.sh"
for f in "$WEB_COMPOSE" "$LOCAL_COMPOSE"; do
  [ -f "$f" ] || die "$f not found - run this from the cloned repo root."
done

if [ -r /etc/os-release ]; then . /etc/os-release; fi
case "${ID:-} ${ID_LIKE:-}" in
  *ubuntu*|*debian*) : ;;
  *) warn "Untested OS '${ID:-unknown}'. The installer assumes Ubuntu/Debian (apt + get.docker.com). Continuing." ;;
esac

if ! command -v curl >/dev/null 2>&1; then
  info "Installing curl ..."
  wait_for_apt
  apt-get install -y -qq -o DPkg::Lock::Timeout=600 curl ca-certificates || die "Could not install curl (needed for the Docker install + public-IP detection)."
fi

if ! command -v docker >/dev/null 2>&1; then
  info "Docker not found - installing via get.docker.com ..."
  install_docker || die "Docker installation failed."
  systemctl enable --now docker 2>/dev/null || true
fi
command -v docker >/dev/null 2>&1 || die "Docker is not installed."
docker compose version >/dev/null 2>&1 || die "The Docker Compose plugin is missing (need 'docker compose'). On Ubuntu: apt-get install -y docker-compose-v2 (or remove the pre-installed docker and re-run; this script installs Docker with all plugins)."

# The manager and Caddy bind /var/run/docker.sock; rootless/remote Docker won't work.
if [ -n "${DOCKER_HOST:-}" ] && [ "${DOCKER_HOST}" != "unix:///var/run/docker.sock" ]; then
  die "DOCKER_HOST=$DOCKER_HOST set - rootless/remote Docker is unsupported. Use rootful Docker at /var/run/docker.sock."
fi
[ -S /var/run/docker.sock ] || die "No /var/run/docker.sock - this setup requires rootful Docker."
docker info >/dev/null 2>&1 || die "Cannot reach the Docker daemon (is it running? 'systemctl status docker')."

# Redis runs with --save "" (no snapshots), but vm.overcommit_memory=0 still
# triggers its boot warning and can fail forks under pressure.
if [ "$(sysctl -n vm.overcommit_memory 2>/dev/null || echo 0)" != "1" ]; then
  info "Enabling vm.overcommit_memory=1 (Redis) ..."
  printf 'vm.overcommit_memory = 1\n' > /etc/sysctl.d/99-redis-overcommit.conf
  sysctl -w vm.overcommit_memory=1 >/dev/null 2>&1 || warn "Could not apply now; persisted for next boot."
  ok "vm.overcommit_memory=1"
fi

# ── Web pages or not ──────────────────────────────────────────────────────────
web_containers="$(containers_of "$(project_of "$WEB_COMPOSE")")" && local_containers="$(containers_of "$(project_of "$LOCAL_COMPOSE")")" \
  || die "Docker did not list its containers, so an earlier install can't be ruled out. Nothing was changed."
web_default="Y"
if [ -z "$(env_get AUTHELIA_HOST)" ] && { [ -n "$(env_get HOST_DATA_DIR)" ] || [ -n "$local_containers" ]; }; then web_default="N"; fi
if [ "$web_default" = "Y" ]; then web_hint="[Y/n]"; else web_hint="[y/N]"; fi
info "Some bots have web pages. To serve them, this server opens ports 80 and 443 to the internet, behind a login."
say  "  Without web pages this script asks for no domain, email or password. You manage the bots over ssh either way."
while :; do
  read -rp "Should this server have web pages for its bots? $web_hint: " web_in
  case "${web_in:-$web_default}" in
    [Yy]|[Yy][Ee][Ss]) WEB=1; break ;;
    [Nn]|[Nn][Oo]) WEB=0; break ;;
    *) warn "Enter y or n." ;;
  esac
done
if [ "$WEB" -eq 1 ]; then
  COMPOSE_FILE="$WEB_COMPOSE"; OTHER_COMPOSE="$LOCAL_COMPOSE"; other_containers="$local_containers"
else
  COMPOSE_FILE="$LOCAL_COMPOSE"; OTHER_COMPOSE="$WEB_COMPOSE"; other_containers="$web_containers"
  [ "$RESET_PASSWORD$RESET_DEVS_PASSWORD$RESET_MFA" = "000" ] || warn "Without web pages there is no login, so --reset-password, --reset-devs-password and --reset-mfa change nothing."
  if [ -n "$other_containers" ]; then
    guests="$(web_stack_guests "$other_containers")" || die "Docker did not say what else uses the web stack's network, so it was not taken down. Nothing was changed."
    if [ -n "$guests" ]; then
      warn "These containers use the web stack's network. They keep running, but a web page they serve through it stops opening:"
      sed 's/^/      /' <<<"$guests" >&2
      read -rp "Take the web stack down? [y/N]: " guests_in
      case "$guests_in" in [Yy]*) : ;; *) die "The web stack was left as it is. Nothing was changed." ;; esac
    fi
  fi
fi

if [ "$WEB" -eq 1 ]; then
  # The invariant is the storage encryption key itself: a leftover Authelia volume
  # is unreadable without the exact STORAGE_ENCRYPTION_KEY that wrote it, and a
  # missing key file gets silently regenerated further down.
  if [ ! -s "$SECRETS_DIR/STORAGE_ENCRYPTION_KEY" ]; then
    authelia_volume="$(project_of "$COMPOSE_FILE")_authelia_data"
    if docker volume inspect "$authelia_volume" >/dev/null 2>&1; then
      die "The Authelia data volume '$authelia_volume' exists from a previous install, but $SECRETS_DIR/STORAGE_ENCRYPTION_KEY is missing - a fresh key cannot read its database. Either restore the previous authelia/secrets/ directory (and .env) into this clone, or start fresh with: docker volume rm $authelia_volume"
    fi
  fi

  AUTHELIA_IMAGE="$(grep -oE 'authelia/authelia:[^[:space:]"]+' "$COMPOSE_FILE" | head -n1)"
  [ -n "$AUTHELIA_IMAGE" ] || die "Could not read the Authelia image tag from $COMPOSE_FILE."
  info "Pulling $AUTHELIA_IMAGE ..."
  docker pull "$AUTHELIA_IMAGE" >/dev/null 2>&1 || die "Could not pull $AUTHELIA_IMAGE (check network / registry access)."
fi

# ── Data directory ────────────────────────────────────────────────────────────
saved_data_dir="$(saved_data_dir_of_env)"
manager_data_dir="$(running_data_dir)"
# .env can name a folder that no manager was started on, so the container's folder goes first.
data_dir_in_use="${manager_data_dir:-$saved_data_dir}"
data_default="${data_dir_in_use:-$(env_get HOST_DATA_DIR)}"
data_default="${data_default:-$DEFAULT_DATA_DIR}"
[ -n "$data_dir_in_use" ] || check_misread_dir
read -rp "Data directory [$data_default]: " HOST_DATA_DIR
HOST_DATA_DIR="${HOST_DATA_DIR:-$data_default}"
case "$HOST_DATA_DIR" in /*) : ;; *) die "Data directory must be an absolute path." ;; esac
case "$HOST_DATA_DIR" in
  "$manager_data_dir"|"$saved_data_dir")
    # env_folder's single quotes hold every name but these: there \' stands for a quote.
    case "$HOST_DATA_DIR" in *\'*|*\\) die "The data directory $HOST_DATA_DIR holds a single quote or ends in a backslash, and this script cannot write such a name into .env so that docker compose reads it back. Nothing was changed." ;; esac ;;
  # docker compose reads these in .env as something else than the folder's name.
  *[\$\#\'\"\\\`]*) die "Data directory must not hold \$, #, a quote or a backslash: docker compose would read another folder from .env. Nothing was changed." ;;
esac
check_data_dir "$HOST_DATA_DIR" "$data_dir_in_use"

TZ_VAL="$(timedatectl show -p Timezone --value 2>/dev/null)"; [ -n "$TZ_VAL" ] || TZ_VAL="$(env_get TZ)"; [ -n "$TZ_VAL" ] || TZ_VAL="UTC"

# ── Web pages: hostname, contact email, login ─────────────────────────────────
new_passwords=""
if [ "$WEB" -eq 1 ]; then
  prev_cookie_domain="$(env_get COOKIE_DOMAIN)"
  prev_domain_base="$(env_get BOT_DOMAIN_BASE)"
  case "$prev_domain_base" in
    ''|*.sslip.io) domain_default=1 ;;
    *) domain_default=2 ;;
  esac
  info "How should the bots' web pages be reached over HTTPS?"
  say  "  1) sslip.io           - no domain, derived from this server's public IP (quick start)"
  say  "  2) your own domain    - sturdier certs/cookies (recommended for anything you keep)"
  while :; do
    read -rp "Choice [$domain_default]: " domain_choice; domain_choice="${domain_choice:-$domain_default}"
    case "$domain_choice" in 1|2) break ;; *) warn "Enter 1 or 2." ;; esac
  done

  if [ "$domain_choice" = "2" ]; then
    # Re-runs default to the configured domain (never an sslip.io host). The stored
    # COOKIE_DOMAIN carries the dbot. sub-level, so strip it (repeatedly, healing a
    # value a pre-fix re-run doubled) - else pressing Enter yields dbot.dbot.<domain>.
    domain_prev=""
    case "$prev_cookie_domain" in *.sslip.io|'') : ;; *) domain_prev="$prev_cookie_domain" ;; esac
    while :; do case "$domain_prev" in dbot.*) domain_prev="${domain_prev#dbot.}" ;; *) break ;; esac; done
    read -rp "Base domain (e.g. example.com)${domain_prev:+ [$domain_prev]}: " BASE_DOMAIN
    BASE_DOMAIN="${BASE_DOMAIN:-$domain_prev}"
    [ -n "$BASE_DOMAIN" ] || die "A domain is required for option 2."
    # Everything the system serves lives under a dedicated dbot. sub-level: the login
    # page and every bot. One wildcard covers them all, and the rest of <domain> - apex,
    # other subdomains, AND the session cookie - stays entirely free.
    BOT_DOMAIN_BASE="dbot.$BASE_DOMAIN"
    COOKIE_DOMAIN="$BOT_DOMAIN_BASE"
    AUTHELIA_HOST="auth.$BOT_DOMAIN_BASE"
    vps_ip="$(detect_public_ip)" || vps_ip=""
    info "Point ONE DNS record at this server${vps_ip:+ ($vps_ip)}:"
    say  "    A   *.$BOT_DOMAIN_BASE   -> ${vps_ip:-<server IP>}   (covers the login page and every bot; leaves $BASE_DOMAIN free)"
    read -rp "Press Enter once DNS is set (or to continue and set it later) ... " _
    dev_record=""
    if [ -n "$vps_ip" ]; then
      resolved="$(getent ahostsv4 "$AUTHELIA_HOST" 2>/dev/null | awk '{print $1; exit}')"
      if [ "$resolved" = "$vps_ip" ]; then ok "$AUTHELIA_HOST resolves to $vps_ip."
      else warn "Could not confirm $AUTHELIA_HOST -> $vps_ip (got '${resolved:-nothing}'). If DNS is still propagating, or sits behind a proxy/floating IP, this may be fine; TLS needs it to resolve to this server."; fi
      dev_name="check.dev.$BOT_DOMAIN_BASE"
      resolved="$(getent ahostsv4 "$dev_name" 2>/dev/null | awk '{print $1; exit}')"
      if [ "$resolved" = "$vps_ip" ]; then ok "$dev_name resolves to $vps_ip."
      else
        dev_record="*.dev.$BOT_DOMAIN_BASE"
        warn "Could not confirm $dev_name -> $vps_ip (got '${resolved:-nothing}'). The bots' dev sites have names of that form. If only this name keeps failing, add a second A record: $dev_record -> $vps_ip."
      fi
    fi
  else
    info "Detecting this server's public IPv4 ..."
    vps_ip="$(detect_public_ip)" || vps_ip=""
    [ -n "$vps_ip" ] || read -rp "Could not auto-detect. Enter this server's public IPv4: " vps_ip
    read -rp "Public IP [$vps_ip]: " ip_in; vps_ip="${ip_in:-$vps_ip}"
    case "$vps_ip" in *.*.*.*) : ;; *) die "Invalid IPv4: $vps_ip" ;; esac
    dash_ip="$(printf '%s' "$vps_ip" | tr '.' '-')"
    # sslip.io resolves any label chain, so the whole dbot. sub-level needs no record.
    BOT_DOMAIN_BASE="dbot.$dash_ip.sslip.io"
    COOKIE_DOMAIN="$BOT_DOMAIN_BASE"
    AUTHELIA_HOST="auth.$BOT_DOMAIN_BASE"
    ok "sslip.io hosts derived from $vps_ip (dotted subdomains of $COOKIE_DOMAIN)."
    warn "sslip.io shares a global Let's Encrypt budget and is a Public-Suffix-List candidate - use a real domain for anything you keep."
  fi

  email_default="$(env_get ACME_EMAIL)"
  read -rp "Contact email (Let's Encrypt + admin)${email_default:+ [$email_default]}: " ACME_EMAIL
  ACME_EMAIL="${ACME_EMAIL:-$email_default}"
  [ -n "$ACME_EMAIL" ] || die "An email is required."

  prev_policy="$(env_get ACCESS_POLICY)"
  mfa_default="Y"; [ "$prev_policy" = "one_factor" ] && mfa_default="N"
  if [ "$mfa_default" = "Y" ]; then mfa_hint="[Y/n]"; else mfa_hint="[y/N]"; fi
  read -rp "Require an authenticator code at login (MFA)? $mfa_hint: " mfa_in
  mfa_in="${mfa_in:-$mfa_default}"
  case "$mfa_in" in
    [Nn]*)
      ACCESS_POLICY="one_factor"
      warn "Password-only login: the bots' web pages then open with the password alone. Re-run setup.sh to turn MFA back on."
      ;;
    *) ACCESS_POLICY="two_factor" ;;
  esac

  ADMIN_HASH="$(account_hash admin)"
  DEVS_HASH="$(account_hash devs)"
  ADMIN_DISABLED="$(account_disabled admin)"
  DEVS_DISABLED="$(account_disabled devs)"
  [ -n "$ADMIN_HASH" ] || RESET_PASSWORD=1
  [ -n "$DEVS_HASH" ] || RESET_DEVS_PASSWORD=1
  [ "$RESET_PASSWORD$RESET_DEVS_PASSWORD" = "00" ] || confirm_other_accounts
  if [ "$RESET_PASSWORD" -eq 1 ]; then
    ask_password ADMIN_HASH "Set a NEW admin password (the bots' web pages log in as admin / this password): "
    ADMIN_DISABLED=false
    new_passwords="admin"
  fi
  if [ "$RESET_DEVS_PASSWORD" -eq 1 ]; then
    ask_password DEVS_HASH "Set the devs' password (the bot's devs type it, with the user name devs, before they sign in with Discord): "
    DEVS_DISABLED=false
    new_passwords="${new_passwords:+$new_passwords, }devs"
  fi
fi

# ── Build before anything stops ───────────────────────────────────────────────
# Compose prefers a variable of the shell to .env, so one left there must not differ from the answers.
export HOST_DATA_DIR TZ="$TZ_VAL"
if [ "$WEB" -eq 1 ]; then export AUTHELIA_HOST COOKIE_DOMAIN ACME_EMAIL BOT_DOMAIN_BASE ACCESS_POLICY; fi
BUILD_COMMIT="$(git -c safe.directory='*' rev-parse HEAD 2>/dev/null || true)"; export BUILD_COMMIT
if [ -n "$web_containers$local_containers" ]; then
  install=again; left_as="The present stack was left as it is."
else
  install=first; left_as="The manager was not started."
fi
if [ -n "$other_containers" ]; then
  info "Preparing the new stack. The present one is not touched until the new one is ready."
else
  info "Preparing the manager's image (a build can take a few minutes) ..."
fi
docker compose -f "$COMPOSE_FILE" build || die "docker compose build failed. $left_as"
. ./image-check.sh
whole_image "$COMPOSE_FILE" "$install" || die "image-check.sh is missing or damaged, so the manager's image was not checked. $left_as Put the file back with:  git checkout -- image-check.sh  and re-run."
if [ -n "$other_containers" ] && [ "$WEB" -eq 1 ]; then
  docker compose -f "$COMPOSE_FILE" pull -q caddy authelia || die "Could not download Caddy and Authelia. The present stack was left as it is."
fi

# ── Changes ───────────────────────────────────────────────────────────────────
lane_check

mkdir -p "$HOST_DATA_DIR" || die "Could not create $HOST_DATA_DIR."
# Own the bind root only (NOT -R): the manager fixes per-bot subtree ownership itself,
# and a recursive chown on a re-run would steal a service-owned dir (e.g. Postgres uid 999).
chown "$PUID:$PGID" "$HOST_DATA_DIR" || die "Could not chown $HOST_DATA_DIR to $PUID:$PGID."
ok "Data dir ready: $HOST_DATA_DIR (root owned $PUID:$PGID; per-bot files chowned at deploy)"

setup_firewall

if [ "$WEB" -eq 1 ]; then
  warn "Contabo's EXTERNAL firewall (web panel) is separate from this host. If enabled, open inbound 80 + 443 there too, or no certificate can be issued."

  mkdir -p "$SECRETS_DIR"; chmod 700 "$SECRETS_DIR" 2>/dev/null || true
  for name in $SECRET_NAMES; do
    f="$SECRETS_DIR/$name"
    if [ ! -s "$f" ]; then
      info "Generating $name ..."
      gen_secret > "$f"
    fi
    chmod 600 "$f" 2>/dev/null || true
    [ -s "$f" ] || die "Secret $name is empty - generation failed. Try: docker run --rm $AUTHELIA_IMAGE authelia crypto rand --length 64 --charset alphanumeric"
  done
  ok "Authelia secrets present and non-empty (3)."
fi

if [ -n "$new_passwords" ]; then
  write_accounts || die "Could not write $USERS_DB, so both passwords stay as they were."
  ok "Wrote $USERS_DB (new password for: $new_passwords)"
  restart_authelia
elif [ "$WEB" -eq 1 ]; then
  ok "The admin's and the devs' passwords are already configured (--reset-password and --reset-devs-password change them)."
fi

# Keep the locally-written password hashes from blocking future `git pull` updates.
git -c safe.directory='*' update-index --skip-worktree authelia/users_database.yml 2>/dev/null || true

if [ "$WEB" -eq 1 ] && [ -n "$prev_cookie_domain" ] && [ "$prev_cookie_domain" != "$COOKIE_DOMAIN" ]; then
  warn "Cookie domain changed ($prev_cookie_domain -> $COOKIE_DOMAIN): existing logins are invalidated and Caddy issues fresh certificates for the new hostnames. Old certs stay cached in the caddy_data volume (harmless)."
fi

if [ -n "$other_containers" ]; then
  info "Stopping the present stack (the bots keep running) ..."
  # rm and not down: down also removes the networks, and a stopped bot needs them at its next start.
  # The web stack's file does not load without these four, which a hand-made .env can lack; rm uses no value of them.
  AUTHELIA_HOST=unused COOKIE_DOMAIN=unused ACME_EMAIL=unused BOT_DOMAIN_BASE=unused docker compose -f "$OTHER_COMPOSE" rm -s -f || die "The present stack could not be taken down, so the new one was not started. Re-run this script."
  left="$(containers_of "$(project_of "$OTHER_COMPOSE")")" || die "Docker did not say whether the present stack is gone, so the new one was not started. Re-run this script."
  [ -z "$left" ] || die "Containers of the present stack are left ($(xargs <<<"$left")), so the new one was not started. Re-run this script."
fi
write_env

# ── Deploy ────────────────────────────────────────────────────────────────────
info "Starting the stack ..."
deploy_started_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
docker compose -f "$COMPOSE_FILE" up -d || die "docker compose up failed, so the manager may not be running. Fix the error above and re-run this script."

info "Waiting for containers to settle ..."
sleep 6
docker compose -f "$COMPOSE_FILE" ps || true

if [ "$WEB" -eq 0 ]; then
  check_services
  cat <<EOF

${c_grn}${c_bold}Done.${c_off}

  Open the manager: ssh to this server, then \`cd $SCRIPT_DIR && sudo ./dbm.sh\`
  Bots' web pages : none on the internet. A bot's page answers only on this server itself (127.0.0.1).

  Reminders:
EOF
  if [ -n "$other_containers" ]; then
    say "    - A bot installed earlier shows its old web address, which no longer opens, until its next Update or Build."
    say "    - This script closed no port. If nothing else on this server uses 80 and 443, close them:"
    say "      sudo ufw delete allow 80/tcp; sudo ufw delete allow 443/tcp; sudo ufw delete allow 443/udp"
  fi
  say "    - Reconfigure any time (including adding web pages): sudo ./setup.sh"
  exit 0
fi

check_certificate

# ── Admin TOTP device (registered server-side - no email round-trip) ─────────
# Authelia gates in-UI device registration behind an emailed one-time code and this
# stack has no SMTP, so the device is written straight into Authelia's storage and
# the QR printed here instead. The CLI runs inside the container, which already
# carries X_AUTHELIA_CONFIG + the filter env, so no flags are needed. generate
# wraps the URI in single quotes, hence the quote-excluding grep.
totp_uri=""
if [ "$ACCESS_POLICY" = "two_factor" ]; then
  info "Provisioning the admin TOTP device ..."
  totp_force_pending=$RESET_MFA
  for _ in $(seq 1 6); do
    if [ "$totp_force_pending" -eq 1 ]; then
      # Force exactly once: if the write lands but parsing fails, the retries below
      # must recover the SAME device via export, never mint another one.
      totp_force_pending=0
      totp_uri="$(docker exec authelia authelia storage user totp generate admin --force 2>/dev/null | grep -oE "otpauth://[^[:space:]']+" | head -n1)"
    else
      totp_uri="$(docker exec authelia authelia storage user totp export uri 2>/dev/null | grep -oE "otpauth://[^[:space:]']+" | grep -E '(:|%3A)admin\?' | head -n1)"
      [ -n "$totp_uri" ] && break
      totp_uri="$(docker exec authelia authelia storage user totp generate admin 2>/dev/null | grep -oE "otpauth://[^[:space:]']+" | head -n1)"
    fi
    [ -n "$totp_uri" ] && break
    sleep 5
  done
  if [ -n "$totp_uri" ]; then
    totp_secret="$(printf '%s' "$totp_uri" | sed -n 's/.*[?&]secret=\([^&]*\).*/\1/p')"
    if ! command -v qrencode >/dev/null 2>&1; then
      apt-get -qq update >/dev/null 2>&1 || true
      apt-get install -y -qq -o DPkg::Lock::Timeout=60 qrencode >/dev/null 2>&1 || true
    fi
    say ""
    if command -v qrencode >/dev/null 2>&1; then
      info "Scan this with your authenticator app (Google Authenticator, Aegis, ...):"
      printf '%s' "$totp_uri" | qrencode -t ANSIUTF8 || true
      say "  Can't scan? Add it manually with this secret: ${totp_secret:-$totp_uri}"
    else
      info "Add this to your authenticator app (manual entry; qrencode was unavailable for a QR):"
      say "  Account: admin    Secret: ${totp_secret:-$totp_uri}"
    fi
    ok "TOTP device registered for 'admin'. Re-run this script to re-show it; --reset-mfa for a new device."
  else
    totp_err="$(docker exec authelia authelia storage user totp export uri 2>&1 >/dev/null | tail -n2)"
    warn "Could not register the TOTP device automatically${totp_err:+ ($totp_err)}. Re-run this script once the stack is healthy, or register it in Authelia's login page (the code Authelia 'emails' lands in: docker exec authelia cat /data/notification.txt)."
  fi
fi

check_services caddy authelia

if [ "$ACCESS_POLICY" = "two_factor" ]; then
  login_line="admin  +  your password  +  the 6-digit code from your authenticator"
  if [ -n "$totp_uri" ]; then
    mfa_line="                (TOTP QR printed above - re-show: sudo ./setup.sh; new device: --reset-mfa)"
  else
    mfa_line="                (TOTP not provisioned yet - re-run sudo ./setup.sh once the stack is healthy)"
  fi
else
  login_line="admin  +  your password"
  mfa_line="                (MFA is OFF: password-only login. Re-run sudo ./setup.sh to turn it on.)"
fi

cat <<EOF

${c_grn}${c_bold}Done.${c_off}

  Open the manager: ssh to this server, then \`cd $SCRIPT_DIR && sudo ./dbm.sh\`
  Bots' web pages : https://<bot name>.$BOT_DOMAIN_BASE
  Their login     : $login_line
$mfa_line

  Reminders:
    - If TLS fails: open inbound 80 + 443 in Contabo's external firewall panel (separate from this host).
EOF
if [ "$domain_choice" = "2" ]; then
  say "    - One DNS A record covers the login page and every bot: *.$BOT_DOMAIN_BASE -> this server. No apex *. record."
  [ -z "$dev_record" ] || say "    - If only $dev_name keeps failing, the bots' dev sites need a second A record: $dev_record -> this server."
fi
say "    - Reconfigure any time (including switching domain mode, or turning web pages off): sudo ./setup.sh"
if [ -n "$other_containers" ]; then say "    - A bot installed earlier gets its web address at its next Update or Build."; fi
