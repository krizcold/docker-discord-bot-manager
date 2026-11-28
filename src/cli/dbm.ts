/**
 * dbm - console control for the Discord Bot Manager.
 * A loopback-only HTTP client over the manager's own web-UI API. Every verb maps to
 * an existing route, so the console does exactly what the UI does and nothing more.
 */

import { parseArgs, flagStr } from './args';
import { resolveTarget, Client, LoopbackError } from './client';
import { dispatch } from './commands';
import { fail, EXIT_USAGE } from './output';

const HELP = `dbm - Discord Bot Manager console

Usage: dbm [--port N | --url URL] [--json] <command> [args]

Sources:  sources list | add <url> [--name N] [--branch B] | info <id> | rm <id> | fetch <id> | envs <id> [--scan]
Bots:     bots list | info <id> | create (--source <id>|--image <ref> --name N) | start|restart|build|update <id> [--wait]
          bots stop <id> | delete <id> [--delete-data [--confirm-fleet-data]] [--confirm-promoted] [--no-keep-env] | check-updates <id> | containers <id> | stats <id>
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
Raw:      api <METHOD> <path> [--body JSON]
          events [--filter PREFIX] [--timeout S]
          wait --get <path> --until <expr> [--interval MS] [--timeout S]

Global flags:
  --port N        target 127.0.0.1:N (default: $PORT or 8080; standalone host uses 8090)
  --url URL       loopback URL override (rejected if not 127.0.0.1/::1/localhost)
  DBM_SOCKET      environment: path of the manager's local socket, used when neither --port nor --url is given
  --json          force JSON output (also implied when stdout is not a TTY)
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
    client = new Client(resolveTarget({ url: flagStr(flags, 'url'), port: flagStr(flags, 'port') }));
  } catch (err) {
    if (err instanceof LoopbackError) fail(err.message, EXIT_USAGE);
    throw err;
  }

  if (tui) {
    const { runTui } = await import('./tui/run');
    await runTui(client);
    // An action still waiting on the manager holds its event channel open; quitting does not wait for it.
    process.exit(0);
  }

  await dispatch(client, positionals, flags);
}

main().catch((err) => {
  fail(err instanceof Error ? err.message : String(err));
});
