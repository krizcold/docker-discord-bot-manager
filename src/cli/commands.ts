/**
 * dbm verb registry. Each verb maps 1:1 onto an existing manager route; the CLI
 * holds no business logic. Uncurated or future routes are reachable via `api`.
 */

import { Client, CliResponse, SocketError } from './client';
import { emit, printJson, fail, table, jsonMode, EXIT_OK, EXIT_ERR, EXIT_TIMEOUT, EXIT_USAGE } from './output';
import { flagStr, flagInt } from './args';
import { keptVolumeText, readKeptVolume } from './keptvolume';
import { waitForEvent, pollUntil, WaitTimeoutError } from './waiter';

interface Ctx {
  client: Client;
  args: string[];
  flags: Record<string, string | boolean>;
}

const DEFAULT_BUILD_WAIT_MS = 30 * 60_000;

function need(ctx: Ctx, idx: number, label: string): string {
  const v = ctx.args[idx];
  if (!v) fail(`missing argument: ${label}`, EXIT_USAGE);
  return v as string;
}

function timeoutMs(ctx: Ctx, fallback: number): number {
  const secs = flagInt(ctx.flags, 'timeout', 0);
  return secs > 0 ? secs * 1000 : fallback;
}

async function simple(ctx: Ctx, method: string, path: string, body?: unknown, human?: (b: unknown) => void): Promise<void> {
  const res = await ctx.client.request(method, path, { body });
  emit(res, ctx.flags, human);
}

// confirmDeleteBot's text for a delete that succeeded; emit calls this for any answer, so
// anything else is printed as JSON and emit's error line follows.
function deleteHuman(body: unknown, keepData: boolean, keepEnv: boolean): void {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (b.success !== true) {
    printJson(body);
    return;
  }
  const dumps = b.dbDumpsKept as { count?: unknown; folder?: unknown } | undefined;
  let msg = !keepData ? 'Bot removed'
    : typeof b.keptDataDir === 'string' && b.keptDataDir ? `Bot removed; its data stays in ${b.keptDataDir}, and a new install does not reuse that folder`
      : 'Bot removed (data preserved)';
  if (dumps && typeof dumps.count === 'number') msg += `; its ${dumps.count} database ${dumps.count === 1 ? 'dump stays' : 'dumps stay'} in the manager's ${String(dumps.folder)} folder`;
  if (!keepEnv) msg += b.envDeleted === true ? '; environment values deleted' : '; deleting the environment values could not be confirmed';
  else if (b.vaulted === true) msg += '; environment values copied to the vault';
  msg += keptVolumeText(readKeptVolume(b.dbVolumeKept), keepEnv);
  if (typeof b.warning === 'string' && b.warning) msg += `. ${b.warning}`;
  process.stdout.write(`${msg}\n`);
}

/**
 * Lifecycle POST. Without --wait it reports that the manager accepted the operation,
 * never that it finished. With --wait it blocks on the terminal WS event of this op.
 */
async function lifecycle(
  ctx: Ctx,
  id: string,
  path: string,
  successTypes: string[],
  failTypes: string[],
): Promise<void> {
  if (!ctx.flags.wait) {
    const res = await ctx.client.request('POST', path);
    const b = res.body as { success?: boolean; message?: string; opId?: string } | null;
    if (res.ok && b && b.success !== false) {
      if (jsonMode(ctx.flags)) printJson({ ...b, accepted: true, finished: false });
      else process.stdout.write(`accepted: ${b.message || 'operation started'}; not finished yet (--wait to block, or dbm bots info ${id})\n`);
      process.exit(EXIT_OK);
    }
    return emit(res, ctx.flags);
  }
  const waitMs = timeoutMs(ctx, DEFAULT_BUILD_WAIT_MS);
  let outcome: Awaited<ReturnType<typeof waitForEvent>>;
  try {
    outcome = await waitForEvent(
      ctx.client,
      { successTypes, failTypes, timeoutMs: waitMs },
      async () => {
        const res = await ctx.client.request('POST', path);
        const b = res.body as { success?: boolean; error?: string; opId?: string } | null;
        if (!res.ok || (b && b.success === false)) throw new Error(b?.error || `HTTP ${res.status}`);
        if (!b || typeof b.opId !== 'string') throw new Error('the manager accepted the request but named no operation id to wait on');
        return b.opId;
      },
    );
  } catch (err) {
    if (err instanceof SocketError) throw err;
    if (err instanceof WaitTimeoutError) {
      fail(`${err.message}; the operation may still be running (dbm bots info ${id})`, EXIT_TIMEOUT);
    }
    return fail(err instanceof Error ? err.message : String(err), EXIT_ERR);
  }
  if (jsonMode(ctx.flags)) printJson({ success: outcome.ok, event: outcome.event });
  else process.stdout.write(`${outcome.event.type}\n`);
  process.exit(outcome.ok ? EXIT_OK : EXIT_ERR);
}

interface ManagerVersionBody { bootId?: string; lastUpdate?: { opId?: string; state?: string; message?: string } | null }

/**
 * Manager self-update. Without --wait it reports only that the manager accepted the
 * update. With --wait it waits for this update's terminal event, or, when the
 * manager restarts, for a new bootId whose lastUpdate judges this update.
 */
export async function managerUpdate(ctx: Ctx, pollMs = 3000): Promise<void> {
  if (!ctx.flags.wait) {
    const res = await ctx.client.request('POST', '/api/manager/update');
    const b = res.body as { success?: boolean; message?: string } | null;
    if (res.ok && b && b.success !== false) {
      if (jsonMode(ctx.flags)) printJson({ ...b, accepted: true, finished: false });
      else process.stdout.write(`accepted: ${b.message || 'manager update started'}; not finished yet (--wait to block, or dbm manager version)\n`);
      process.exit(EXIT_OK);
    }
    return emit(res, ctx.flags);
  }
  const before = await ctx.client.request('GET', '/api/manager/version');
  const bootId = (before.body as ManagerVersionBody | null)?.bootId;
  if (!before.ok || !bootId) fail('could not read the manager version before the update', EXIT_ERR);
  const deadline = Date.now() + timeoutMs(ctx, 15 * 60_000);
  const done = (ok: boolean, type: string, data: { message?: string; error?: string } | null): never => {
    if (jsonMode(ctx.flags)) printJson({ success: ok, event: { type, data } });
    else process.stdout.write(`${type}${data?.message || data?.error ? `: ${data.message || data.error}` : ''}\n`);
    process.exit(ok ? EXIT_OK : EXIT_ERR);
  };
  let opId = '';
  let post: 'none' | 'sent' | 'answered' = 'none';
  const dropped = await new Promise<boolean>((resolve) => {
    const conn = ctx.client.openWs(
      (msg) => {
        const d = msg.data as { opId?: string; state?: string; message?: string; error?: string } | null;
        if (!opId || !d || d.opId !== opId) return;
        if (msg.type === 'manager:update-complete') { conn.close(); done(d.state !== 'failed', msg.type, d); }
        if (msg.type === 'manager:update-failed') { conn.close(); done(false, msg.type, d); }
        if (msg.type === 'manager:update-pending') { conn.close(); resolve(true); }
      },
      () => {
        post = 'sent';
        ctx.client.request('POST', '/api/manager/update').then((res) => {
          post = 'answered';
          const b = res.body as { success?: boolean; error?: string; opId?: string } | null;
          if (!res.ok || !b || b.success === false || typeof b.opId !== 'string') {
            conn.close();
            fail(b?.error || `HTTP ${res.status}`, EXIT_ERR);
          }
          opId = b.opId as string;
        }, (err) => { conn.close(); fail(String(err), EXIT_ERR); });
      },
      (reason) => {
        if (post === 'none') fail(`could not open the event stream (${reason}); no update was started`, EXIT_ERR);
        if (post === 'sent') fail(`the event stream closed (${reason}) before the manager answered, so whether the update started cannot be confirmed (dbm manager version)`, EXIT_ERR);
        resolve(opId !== '');
      },
    );
    setTimeout(() => { conn.close(); resolve(false); }, Math.max(0, deadline - Date.now()));
  });
  if (!dropped) fail('no outcome before the timeout; the update may still be running (dbm manager version)', EXIT_TIMEOUT);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
    let v: ManagerVersionBody | null = null;
    try { v = (await ctx.client.request('GET', '/api/manager/version')).body as ManagerVersionBody | null; } catch { continue; }
    if (!v || !v.bootId) continue;
    const lu = v.lastUpdate;
    if (v.bootId === bootId) {
      if (lu && lu.opId === opId && ['applied', 'noop', 'failed', 'unknown'].includes(lu.state || '')) done(lu.state === 'applied' || lu.state === 'noop', `manager:${lu.state}`, lu);
      continue;
    }
    if (!lu || lu.opId !== opId) {
      return done(false, 'manager:restarted', { error: 'the manager restarted but recorded no outcome for this update, so whether it applied cannot be confirmed' });
    }
    if (lu.state === 'running' || lu.state === 'restarting' || lu.state === 'pending') continue;
    done(lu.state === 'applied', `manager:${lu.state}`, lu);
  }
  fail('the manager did not come back with an outcome before the timeout (dbm manager version)', EXIT_TIMEOUT);
}

/**
 * Stream an SSE route. A build-log stream ends on its own terminal frame: done or
 * idle exits 0, failed exits 1, and an idle frame with cutOp (a manager restart cut
 * the last operation, outcome unknown) or a stream that ends or times out without a
 * terminal frame exits EXIT_TIMEOUT. A container-log stream ends on an end frame
 * when docker logs exits: exit code 0 exits 0, any other EXIT_ERR. Its own --timeout ending it exits 0, and
 * the server ending it without an end frame exits EXIT_TIMEOUT.
 */
async function streamSse(ctx: Ctx, path: string, terminal: boolean): Promise<void> {
  const human = !jsonMode(ctx.flags);
  let last: { event: string; data: unknown } | null = null;
  const how = await ctx.client.sse(
    path,
    (frame) => {
      last = frame;
      if (human) process.stdout.write(`${JSON.stringify(frame.data)}\n`);
      else printJson(frame);
    },
    { timeoutMs: ctx.flags.follow ? undefined : timeoutMs(ctx, 0) || undefined },
  );
  const lastFrame = last as { event: string; data: unknown } | null;
  if (terminal) {
    const type = (lastFrame?.data as { type?: string } | null)?.type;
    if (type === 'idle' && (lastFrame?.data as { cutOp?: unknown } | null)?.cutOp) fail("a manager restart cut the bot's last operation, so its outcome can't be confirmed", EXIT_TIMEOUT);
    if (type === 'done' || type === 'idle') process.exit(EXIT_OK);
    if (type === 'failed') process.exit(EXIT_ERR);
    fail(how === 'timeout' ? 'stream timed out before the operation finished' : 'stream ended before the operation finished', EXIT_TIMEOUT);
  }
  if (how === 'timeout') process.exit(EXIT_OK);
  if (lastFrame?.event === 'end') {
    const end = lastFrame.data as { code?: number | null; error?: string } | null;
    if (end?.code === 0) process.exit(EXIT_OK);
    fail(`docker logs ended: ${end?.error ?? `exit code ${end?.code ?? 'unknown'}`}`, EXIT_ERR);
  }
  if (lastFrame?.event === 'error') fail('log stream ended with an error', EXIT_ERR);
  fail('log stream ended by the server', EXIT_TIMEOUT);
}

/** Resolve a bot by id, displayName, or sanitizedName; returns the bot record. */
async function resolveBot(ctx: Ctx, idOrName: string): Promise<Record<string, unknown>> {
  const res = await ctx.client.request('GET', '/api/bots');
  const body = res.body as { success?: boolean; error?: unknown } | null;
  if (!res.ok || !body || typeof body !== 'object' || body.success === false) {
    const why = body && typeof body === 'object' && 'error' in body ? String(body.error) : `HTTP ${res.status}`;
    fail(`could not list bots: ${why}`, EXIT_ERR);
  }
  const bots = ((res.body as { bots?: Record<string, unknown>[] })?.bots) || [];
  const hit = bots.find((b) => b.id === idOrName || b.displayName === idOrName || b.sanitizedName === idOrName);
  if (!hit) fail(`no bot matching '${idOrName}'`, EXIT_ERR);
  return hit as Record<string, unknown>;
}

type Handler = (ctx: Ctx) => Promise<void>;

const HANDLERS: Record<string, Handler> = {
  // --- sources ---
  'sources list': (c) =>
    simple(c, 'GET', '/api/sources', undefined, (b) =>
      table(((b as { sources?: Record<string, unknown>[] }).sources) || [], ['id', 'composeName', 'url', 'autoUpdate']),
    ),
  'sources add': (c) =>
    simple(c, 'POST', '/api/sources', {
      url: need(c, 0, 'url'),
      ...(flagStr(c.flags, 'name') ? { name: flagStr(c.flags, 'name') } : {}),
      ...(flagStr(c.flags, 'branch') ? { branch: flagStr(c.flags, 'branch') } : {}),
    }),
  'sources info': (c) => simple(c, 'GET', `/api/sources/${need(c, 0, 'id')}`),
  'sources rm': (c) => simple(c, 'DELETE', `/api/sources/${need(c, 0, 'id')}`),
  'sources fetch': (c) => simple(c, 'POST', `/api/sources/${need(c, 0, 'id')}/fetch`),
  'sources envs': (c) =>
    simple(c, 'GET', `/api/sources/${need(c, 0, 'id')}/envs${c.flags.scan ? '?scan=true' : ''}`),

  // --- bots ---
  'bots list': (c) =>
    simple(c, 'GET', '/api/bots', undefined, (b) =>
      table((((b as { bots?: Record<string, unknown>[] }).bots) || []).map((bot) =>
        (bot.updateCantConfirm ? { ...bot, updateAvailable: "can't confirm" } : bot)), ['id', 'displayName', 'status', 'statusCheckedAt', 'hostPort', 'updateAvailable']),
    ),
  'bots info': (c) => simple(c, 'GET', `/api/bots/${need(c, 0, 'id')}`),
  'bots create': async (c) => {
    const image = flagStr(c.flags, 'image');
    const source = flagStr(c.flags, 'source');
    const name = flagStr(c.flags, 'name');
    if (image) {
      if (!name) fail('--name is required with --image', EXIT_USAGE);
      return simple(c, 'POST', '/api/bots', { sourceType: 'docker-image', displayName: name, imageRef: image });
    }
    if (source) return simple(c, 'POST', '/api/bots', { sourceId: source, ...(name ? { displayName: name } : {}) });
    fail('provide --source <id> or --image <ref>', EXIT_USAGE);
  },
  'bots start': (c) => {
    const id = need(c, 0, 'id');
    return lifecycle(c, id, `/api/bots/${id}/start`, ['bot:started'], ['bot:start-failed']);
  },
  'bots stop': (c) => simple(c, 'POST', `/api/bots/${need(c, 0, 'id')}/stop`, c.flags['with-database'] ? { database: true } : undefined),
  'bots restart': (c) => {
    const id = need(c, 0, 'id');
    return lifecycle(c, id, `/api/bots/${id}/restart`, ['bot:restarted'], ['bot:restart-failed']);
  },
  'bots build': (c) => {
    const id = need(c, 0, 'id');
    return lifecycle(c, id, `/api/bots/${id}/build`, ['bot:built'], ['bot:build-failed']);
  },
  'bots update': (c) => {
    const id = need(c, 0, 'id');
    return lifecycle(c, id, `/api/bots/${id}/update`, ['bot:rebuilt'], ['bot:pull-failed']);
  },
  'bots backup': (c) => simple(c, 'POST', `/api/bots/${need(c, 0, 'id')}/fleet-backups/now`, undefined, (b) => {
    const file = (b as { file?: unknown } | null)?.file;
    if (typeof file === 'string') process.stdout.write(`backup made: ${file}\n`);
    else printJson(b);
  }),
  'bots delete': (c) => {
    const id = need(c, 0, 'id');
    const q: string[] = [];
    q.push(c.flags['delete-data'] ? 'keepData=false' : 'keepData=true');
    if (c.flags['confirm-fleet-data']) q.push('confirmFleetData=true');
    if (c.flags['confirm-promoted']) q.push('confirmPromoted=true');
    if (c.flags['no-keep-env']) q.push('keepEnv=false');
    const keepData = !c.flags['delete-data'];
    const keepEnv = !c.flags['no-keep-env'];
    return simple(c, 'DELETE', `/api/bots/${id}${q.length ? '?' + q.join('&') : ''}`, undefined, (b) => deleteHuman(b, keepData, keepEnv));
  },
  'bots check-updates': (c) => simple(c, 'GET', `/api/bots/${need(c, 0, 'id')}/updates`),
  'bots containers': (c) => simple(c, 'GET', `/api/bots/${need(c, 0, 'id')}/containers`),
  'bots stats': (c) => simple(c, 'GET', `/api/bots/${need(c, 0, 'id')}/stats`),
  'bots logs': (c) => simple(c, 'GET', `/api/bots/${need(c, 0, 'id')}/logs?tail=${flagInt(c.flags, 'tail', 100)}`),
  'bots build-logs': (c) => streamSse(c, `/api/bots/${need(c, 0, 'id')}/build-logs`, true),
  'bots container-logs': (c) =>
    streamSse(c, `/api/bots/${need(c, 0, 'id')}/containers/${need(c, 1, 'container')}/logs/stream?lines=${flagInt(c.flags, 'lines', 50)}${c.flags.follow ? '' : '&follow=0'}`, false),
  'bots web-auth': (c) => simple(c, 'PUT', `/api/bots/${need(c, 0, 'id')}/web-auth`, { mode: need(c, 1, 'mode') }),
  'bots port': async (c) => {
    const bot = await resolveBot(c, need(c, 0, 'idOrName'));
    if (jsonMode(c.flags)) printJson({ id: bot.id, hostPort: bot.hostPort ?? null, publicUrl: bot.publicUrl ?? null });
    else process.stdout.write(`${bot.hostPort ?? ''}\n`);
    process.exit(bot.hostPort ? EXIT_OK : EXIT_ERR);
  },

  // --- env ---
  'env get': (c) => simple(c, 'GET', `/api/bots/${need(c, 0, 'id')}/env`),
  'env set': (c) => {
    const id = need(c, 0, 'id');
    const vars: Record<string, string> = {};
    for (const pair of c.args.slice(1)) {
      const eq = pair.indexOf('=');
      if (eq < 0) fail(`env pair must be KEY=VALUE: ${pair}`, EXIT_USAGE);
      vars[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
    if (Object.keys(vars).length === 0) fail('provide at least one KEY=VALUE', EXIT_USAGE);
    return simple(c, 'PUT', `/api/bots/${id}/env`, { vars });
  },
  'env unset': (c) => {
    const id = need(c, 0, 'id');
    const key = need(c, 1, 'KEY');
    return simple(c, 'DELETE', `/api/bots/${id}/env/${encodeURIComponent(key)}`);
  },

  // --- config files ---
  'config get': (c) => simple(c, 'GET', `/api/bots/${need(c, 0, 'id')}/config`),
  'config set': (c) => simple(c, 'PUT', `/api/bots/${need(c, 0, 'id')}/config`, parseBody(c, true)),

  // --- bot settings (run by the bot's own console in its container) ---
  'settings repos': (c) => simple(c, 'GET', `${settingsPath(c)}/repos`),
  'settings repo-add': async (c) => {
    const base = settingsPath(c);
    const name = need(c, 1, 'name');
    const url = need(c, 2, 'url');
    const branch = flagStr(c.flags, 'branch');
    const token = c.flags['token-stdin'] ? await readSecretLine('--token-stdin') : undefined;
    return simple(c, 'POST', `${base}/repos`, { name, url, ...(branch ? { branch } : {}), ...(token !== undefined ? { githubToken: token } : {}) });
  },
  'settings repo-set': async (c) => {
    const base = settingsPath(c);
    const repoId = need(c, 1, 'repoId');
    if (c.flags['token-stdin'] && c.flags['clear-token']) fail('give --token-stdin or --clear-token, not both', EXIT_USAGE);
    const body: Record<string, unknown> = {};
    const name = flagStr(c.flags, 'name');
    const branch = flagStr(c.flags, 'branch');
    const enabled = flagStr(c.flags, 'enabled');
    if (name !== undefined) body.name = name;
    if (branch !== undefined) body.branch = branch;
    if (enabled !== undefined) {
      if (enabled !== 'true' && enabled !== 'false') fail('--enabled must be true or false', EXIT_USAGE);
      body.enabled = enabled === 'true';
    }
    if (c.flags['clear-token']) body.githubToken = null;
    if (c.flags['token-stdin']) body.githubToken = await readSecretLine('--token-stdin');
    if (Object.keys(body).length === 0) fail('give at least one of --name, --branch, --enabled, --token-stdin, --clear-token', EXIT_USAGE);
    return simple(c, 'PATCH', `${base}/repos/${encodeURIComponent(repoId)}`, body);
  },
  'settings repo-remove': (c) => simple(c, 'DELETE', `${settingsPath(c)}/repos/${encodeURIComponent(need(c, 1, 'repoId'))}`),
  'settings repo-refresh': (c) => simple(c, 'POST', `${settingsPath(c)}/repos/${encodeURIComponent(need(c, 1, 'repoId'))}/refresh`),
  'settings installed': (c) => simple(c, 'GET', `${settingsPath(c)}/installed`),
  'settings credentials': (c) => simple(c, 'GET', `${settingsPath(c)}/credentials`),
  'settings credentials-set': async (c) => {
    const base = settingsPath(c);
    const module = need(c, 1, 'module');
    if (!c.flags.stdin) fail('settings credentials-set reads {"KEY": "value" or null, ...} from stdin: give --stdin', EXIT_USAGE);
    let credentials: unknown;
    try {
      credentials = JSON.parse(await readStdinText('--stdin'));
    } catch {
      return fail('--stdin: the keys must be one JSON object', EXIT_USAGE);
    }
    if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) fail('--stdin: the keys must be one JSON object', EXIT_USAGE);
    return simple(c, 'PATCH', `${base}/credentials/${encodeURIComponent(module)}`, { credentials });
  },
  'settings credentials-clear': (c) => simple(c, 'DELETE', `${settingsPath(c)}/credentials/${encodeURIComponent(need(c, 1, 'module'))}`),
  'settings keyfiles': (c) => simple(c, 'GET', `${settingsPath(c)}/keyfiles`),
  'settings keyfile-get': (c) => simple(c, 'GET', `${settingsPath(c)}/keyfiles/file?path=${encodeURIComponent(need(c, 1, 'path'))}`),
  'settings keyfile-put': async (c) => {
    const base = settingsPath(c);
    const path = need(c, 1, 'path');
    const sha = flagStr(c.flags, 'sha');
    if (!sha) fail('--sha <sha of the text you edited> is required (settings keyfile-get prints it)', EXIT_USAGE);
    if (!c.flags.stdin) fail('settings keyfile-put reads the file text from stdin: give --stdin', EXIT_USAGE);
    const text = await readStdinText('--stdin');
    return simple(c, 'PUT', `${base}/keyfiles/file`, { path, text, sha });
  },
  'settings backups': (c) => simple(c, 'GET', `${settingsPath(c)}/backups`),
  'settings backup-restore': (c) => simple(c, 'POST', `${settingsPath(c)}/backups/restore`, { name: need(c, 1, 'name') }),
  'settings backup-download': (c) => backupFileJob(c, 'backups/download', { name: need(c, 1, 'name') }),
  'settings backup-restore-file': (c) => backupFileJob(c, 'backups/restore-file', { file: need(c, 1, 'file') }),

  // --- vault ---
  'vault list': (c) => simple(c, 'GET', '/api/vault'),
  'vault values': (c) => simple(c, 'GET', '/api/vault/all-values'),
  'vault set': (c) => simple(c, 'POST', '/api/vault/standalone', { key: need(c, 0, 'key'), value: need(c, 1, 'value') }),
  'vault update': (c) => simple(c, 'PUT', `/api/vault/standalone/${encodeURIComponent(need(c, 0, 'key'))}`, { value: need(c, 1, 'value') }),
  'vault rm': (c) => simple(c, 'DELETE', `/api/vault/standalone/${encodeURIComponent(need(c, 0, 'key'))}`),

  // --- manager ---
  'manager version': async (c) => {
    const res = await c.client.request('GET', '/api/manager/version');
    const b = res.body as { success?: boolean; checked?: boolean; fetchError?: string } | null;
    if (res.ok && b && b.success !== false && b.checked === false) {
      printJson(b);
      fail(`could not check for updates: ${b.fetchError || 'git fetch failed'}`, EXIT_ERR);
    }
    emit(res, c.flags);
  },
  'manager update': (c) => managerUpdate(c),
  'manager db-images': (c) => simple(c, 'GET', '/api/manager/db-images'),
  'manager db-images-set': (c) => {
    if (c.flags.on === c.flags.off) fail('give one of --on or --off', EXIT_USAGE);
    const raw = c.flags.hour;
    let hour: number | undefined;
    if (raw !== undefined) {
      hour = typeof raw === 'string' && /^\d{1,2}$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isInteger(hour) || hour < 0 || hour > 23) fail('--hour takes a whole hour from 0 to 23', EXIT_USAGE);
    }
    return simple(c, 'PUT', '/api/manager/db-images', { enabled: c.flags.on === true, ...(hour !== undefined ? { hour } : {}) });
  },
  'new on': (c) => opensOn(c, 'on'),
  'new off': (c) => opensOn(c, 'off'),
  deployment: (c) => simple(c, 'GET', '/api/system/deployment'),
  health: (c) => simple(c, 'GET', '/api/health'),

  // --- cross-cutting ---
  api: async (c) => {
    const method = need(c, 0, 'METHOD').toUpperCase();
    const path = need(c, 1, 'path');
    const res: CliResponse = await c.client.request(method, path, { body: parseBody(c, false) });
    emit(res, c.flags);
  },
  events: async (c) => {
    const filter = flagStr(c.flags, 'filter');
    const tmo = timeoutMs(c, 0);
    const conn = c.client.openWs((msg) => {
      if (filter && !msg.type.startsWith(filter)) return;
      process.stdout.write(`${JSON.stringify(msg)}\n`);
    }, undefined, (reason) => fail(`event channel lost: ${reason}`, EXIT_ERR));
    if (tmo > 0) setTimeout(() => { conn.close(); process.exit(EXIT_OK); }, tmo);
  },
  wait: async (c) => {
    const path = flagStr(c.flags, 'get');
    const expr = flagStr(c.flags, 'until');
    if (!path || !expr) fail('wait requires --get <path> and --until <expr>', EXIT_USAGE);
    const result = await pollUntil(c.client, {
      path: path as string,
      expr: expr as string,
      intervalMs: flagInt(c.flags, 'interval', 1000),
      timeoutMs: timeoutMs(c, 60_000),
    });
    printJson(result.body);
    if (!result.ok) fail(`condition not met within the timeout${result.lastError ? `; last answer: ${result.lastError}` : ''}`, EXIT_TIMEOUT);
    process.exit(EXIT_OK);
  },
};

const OPENS_ON_TEXT = {
  on: 'Saved. At its next start the terminal program opens on the new screen. To go back: dbm new off, or press Q on the new screen for one visit.',
  off: 'Saved. At its next start the terminal program opens on the present screen. To go back: dbm new on, or dbm --new for one visit.',
};

/** Saves the option newScreen, which the terminal program reads at its start. */
async function opensOn(ctx: Ctx, newScreen: 'on' | 'off'): Promise<void> {
  const res = await ctx.client.request('PUT', '/api/manager/terminal-options', { body: { newScreen } });
  const b = res.body as { success?: boolean; values?: { newScreen?: string } } | null;
  const saved = res.ok && b?.success === true && b.values?.newScreen === newScreen;
  if (res.ok && !saved && b?.success !== false) {
    fail("can't confirm that the option was saved: the manager's answer could not be read (dbm api GET /api/manager/terminal-options shows it)", EXIT_ERR);
  }
  emit(res, ctx.flags, (body) => (saved ? process.stdout.write(`${OPENS_ON_TEXT[newScreen]}\n`) : printJson(body)));
}

function settingsPath(ctx: Ctx): string {
  return `/api/bots/${encodeURIComponent(need(ctx, 0, 'bot'))}/settings`;
}

const FILE_JOB_POLL_MS = 2000;
const FILE_JOB_WAIT_MS = 3 * 3600_000;

interface FileJobBody { success?: boolean; job?: { state?: string; startedAt?: string; text?: string } | null; error?: string }

/**
 * Starts a download or a restore from a file. Without --wait it reports only that the job started; with --wait it
 * reads the job every 2 seconds until it ends and exits 0 only when it is done.
 */
async function backupFileJob(ctx: Ctx, route: string, body: Record<string, string>): Promise<void> {
  const base = settingsPath(ctx);
  const res = await ctx.client.request('POST', `${base}/${route}`, { body });
  if (!ctx.flags.wait || !res.ok) emit(res, ctx.flags);
  const startedAt = (res.body as FileJobBody | null)?.job?.startedAt;
  const deadline = Date.now() + timeoutMs(ctx, FILE_JOB_WAIT_MS);
  let last = res.body as FileJobBody | null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, FILE_JOB_POLL_MS));
    let got: CliResponse;
    try {
      got = await ctx.client.request('GET', `${base}/backups/download`);
    } catch {
      continue;
    }
    if (!got.ok) continue;
    last = got.body as FileJobBody | null;
    const job = last?.job;
    if (!job || job.startedAt !== startedAt) {
      fail("the job is no longer in the manager's record (the manager may have restarted); read dbm settings backups to see the state", EXIT_ERR);
    }
    if (job.state === 'running') continue;
    if (jsonMode(ctx.flags)) printJson(last);
    else process.stdout.write(`${job.text ?? job.state}\n`);
    process.exit(job.state === 'done' ? EXIT_OK : EXIT_ERR);
  }
  printJson(last);
  fail('the job is still running; read dbm settings backups to see when it ends', EXIT_TIMEOUT);
}

/** The most a value read from stdin may hold; the bot's own --stdin takes 64 KiB. */
const STDIN_MAX = 64 * 1024;

/** All of stdin as text, so a value never appears in argv. */
async function readStdinText(flag: string): Promise<string> {
  if (process.stdin.isTTY) fail(`${flag} reads from a pipe or a file: ... | dbm ... ${flag}`, EXIT_USAGE);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    size += buf.length;
    if (size > STDIN_MAX) fail(`${flag}: stdin holds more than ${STDIN_MAX / 1024} KiB`, EXIT_USAGE);
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** One secret line from stdin, its line ending dropped. */
async function readSecretLine(flag: string): Promise<string> {
  const text = (await readStdinText(flag)).replace(/\r?\n$/, '');
  if (text === '' || /[\r\n]/.test(text)) fail(`${flag}: give exactly one line on stdin`, EXIT_USAGE);
  return text;
}

function parseBody(ctx: Ctx, required: boolean): unknown {
  const raw = flagStr(ctx.flags, 'body');
  if (raw === undefined) {
    if (required) fail('--body <json> is required', EXIT_USAGE);
    return undefined;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return fail('--body must be valid JSON', EXIT_USAGE);
  }
}

export async function dispatch(client: Client, positionals: string[], flags: Record<string, string | boolean>): Promise<void> {
  const two = positionals.slice(0, 2).join(' ');
  const one = positionals[0] || '';
  const handler = HANDLERS[two] || HANDLERS[one];
  if (!handler) fail(`unknown command: ${positionals.join(' ') || '(none)'} (try 'dbm --help')`, EXIT_USAGE);
  const consumed = HANDLERS[two] ? 2 : 1;
  await handler({ client, args: positionals.slice(consumed), flags });
}

export const COMMAND_NAMES = Object.keys(HANDLERS);
