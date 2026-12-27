# Discord Bot Manager

> **WORK IN PROGRESS** -- under active development and NOT production-ready. APIs, configuration, file structure, and behavior may change without notice.

A Docker-based platform for deploying and managing multiple Discord bots from any GitHub repository or Docker image. It runs as a Yundera/CasaOS app, or **standalone** on a plain Windows or Linux machine with Docker. Bots are organized as **sources** (a repo or image) and **instances** (a deployed bot built from a source).

It auto-detects how it is running: `casaos` when a CasaOS host is present, otherwise `docker` (standalone). Set `DEPLOYMENT_MODE=docker` to force standalone.

---

## Install & run

First, clone the repository -- every scenario below runs from inside it:

```bash
git clone https://github.com/krizcold/docker-discord-bot-manager.git
cd docker-discord-bot-manager
```

(The compose files build the manager image from this source. To skip the local build, edit the compose file to use the prebuilt image instead - the `image:` line is commented next to `build: .`.)

| Scenario | Section |
|----------|---------|
| Windows desktop | **Standalone on Windows** |
| Local Linux machine | **Standalone on Linux** |
| Linux server (VPS / Contabo), with or without public web pages | **Server on Linux** |
| Working on the manager's own code | **Development** |

<details>
<summary><b>Standalone on Windows (Docker Desktop)</b></summary>

The manager runs as a container under Docker Desktop and manages your bots as sibling containers. It has no web page and publishes no port: you open it with `.\dbm.ps1`, which runs its terminal application inside the container. Bots' web UIs bind to `127.0.0.1` with no login - keep it on your own machine.

**Prerequisites:** Docker Desktop installed and running in **Linux-container mode**.

1. Pick a host folder for data (e.g. `C:\dbm\data`) and set it, **using forward slashes**:
   ```powershell
   $env:HOST_DATA_DIR = "C:/dbm/data"
   ```
2. Start it:
   ```powershell
   $env:BUILD_COMMIT = (git rev-parse HEAD)
   docker compose -f docker-compose.standalone.yml up -d --build
   ```
3. Open the manager and install a bot (I Install: add a repo URL or Docker image, set env and config, then install):
   ```powershell
   .\dbm.ps1
   ```

`HOST_DATA_DIR` must be set: the host Docker daemon resolves a bot's bind-mounts as **host** paths, so the manager rewrites them to live under this shared folder. It must be an absolute host path that matches the data bind in the compose file.

> **Test status:** verified end-to-end on Windows Docker Desktop with a real multi-service bot (install, build, deploy, web-UI login, env edits, update).

</details>

<details>
<summary><b>Standalone on Linux</b></summary>

The same `/var/run/docker.sock` mount works as on Windows. Unlike Docker Desktop, Linux enforces real file ownership, so create the data dir owned by the bots' UID (`1000`) first; the manager also chowns the files it delivers, but the bind root should exist with the right owner.

**Prerequisites:** rootful Docker Engine + the Compose plugin.

1. Create the data folder and start:
   ```bash
   export HOST_DATA_DIR=/opt/dbm/data
   sudo mkdir -p "$HOST_DATA_DIR" && sudo chown 1000:1000 "$HOST_DATA_DIR"
   BUILD_COMMIT=$(git rev-parse HEAD) docker compose -f docker-compose.standalone.yml up -d --build
   ```
2. Open the manager with `./dbm.sh` (from another machine: `ssh` to this one first). For bots' web pages on a public address, see **Server on Linux** below.

</details>

<details>
<summary><b>Server on Linux -- Contabo</b></summary>

Runs the manager on a VPS. `setup.sh` first asks whether the bots get public web pages. Answer `n` when your bots need none: the server then runs the manager alone, opens no web port, and needs no domain, email or password. The rest of this section describes `y`, with the bots' web pages behind **Caddy** (automatic TLS) + **Authelia** (login + TOTP/WebAuthn MFA). The manager mounts the Docker socket (root-equivalent) and has no web page or public address: you open it with `ssh` to the server, then `sudo ./dbm.sh` in the clone. Only Caddy listens on 80/443, and every bot page passes an Authelia login (MFA by default; a setup.sh prompt can switch to password-only for prototyping). TLS works **without a domain** via sslip.io, or with your own domain.

### Semi-automated setup (recommended)

**Before you start - provider firewall.** setup.sh configures the on-box firewall (ufw) for you, but it cannot touch your hosting provider's external firewall (Contabo control panel, cloud security groups, etc.). If your VPS has one, add these inbound accept rules first (without web pages, only the SSH rule):

| Rule | Protocol | Port | Source |
|---|---|---|---|
| SSH | TCP | 22 (or your custom SSH port) | Any |
| HTTP | TCP | 80 | Any |
| HTTPS | TCP | 443 | Any |
| HTTP/3 (optional) | UDP | 443 | Any |

Add the SSH rule **before** applying the firewall to the VPS, or you will lock yourself out (SSH is also how you open the manager). 80/443 must stay open to the world: 80 serves the Let's Encrypt challenge, and nothing answers on either port except Caddy, with everything behind it gated by the Authelia login. If the panel has IPv6 sources, mirror the same rules for `::/0`.

```bash
sudo apt-get update && sudo apt-get install -y git   # fresh Ubuntu server images ship without git
git clone https://github.com/krizcold/docker-discord-bot-manager.git
cd docker-discord-bot-manager
sudo ./setup.sh
```

A real `git clone` (not a ZIP download) is required: the manager's self-update pulls this checkout.

Its first question is `Should this server have web pages for its bots?` (Enter accepts yes on a new server). With `n` the only other question is the **data directory**. With `y` it asks for the **data directory** (Enter accepts `/opt/dbm/data`), **sslip.io or your own domain**, a **contact email**, **whether login requires MFA** (default yes; `n` = password-only, handy for prototyping), your **admin password**, and the **devs' password** (each typed twice). It does the rest itself: it installs Docker if missing, opens the firewall (detecting your SSH port first so enabling it cannot lock you out), **generates the Authelia secrets and the argon2 password hashes**, writes `users_database.yml` when you set a password (a running Authelia is restarted right after, so the password takes effect), writes `.env`, starts the stack, and registers the admin TOTP device server-side, printing its QR code at the end (see **First login** below). It prints "Done." only after the manager answered and Caddy and Authelia stayed up; otherwise it names what does not work and exits with an error. Re-run it any time to reconfigure (including turning web pages on or off, switching sslip.io <-> a domain, or `--reset-password` / `--reset-devs-password` / `--reset-mfa`).

**DNS for your own domain:** add one A record, `*.dbot.<your-domain>`, that points at the server; it covers the login page and every bot. The bots' dev sites have names like `check.dev.dbot.<your-domain>`. If setup.sh keeps warning that it could not confirm that name, and only that one, add a second A record, `*.dev.dbot.<your-domain>`, to the same address. sslip.io needs no record.

**The two accounts:** `admin` is yours and opens every page behind the login. `devs` is shared by the people who develop your bots: it opens only addresses under `dev.<base>`, with the password alone, and is refused at a bot's ordinary address. A re-run keeps both passwords and asks for the devs' password when the server has no `devs` account yet. When a dev leaves, run `sudo ./setup.sh --reset-devs-password` and give the new password to the others; the admin password stays. A login ends after 1 hour without activity and after 8 hours in all.

**Other accounts** in `authelia/users_database.yml` are removed when a password is set. setup.sh lists them and asks first; Enter stops and leaves the file as it is. To keep one, copy its lines before you answer `y`, put them back under `users:` afterwards, and run `sudo docker compose -f docker-compose.remote.yml restart authelia`.

**Turning web pages on or off:** re-run `sudo ./setup.sh` and give the other answer. It builds the new stack first, then stops the manager's containers and starts the other set. The bots keep running, and the data, the certificates, both passwords and the authenticator stay. Other sites that use the web stack's network are listed first, and nothing is taken down until you confirm. A bot's web address changes at its next Update or Build.

**The data directory** cannot be changed by answering another folder: while the present one holds data, setup.sh stops and prints the commands that move it.

**Opening the manager:** setup.sh ends with the command: `ssh` to the server, then `cd <the clone> && sudo ./dbm.sh`. `dbm.sh` runs `docker exec`, so it needs root (hence `sudo`) or a user in the `docker` group; setup.sh adds no user to that group. There is no manager address in a browser.

**First login to a bot's page:** setup.sh registers your authenticator (TOTP) device automatically and prints its QR code at the end of the run - scan it with any authenticator app (Google Authenticator, Aegis, ...). Then open a bot's page at `https://<bot name>.dbot.<your-domain>` and sign in as **`admin`** with the password you set plus the current 6-digit code. Lost the QR? Re-run `sudo ./setup.sh` (it re-shows it). Lost the phone? `sudo ./setup.sh --reset-mfa` registers a fresh device; `--reset-password` does the same for the password. If you answered `n` to the MFA question, login is just `admin` + password (no QR is printed) - re-run setup.sh any time to switch.

> **Live-validated on a real VPS** (Contabo, Ubuntu 24.04, own-domain mode): TLS issuance, Authelia login with the terminal TOTP QR, bot installs on bare Linux, per-bot subdomains, and self-update. sslip.io mode remains config-reviewed only.
>
> **sslip.io caveat:** it is a Public-Suffix-List *candidate*; if it ever lands on the PSL, browsers + Authelia reject the session cookie. **Use a real domain for anything you intend to keep.**

### Fully manual setup (advanced)

You do **not** need any of this if you ran `setup.sh` above - these are the equivalent steps, by hand (one difference: setup.sh registers the TOTP device server-side and prints a QR, while this path enrolls it in the web UI via the notification.txt link) (sslip.io example for VPS IP `203.0.113.5`):

1. **Host prep:** create the data dir owned by the bot UID (`1000`) and private to it (it holds bot tokens and database dumps), and open inbound TCP **80** and **443** (Contabo's external firewall too, if enabled; don't publish the manager or Authelia ports). Allow SSH **before** enabling the firewall so you are not locked out:
   ```bash
   sudo mkdir -p /opt/dbm/data && sudo chown 1000:1000 /opt/dbm/data && sudo chmod 700 /opt/dbm/data
   sudo ufw allow OpenSSH                      # or: sudo ufw allow <your-ssh-port>/tcp
   sudo ufw allow 80,443/tcp && sudo ufw allow 443/udp
   sudo ufw enable
   ```
2. **Authelia secrets** (`crypto rand` prints `Random Value: <string>`; the pipe keeps just the value):
   ```bash
   mkdir -p ./authelia/secrets
   for f in JWT_SECRET SESSION_SECRET STORAGE_ENCRYPTION_KEY; do \
     docker run --rm authelia/authelia:4.39.20 authelia crypto rand --length 64 --charset alphanumeric \
     | sed -n 's/^Random Value: //p' | tr -d '\n' > ./authelia/secrets/$f; done
   chmod 700 ./authelia/secrets && chmod 600 ./authelia/secrets/*
   ```
3. **Admin and devs' passwords** -> generate an argon2id hash for each (run the command twice), then edit `authelia/users_database.yml`: replace the `$argon2id$...REPLACE...` placeholder on the `password:` line with the admin's hash, and set a real `email:` (kept for future SMTP; the MFA-enrollment link is read from a file in step 5):
   ```bash
   docker run --rm -it authelia/authelia:4.39.20 authelia crypto hash generate argon2
   ```
   Then add the devs' account under `admin`, in the group `devs` alone:
   ```yaml
     devs:
       disabled: false
       displayname: 'Devs'
       password: '<the devs hash>'
       email: 'you@example.com'
       groups:
         - 'devs'
   ```
4. **Create a file named `.env`** in the same folder as `docker-compose.remote.yml` (Compose auto-loads it; a different name needs `--env-file`):
   ```env
   HOST_DATA_DIR=/opt/dbm/data
   AUTHELIA_HOST=auth.dbot.203-0-113-5.sslip.io
   COOKIE_DOMAIN=dbot.203-0-113-5.sslip.io
   ACME_EMAIL=you@example.com
   TZ=Europe/Madrid
   BOT_DOMAIN_BASE=dbot.203-0-113-5.sslip.io   # per-bot HTTPS hosts (<name>.<base>); Authelia's rules cover them
   ```
   **Critical:** `AUTHELIA_HOST` and the bot hosts MUST be subdomains of `COOKIE_DOMAIN` - note the **dots** (`auth.dbot.203-0-113-5.sslip.io`, NOT `auth-dbot-203-0-113-5...`). A label glued on with a hyphen makes them *siblings* of `COOKIE_DOMAIN`, so the browser won't share the Authelia session cookie and login loops forever. (sslip.io maps any `<labels>.203-0-113-5.sslip.io` to `203.0.113.5`.) `BOT_DOMAIN_BASE` is required here: Authelia lets through only hosts under it. `AUTHELIA_HOST`, `COOKIE_DOMAIN` and `ACME_EMAIL` are required too; `docker compose` refuses the file while one of the four is missing or empty, and names it.
   For a real domain: `AUTHELIA_HOST=auth.dbot.example.com`, `COOKIE_DOMAIN=dbot.example.com`, `BOT_DOMAIN_BASE=dbot.example.com`, and a wildcard A record `*.dbot.example.com` at the VPS for the auth portal and every bot. Then look up `check.dev.dbot.example.com`, a name like those of the bots' dev sites: if it does not resolve to the VPS while `auth.dbot.example.com` does, add a second A record, `*.dev.dbot.example.com`. The whole system lives under the dedicated `dbot.` sub-level, so `example.com`, all its other subdomains, AND the session cookie stay entirely separate from the rest of your domain (`manager`, `auth` and `dev` are reserved bot names so a bot can never shadow them). You do not edit `authelia/configuration.yml` - it reads these from the env. Caddy issues a **separate** certificate per hostname on demand; there is no wildcard certificate (that would need a DNS-01 challenge, which this stack does not set up), so each bot subdomain triggers its own Let's Encrypt issuance.
5. **Run**, open the manager, and enroll MFA:
   ```bash
   BUILD_COMMIT=$(git rev-parse HEAD) docker compose -f docker-compose.remote.yml up -d
   ./dbm.sh   # the manager's terminal application
   # after a bot with a web UI is installed: browse https://<bot name>.$BOT_DOMAIN_BASE -> log in -> enroll TOTP/WebAuthn.
   # no SMTP, so read the enrollment link from:
   docker exec authelia cat /data/notification.txt
   ```

With `BOT_DOMAIN_BASE` set, a bot's web UI is published at `https://<bot-name>.<BOT_DOMAIN_BASE>` with its own cert (so Discord-OAuth bots work without a domain); the bot screen's **Web page** field shows that URL. By default each bot vhost sits behind the Authelia MFA login; a bot whose main web service ships its own auth gateway (e.g. AppShield) is detected automatically and left to protect itself. Override per bot with the bot screen's **W Web login** (Auto / Managed / Public) or `dbm bots web-auth <id> <auto|managed|public>`; the change applies on the bot's next Update or Build.

**Prefer no public surface?** Answer `n` to the first question of `setup.sh` (it runs `docker-compose.standalone.yml`: no Caddy, no Authelia, bots' web UIs on `127.0.0.1`), open the manager with `ssh` and `sudo ./dbm.sh`, and reach a bot's page over a tunnel or VPN:
- **Tailscale**: `tailscale up` on the VPS + your devices, optionally with a real `*.ts.net` cert via `tailscale serve`. No open ports, no domain.
- **SSH tunnel:** `ssh -N -L 8080:127.0.0.1:<the bot's host port> user@vps` and open <http://localhost:8080>.

</details>

<details>
<summary><b>Development (run from source)</b></summary>

For working on the manager's own code - **not a production install**.

On Windows, run the manager from the standalone compose (**Standalone on Windows**) and rebuild it after each change: a native run needs a Unix socket file, which Windows does not give Node.

On Linux, a native run works with `MANAGER_SOCKET` naming a socket path in a folder you own, set in both shells:

```bash
npm install
mkdir -p /tmp/dbm

# Native run in standalone docker mode (fast edit loop):
MANAGER_SOCKET=/tmp/dbm/manager.sock DEPLOYMENT_MODE=docker DATA_DIR=.localrun/data npm run dev

npm run build   # tsc compile
npm start       # run the compiled output

# In a second shell, the terminal application against it:
MANAGER_SOCKET=/tmp/dbm/manager.sock DBM_LOCAL=1 ./dbm.sh
```

In a native run `HOST_DATA_DIR` auto-resolves from `DATA_DIR`, so bind-mounts line up without extra config.

</details>

---

## Updating the manager

On Yundera/CasaOS the platform updates the manager. On a standalone (Windows or Linux) install you update it yourself - two ways, both of which `git pull` the latest code and rebuild + recreate the stack:

- **From the terminal application** (standalone docker mode): the Manager screen (M on the bot list) shows the commit the running image was built from (cached for 60s) and offers **U Update manager** when the repo is behind its upstream or the running build is behind the checkout (it then reads "build behind the checkout", as after a `git pull` by hand with no rebuild). It shows the pull + build; when nothing was pulled and the rebuilt image is unchanged it reports already up to date without restarting, otherwise it recreates the manager and checks that the restart took effect. The recreate closes the terminal application, which runs inside the manager's container (`./dbm.sh`, `.\dbm.ps1`): open it again and press M to see the outcome and the new version. (Not offered on Yundera, where the platform handles updates. On Windows the rebuild always works; if the auto-restart can't launch, the screen gives the one-line command to finish it.)
- **From the command line**, run from the cloned repo root:
  ```bash
  sudo ./update.sh          # Linux
  ```
  ```powershell
  ./update.ps1              # Windows (set $env:HOST_DATA_DIR first for the standalone stack)
  ```

Both keep your local password hashes and `.env` and recreate the whole stack (the manager image is rebuilt; Caddy/Authelia are pinned images that `compose up -d` recreates only when their image or compose config changed, or once when another version of compose made them). Both pick the remote stack when `.env` holds `AUTHELIA_HOST`, else the standalone stack. When Authelia's `configuration.yml` or `users_database.yml` changed after Authelia started, in this update, an earlier one that failed, or by hand, the update also restarts Authelia so the new settings apply; that restart logs everyone out. Managed bots are separate compose projects, so they keep running.

---

## How bots are reached

When a bot exposes a web UI, the manager publishes it on a host port (auto-assigned from `20000-29999`, override with `BOT_HOST_PORT_BASE`/`BOT_HOST_PORT_RANGE`) and shows its address in the bot screen's **Web page** field. Ports bind to `127.0.0.1` by default - a published port bypasses host firewalls, so this avoids exposing bots on a server; set `BOT_PORT_BIND=0.0.0.0` for trusted-LAN access. In a containerized manager these settings take effect only when added to the manager service's `environment:` block in the compose file (the shipped composes do not forward them, and a value only in `.env` is not passed in). On a server with the remote stack, bots are instead reached via their HTTPS subdomain (see **Server on Linux**).

### Bot web-UI access

A bot never authenticates its own web UI. Authentication lives at the deployment boundary - a gateway in front of the bot, or a localhost-only bind - so the bot's web address just opens the app that the boundary already protects. Where that boundary is depends on how the manager is running:

| Deployment | Boundary | What the bot's web address opens |
|---|---|---|
| Yundera (managed or standalone) | AppShield login form - user `admin`, your platform default app password | The internet-facing HTTPS app, behind the gateway's login (session cookie) |
| Linux server (managed, remote stack) | The bundled Caddy + Authelia (SSO + optional MFA, default on) | The bot's HTTPS subdomain behind the Authelia login |
| Docker mode with `BOT_PORT_BIND` off loopback and no `BOT_DOMAIN_BASE` | The gateway the bot's compose ships (kept, not stripped): its login is the bot's `WEBUI_PASSWORD`, else `APP_DEFAULT_PASSWORD`; with neither set the web UI is not published (the fallback `casaos` is public) and the log says to set `WEBUI_PASSWORD` or `APP_DEFAULT_PASSWORD`, then rebuild the bot (a start or restart does not publish it). A bot that ships none has no login, and its port is open to every host that can reach the bind | The bot's host port on the bound interface |
| Windows / Linux standalone | Localhost bind (`127.0.0.1`) - no gateway | The bot's local host port on your own machine |

On Yundera the bot is its own CasaOS app, published at `https://<name>-<APP_DOMAIN>`. Its web UI is guarded by Yundera's [AppShield](https://github.com/Yundera/AppShield) gateway (image `ghcr.io/yundera/appshield`) in credentials mode: the gateway serves its own login form (user `admin`, password `$APP_DEFAULT_PASSWORD` - the platform default app password) and keeps you signed in with a session cookie that persists across restarts. Nothing else to configure. AppShield does not terminate TLS - Yundera fronts it with HTTPS.

### How the manager is reached

The manager has no web page. Its network port (`PORT`, 8080, published on no host port) answers only the bots' six hooks (`GET /api/bots/:id/updates`, `GET /api/bots/:id/update-status`, `POST /api/bots/:id/webui-ready`, `POST /api/bots/:id/status`, `POST /api/bots/:id/request-update`, `POST /api/bots/:id/schema-backup`), each with the bot's own `X-Bot-Token`; every other path answers 404. The bots reach it over the Docker networks at `BOT_MANAGER_INTERNAL_URL`.

The rest of the API is on the manager's local socket, at `MANAGER_SOCKET` (the image sets `/run/dbm/manager.sock`). The manager sets the socket's mode to 0600, gives it to `MANAGER_SOCKET_OWNER` (`<uid>:<gid>`) when that is set, and tries again every 30 seconds while it cannot open it. A process that can open the socket file has the whole API. `dbm` reaches the manager only over this socket, so it runs inside the manager's container: `./dbm.sh` (Linux) and `.\dbm.ps1` (Windows) run it there with `docker exec`.

| Deployment | How you open the manager |
|---|---|
| Windows standalone | `.\dbm.ps1` in the clone |
| Linux standalone | `./dbm.sh` in the clone |
| Linux server without web pages | `ssh` to the server, then `sudo ./dbm.sh` in the clone |
| Linux server (remote stack) | `ssh` to the server, then `sudo ./dbm.sh` in the clone |
| Yundera | the manager's CasaOS tile: the terminal application behind the AppShield login |

The Yundera compose has a third service, `discordbotmanagerterminal`: ttyd on the manager's image, which serves the `dbm` terminal frame to one browser tab at a time. It runs as 1000:1000 with a read-only file system and no capabilities, mounts only the socket's volume (read-only), has no Docker socket, and is on an internal network (`discordbotmanager_terminal`) that only AppShield shares. AppShield's `BACKEND_HOST` is `discordbotmanagerterminal`, so the app's address opens the terminal frame behind AppShield's login. The frame's shell (O on a bot) works there without a Docker socket: the manager asks the Docker daemon for a shell under a pseudo-terminal in the bot's container and relays it over the local socket, so typed text echoes, Ctrl+C works and the shell follows the window's size. `ALLOWED_PATHS`, `ALLOWED_EXTENSIONS` and `ALLOW_HASH_CONTENT_PATHS` stay unset on the manager's AppShield: ttyd accepts any path that starts with `/ws`, so such a path let through without the login would be a terminal without a login.

The bot's Discord-OAuth member page (`/guild`, its login routes `/auth`, and its own files under `/assets/`) is **public**: those paths bypass the admin gateway (AppShield's `ALLOWED_PATHS = /guild,/auth,/assets`). The bot refuses a raw path holding an encoded slash, backslash, "?", "#", unreserved or control character, a literal backslash or "#", a doubled slash or a dot segment, and its admin catch-all serves the admin page only at a plain path. That is the separate member-facing Discord login for the bot's own users, not the admin gate.

Bots whose compose feeds `$WEBUI_USER` / `$WEBUI_PASSWORD` into their gateway expose both in the **Env** editor. They set the login on Yundera, on a bot whose Auth is Public, and in Docker mode with `BOT_PORT_BIND` off loopback and no `BOT_DOMAIN_BASE`; otherwise Docker mode removes the gateway, and when only the gateway takes the login the two rows show as not used (a stored value stays editable). To keep the gateway, set Auth to Public: with W Web login on the bot screen when the bot has a public URL, else with `dbm bots web-auth <id> public`. A config file bound only into that gateway is not offered and not delivered. Credential edits apply on the bot's next start (no rebuild needed). On a start or restart a blank keeps the current login; at install or rebuild a blank leaves the gateway without a login.

---

<details>
<summary><b>Features</b></summary>

- **Universal bot importer** - detects language, package manager, entry point, services, and env vars; generates a Dockerfile + Compose when the repo ships none.
- **Multi-language** - Node.js (npm/yarn/pnpm/bun), Python (pip/poetry/uv/pipenv/setuptools), Go, Java/Kotlin (Maven/Gradle/prebuilt JAR), Rust, C# (.NET).
- **Source / instance model** - one cloned source backs many instances.
- **Guided config builder** - a validated form over a bot's config file with live two-way Form/Raw sync (raw editor fallback).
- **Multi-service stacks** - auto-wires PostgreSQL/MongoDB/MariaDB/Redis + Lavalink; status-page sidecar for port-less bots (CasaOS).
- **Environment management** - encrypted env storage + an in-UI editor + a reusable Credentials Vault.
- **Per-bot Console & Files** - interactive shell + a file browser/editor.
- **`dbm` console** - the terminal application and a CLI over the manager's local socket, covering the whole API (run it with `--help` for its commands; in the container it is `/app/dist/cli/dbm.js`).
- **Live logs**, **non-blocking lifecycle** (start/stop/restart/update/delete) with WebSocket status, and **opt-in auto-updates**.
- **CasaOS / PCS integration** and **standalone Docker** (this README).

</details>

<details>
<summary><b>Architecture</b></summary>

```
docker-discord-bot-manager/
├── src/
│   ├── index.ts          # Entry point
│   ├── types/            # TypeScript types
│   ├── detection/        # Language / framework / service detection
│   ├── templates/        # Dockerfile + compose generation, processing, variable substitution
│   ├── compose/          # Compose parsing / processing
│   ├── config/           # Guided config builder
│   ├── env/              # Encrypted env storage + detection
│   ├── source/           # Source repository management
│   ├── instance/         # Bot instance management + scheduled updates
│   ├── naming/           # App naming + collision detection
│   ├── git/              # Git operations
│   ├── docker/           # Docker client, container lifecycle, host-port allocation
│   ├── casaos/           # CasaOS / PCS integration + deployment-mode detection
│   ├── discord/          # Discord API (ID validation for guided config)
│   ├── webui/            # Express + WebSocket server: the hook port, the local socket, routes, terminal
│   └── cli/              # dbm: the terminal application and the CLI
├── docker-compose.yml             # CasaOS / Yundera app
├── docker-compose.standalone.yml  # standalone (Windows / Linux)
├── docker-compose.remote.yml      # public server (Caddy + Authelia)
├── authelia/                      # remote-access auth gateway config
└── package.json
```

</details>

<details>
<summary><b>API & WebSocket events</b></summary>

The terminal application is backed by a REST API plus a WebSocket channel at `/ws`, both on the local socket. Endpoints cover sources, instances, environment variables, config files, the credentials vault, per-bot console and file operations, logs, and the manager self-update.

WebSocket events include: `bot:status`, `bot:created`/`updated`/`deleted`, `bot:started`/`stopped`/`restarted`, `bot:pulling`/`built`/`rebuilt`, the matching `*-failed` events, and `manager:*` self-update events.

</details>

<details>
<summary><b>Environment variables</b></summary>

In a containerized manager, only the keys listed in the compose file's `environment:` block reach it; `.env` beside the compose only fills `${VAR}` placeholders. Add any other row below to that block to set it. The shipped composes do not forward `BOT_PORT_BIND`, `BOT_HOST_PORT_BASE`/`BOT_HOST_PORT_RANGE` or `ENV_ENCRYPTION_KEY`. Set `ENV_ENCRYPTION_KEY` only before the first run: setting or changing it on an existing data dir leaves every stored secret undecryptable, and bots refuse to start until the old key is restored or each secret is entered again.

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `8080` | Port of the bots' five hooks (inside the container) |
| `DATA_DIR` | `/data/data` | Base data directory |
| `DEPLOYMENT_MODE` | (auto) | `casaos` or `docker`; forces the mode |
| `HOST_DATA_DIR` | = `DATA_DIR` | Host path the data dir is mounted from (containerized standalone) |
| `BOT_PORT_BIND` | `127.0.0.1` | Interface bots' host ports bind to (`0.0.0.0` for LAN) |
| `BOT_HOST_PORT_BASE` / `BOT_HOST_PORT_RANGE` | `20000` / `10000` | Host-port auto-assign range |
| `BOT_DOMAIN_BASE` | (unset) | Base for per-bot HTTPS subdomains. Remote mode requires it: `docker-compose.remote.yml` does not start without it |
| `ENV_ENCRYPTION_KEY` | (generated) | Key material for the encrypted secret storage; use a long random value if set. When unset, a random key file is generated under the data dir on first run. Set it before the first run only: setting or changing it on an existing data dir leaves every stored secret undecryptable until the old key is restored |
| `NODE_ENV` | `production` | Node environment |
| `MANAGER_SOCKET` | `/run/dbm/manager.sock` | Path of the local socket the manager listens on and `dbm` connects to |
| `MANAGER_SOCKET_OWNER` | (unset) | `<uid>:<gid>` the socket file is given (the Yundera compose sets `1000:1000` for its terminal service) |

Remote mode adds `AUTHELIA_HOST`, `COOKIE_DOMAIN`, `BOT_DOMAIN_BASE`, `ACME_EMAIL` (all four required) and `TZ` (see **Server on Linux**). On Yundera the platform supplies `PUID`/`PGID`/`TZ`/`APP_*`/`REF_*`/`DATA_ROOT`.

</details>

<details>
<summary><b>Bot requirements</b></summary>

Most public Discord bot repos work unmodified. The smoothest path is a repo that already ships a `Dockerfile` or `docker-compose.yml`; otherwise the manager detects the language and generates them. A bot should:

1. Be a Discord bot in a supported language (see Features).
2. Read its secrets (token, API keys) from environment variables or a config file.
3. Declare its dependencies (lock file, `requirements.txt`, `pom.xml`, etc.).

</details>

<details>
<summary><b>Security</b></summary>

- The Docker socket is mounted, which grants the manager full control of the host Docker daemon (root-equivalent). **Never publish the manager's port on the internet.**
- The manager's port answers only the bots' six hooks (updates, request-update, update-status, webui-ready, status, schema-backup), each with the bot's own `X-Bot-Token`, compared in constant time; every other request on it answers 404. The whole API is on the local socket (mode `0600`), reached with `docker exec` into the manager's container (`dbm.sh`, `dbm.ps1`) or, on Yundera, through the terminal service behind AppShield.
- A bot never authenticates its own web UI; authentication lives at the deployment boundary. On Yundera, each bot is its own CasaOS app guarded by its AppShield gateway's login form. On the remote stack, public bot vhosts sit behind Authelia MFA by default - a gateway the bot's compose ships is stripped there (the boundary is the auth, not a per-bot gateway); setting the bot's Auth to Public keeps its own gateway instead. With `BOT_PORT_BIND` off loopback and no `BOT_DOMAIN_BASE`, the shipped gateway is kept too. Standalone binds to `127.0.0.1` with no gateway and no login. See **How bots are reached**.
- Stored secrets - sensitive per-bot env values (tokens, keys, passwords), user config-file bodies, and the credentials vault - are encrypted with AES-256-GCM under a scrypt-derived key (`ENV_ENCRYPTION_KEY` when it reaches the manager process, see **Environment variables**; otherwise a random key file generated under the data dir on first run). Know what this layer does and does not cover: it protects against exposure of the stored files themselves (a leaked vault or storage file alone is useless without the key), but anyone with access to the host or the full data volume can read the key file beside it, and running containers necessarily receive their env in plain form (compose files, `docker inspect`). The real boundary is host access and the deployment's auth layer, same as the bots' unencrypted databases.
- Keep the data dir private to its owner (mode `700`): `setup.sh` creates it that way, and outside CasaOS the manager logs a warning at boot when other local accounts can enter it. The bot composes and docker `.env` files the manager writes there are mode `600`, and fleet database dumps are mode `600` in a mode `700` directory.

</details>

<details>
<summary><b>Future enhancements</b></summary>

- [ ] Grey out OAuth-callback fields in the wizard when no public base is set
- [ ] Resource usage graphs
- [ ] Multiple Docker hosts support
- [ ] Bot templates / presets

</details>

## License

Licensed under the GNU General Public License v3.0 only (GPL-3.0-only). See the [LICENSE](LICENSE) file for the full text.
