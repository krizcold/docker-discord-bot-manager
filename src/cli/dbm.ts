/**
 * dbm - console control for the Discord Bot Manager.
 * A client over the manager's local socket. Every verb maps to an existing route of the manager's API.
 */

import { parseArgs } from './args';
import { resolveTarget, Client, SocketError, UsageError } from './client';
import { dispatch } from './commands';
import { fail, EXIT_ERR, EXIT_USAGE } from './output';

const HELP = `dbm - Discord Bot Manager console

Usage: dbm [--json] <command> [args]

Sources:  sources list | add <url> [--name N] [--branch B] | info <id> | rm <id> | fetch <id> | envs <id> [--scan]
Bots:     bots list | info <id> | create (--source <id>|--image <ref> --name N) | start|restart|build|update <id> [--wait]
          bots stop <id> [--with-database] (its database keeps running unless the flag is given)
          bots delete <id> [--delete-data [--confirm-fleet-data]] [--confirm-promoted] [--no-keep-env] | check-updates <id> | containers <id> | stats <id>
          bots backup <id> (a backup of its database now)
          bots logs <id> [--tail N] | build-logs <id> [--follow] | container-logs <id> <name> [--lines N] [--follow]
          bots web-auth <id> <auto|managed|public> | port <id|name>
Env:      env get <id> | set <id> KEY=VAL [KEY=VAL ...] | unset <id> KEY
Config:   config get <id> | set <id> --body '{"files":[...]}'
Settings: settings repos <id> | repo-add <id> <name> <url> [--branch B] [--token-stdin] | repo-remove|repo-refresh <id> <repoId>
          settings repo-set <id> <repoId> [--name N] [--branch B] [--enabled true|false] [--token-stdin | --clear-token]
          settings installed <id> (each installed module and the repository it came from)
          settings credentials <id> | credentials-set <id> <module> --stdin ({"KEY":"value" or null} on stdin) | credentials-clear <id> <module>
          settings keyfiles <id> | keyfile-get <id> <path> | keyfile-put <id> <path> --sha S --stdin (the text on stdin)
          settings backups <id> | backup-restore <id> <name>
          settings backup-download <id> <name> [--wait] | backup-restore-file <id> <name>.tar.gz [--wait]
Vault:    vault list | values | set <key> <value> | update <key> <value> | rm <key>
Manager:  manager version | manager update [--wait] | deployment | health
          manager db-images | manager db-images-set --on|--off [--hour H] (the daily database image update, H 0-23 of the manager's clock)
Terminal: new on | new off (which screen the terminal program opens on from its next start: the new one or the present one)
Raw:      api <METHOD> <path> [--body JSON]
          events [--filter PREFIX] [--timeout S]
          wait --get <path> --until <expr> [--interval MS] [--timeout S]

Global flags:
  MANAGER_SOCKET  environment: path of the manager's local socket (default /run/dbm/manager.sock)
  --new          open the terminal program on its new screen, which shows no bots yet
  --json         force JSON output (also implied when stdout is not a TTY)
  --wait          block on the terminal WebSocket event for async lifecycle verbs
  --timeout S     seconds before --wait / wait / SSE gives up
`;

async function main(): Promise<void> {
  const { positionals, flags } = parseArgs(process.argv.slice(2));

  const tui = positionals.length === 0 && !flags.help && process.stdin.isTTY === true && process.stdout.isTTY === true;

  if (!tui && (flags.help || positionals.length === 0)) {
    process.stdout.write(HELP);
    process.exit(positionals.length === 0 ? EXIT_USAGE : 0);
  }

  let client: Client;
  try {
    client = new Client(resolveTarget(flags));
  } catch (err) {
    if (err instanceof UsageError) fail(err.message, EXIT_USAGE);
    throw err;
  }

  if (tui) {
    const { runTui } = await import('./tui/run');
    await runTui(client, { newScreen: flags.new === true });
    // An action still waiting on the manager holds its event channel open; quitting does not wait for it.
    process.exit(0);
  }

  await dispatch(client, positionals, flags);
}

main().catch((err) => {
  if (err instanceof SocketError) {
    process.stderr.write(`[Error] ${err.message}\n`);
    process.exit(EXIT_ERR);
  }
  fail(err instanceof Error ? err.message : String(err));
});
