/**
 * Bot settings (webui-rework M7): each route runs one verb of the bot's own console in its running app container
 * (botConsole) and answers in three ways: done (200), refused with nothing changed (the bot's 400, 404 or 409, or
 * 409 for a bot whose version lacks the verb), or can't confirm (502). Bodies reach the bot on stdin only.
 */
import { Router, Request, Response } from 'express';
import * as containerManager from '../../docker/containerManager';
import { findAppCapabilities } from '../../config/appCapabilities';
import { CONSOLE_STDIN_MAX, ConsoleOutcome, readBody, readEnvelope, runConsoleVerb, verbWordRefusal } from '../../instance/botConsole';
import { BotTarget, StartAnswer, botBackupsFolderText, fileJob, listArchives, startDownload, startRestoreFile } from '../../instance/botBackupFiles';
import type { InstanceConfig } from '../../types';

export const SETTINGS_READ_MS = 30_000;
export const SETTINGS_WRITE_MS = 60_000;
/** Each git step of a repository add or refresh may take 45 s in the bot. */
export const SETTINGS_REPO_GIT_MS = 150_000;
/** The bot's restore POST answers by its plan's deadline, 90 s after the plan starts. */
export const SETTINGS_RESTORE_MS = 100_000;

type Words = string[] | { refusal: string };

interface Action {
  /** The name in the log line. */
  action: string;
  /** What the operator texts call the setting. */
  setting: string;
  write: boolean;
  output: 'envelope' | 'body';
  timeoutMs: number;
  /** What a can't-confirm text says may have happened; the default is "the <setting> changed". */
  happened?: string;
  /** The 2xx success answers the verb exits non-zero on because nothing was done (readEnvelope's `notDone`). */
  notDone?: (req: Request, body: Record<string, unknown>) => boolean;
  verb: (req: Request) => Words;
  body?: (req: Request) => { value: unknown } | { refusal: string };
  /** Fields the manager adds beside a done read's answer. */
  extra?: (inst: InstanceConfig) => Record<string, unknown>;
}

export function startText(name: string): string {
  return `Start ${name} to change its bot settings.`;
}

export function outdatedText(setting: string): string {
  return `This bot's version has no ${setting} yet; update the bot.`;
}

function words(...parts: Array<[string, unknown] | string>): Words {
  const out: string[] = [];
  for (const part of parts) {
    if (typeof part === 'string') {
      out.push(part);
      continue;
    }
    const refusal = verbWordRefusal(part[0], part[1]);
    if (refusal) return { refusal };
    out.push(part[1] as string);
  }
  return out;
}

const objectBody = (req: Request): { value: unknown } | { refusal: string } => {
  const b = req.body;
  return b && typeof b === 'object' && !Array.isArray(b) ? { value: b } : { refusal: 'The body must be a JSON object.' };
};

function cantConfirmText(a: Action): string {
  return `Can't confirm whether ${a.happened ?? `the ${a.setting} changed`}`;
}

function outcomeWord(o: ConsoleOutcome): string {
  if (o.kind === 'done') return 'done';
  if (o.kind === 'refused') return `refused (HTTP ${o.status})`;
  if (o.kind === 'outdated') return "refused (the bot's version lacks the command)";
  return "can't confirm";
}

function log(inst: InstanceConfig, a: Pick<Action, 'write' | 'action'>, what: string): void {
  if (a.write) console.log(`[Settings] ${inst.displayName || inst.id} ${a.action}: ${what}`);
}

/** The bot and its console command, or null once a 404 is sent. */
function findBot(req: Request, res: Response): { inst: InstanceConfig; name: string; command: string[] } | null {
  const inst = containerManager.getBot(req.params.id);
  if (!inst) {
    res.status(404).json({ success: false, error: 'Bot not found' });
    return null;
  }
  const name = inst.displayName || inst.id;
  const command = findAppCapabilities(inst.sourceUrl)?.console?.command;
  if (!command || command.length === 0) {
    res.status(404).json({ success: false, error: `${name} has no bot settings: its app declares no console the manager can run.` });
    return null;
  }
  return { inst, name, command };
}

/** The bot's running app container, or null once the 409 or 503 is sent. */
async function runningContainer(inst: InstanceConfig, name: string, a: Pick<Action, 'write' | 'action'>, res: Response): Promise<string | null> {
  const container = await containerManager.runningAppContainer(inst);
  if (container === null) {
    log(inst, a, 'refused (not running)');
    res.status(409).json({ success: false, notRunning: true, error: startText(name) });
    return null;
  }
  if (container === undefined) {
    log(inst, a, "can't confirm (docker did not answer)");
    res.status(503).json({ success: false, cantConfirm: true, error: `Can't confirm whether ${name} runs: docker did not answer. Nothing was sent to the bot; try again.` });
    return null;
  }
  return container;
}

async function run(a: Action, req: Request, res: Response): Promise<void> {
  const bot = findBot(req, res);
  if (!bot) return;
  const { inst, command } = bot;
  const verb = a.verb(req);
  if (!Array.isArray(verb)) {
    res.status(400).json({ success: false, error: `${verb.refusal}. Nothing was changed.` });
    return;
  }
  let input: string | undefined;
  if (a.body) {
    const got = a.body(req);
    if ('refusal' in got) {
      res.status(400).json({ success: false, error: `${got.refusal} Nothing was changed.` });
      return;
    }
    input = JSON.stringify(got.value);
    if (Buffer.byteLength(input) > CONSOLE_STDIN_MAX) {
      res.status(413).json({ success: false, error: `The body is larger than ${CONSOLE_STDIN_MAX / 1024} KiB. Nothing was changed.` });
      return;
    }
  }
  const container = await runningContainer(inst, bot.name, a, res);
  if (container === null) return;
  const exit = await runConsoleVerb({ container, command, verb: [...verb, ...(input !== undefined ? ['--stdin'] : [])], input, timeoutMs: a.timeoutMs });
  const notDone = a.notDone;
  const outcome = a.output === 'envelope'
    ? readEnvelope(exit, a.timeoutMs, notDone ? (body) => notDone(req, body) : undefined)
    : readBody(exit, a.timeoutMs);
  log(inst, a, outcomeWord(outcome));
  if (outcome.kind === 'done') {
    res.json({ success: true, answer: outcome.body, ...(a.extra ? a.extra(inst) : {}) });
  } else if (outcome.kind === 'refused') {
    res.status(outcome.status).json({ success: false, refused: true, error: outcome.error });
  } else if (outcome.kind === 'outdated') {
    res.status(409).json({ success: false, outdated: true, error: outdatedText(a.setting) });
  } else {
    const error = a.write
      ? `${cantConfirmText(a)}: ${outcome.error}. Read the ${a.setting} again to see what the bot stores.`
      : `The ${a.setting} could not be read: ${outcome.error}.`;
    res.status(502).json({ success: false, cantConfirm: true, error });
  }
}

const read = (action: string, setting: string, output: Action['output'], verb: Action['verb']): Action =>
  ({ action, setting, write: false, output, timeoutMs: SETTINGS_READ_MS, verb });

const write = (action: string, setting: string, timeoutMs: number, verb: Action['verb'], body?: Action['body']): Action =>
  ({ action, setting, write: true, output: 'envelope', timeoutMs, verb, body });

const REPOS = 'module repositories';
const CREDS = 'module credentials';
const KEYFILES = 'files that hold keys';
const BACKUPS = 'backups';
const INSTALLED = 'installed modules';

const restoreName = (r: Request): unknown => (r.body as { name?: unknown } | undefined)?.name;

export const SETTINGS_ACTIONS: Array<{ method: 'get' | 'post' | 'patch' | 'put' | 'delete'; path: string; action: Action }> = [
  { method: 'get', path: '/:id/settings/repos', action: read('repos', REPOS, 'body', () => ['appstore', 'repos', '--json']) },
  { method: 'post', path: '/:id/settings/repos', action: write('repo-add', REPOS, SETTINGS_REPO_GIT_MS, () => ['appstore', 'repo-add'], objectBody) },
  { method: 'patch', path: '/:id/settings/repos/:repoId', action: write('repo-set', REPOS, SETTINGS_WRITE_MS, (r) => words('appstore', 'repo-set', ['repoId', r.params.repoId]), objectBody) },
  { method: 'delete', path: '/:id/settings/repos/:repoId', action: write('repo-remove', REPOS, SETTINGS_WRITE_MS, (r) => words('appstore', 'repo-remove', ['repoId', r.params.repoId])) },
  { method: 'post', path: '/:id/settings/repos/:repoId/refresh', action: write('repo-refresh', REPOS, SETTINGS_REPO_GIT_MS, (r) => words('appstore', 'repo-refresh', ['repoId', r.params.repoId])) },
  { method: 'get', path: '/:id/settings/installed', action: read('installed', INSTALLED, 'body', () => ['appstore', 'installed', '--json']) },
  { method: 'get', path: '/:id/settings/credentials', action: read('credentials', CREDS, 'envelope', () => ['appstore', 'credentials']) },
  { method: 'patch', path: '/:id/settings/credentials/:module', action: write('credentials-set', CREDS, SETTINGS_WRITE_MS, (r) => words('appstore', 'credentials-set', ['module', r.params.module]), objectBody) },
  { method: 'delete', path: '/:id/settings/credentials/:module', action: write('credentials-clear', CREDS, SETTINGS_WRITE_MS, (r) => words('appstore', 'credentials-clear', ['module', r.params.module])) },
  { method: 'get', path: '/:id/settings/keyfiles', action: read('keyfiles', KEYFILES, 'envelope', () => ['keyfiles', 'list']) },
  { method: 'get', path: '/:id/settings/keyfiles/file', action: read('keyfile-get', KEYFILES, 'envelope', (r) => words('keyfiles', 'get', ['path', r.query.path])) },
  { method: 'put', path: '/:id/settings/keyfiles/file', action: write('keyfile-put', KEYFILES, SETTINGS_WRITE_MS, () => ['keyfiles', 'put'], objectBody) },
  { method: 'get', path: '/:id/settings/backups', action: { ...read('backups', BACKUPS, 'body', () => ['backups', 'list', '--json']), extra: backupsFolder } },
  {
    method: 'post',
    path: '/:id/settings/backups/restore',
    action: {
      ...write('backup-restore', BACKUPS, SETTINGS_RESTORE_MS, (r) => words('backups', 'restore', ['name', restoreName(r)], '--no-wait')),
      happened: 'the restore started',
      // The bot's `backups restore --no-wait` exits 1 on this answer: another backup's restore runs, this one did not start.
      notDone: (r, body) => body.state === 'running' && body.name !== restoreName(r),
    },
  },
];

/** The archives in the bot's backups folder and its download or restore-from-file job, beside the bot's own list. */
function backupsFolder(inst: InstanceConfig): Record<string, unknown> {
  const listed = listArchives(inst.id);
  return {
    folder: botBackupsFolderText(inst.id),
    archives: listed.ok ? listed.archives : [],
    ...(listed.ok ? {} : { archivesError: `${listed.error}.` }),
    job: fileJob(inst.id),
  };
}

const FILE_JOBS: Array<{ path: string; action: string; start: (t: BotTarget, req: Request) => Promise<StartAnswer> | StartAnswer }> = [
  { path: '/:id/settings/backups/download', action: 'backup-download', start: (t, req) => startDownload(t, (req.body as { name?: unknown } | undefined)?.name) },
  { path: '/:id/settings/backups/restore-file', action: 'backup-restore-file', start: (t, req) => startRestoreFile(t, (req.body as { file?: unknown } | undefined)?.file) },
];

export function createBotSettingsRoutes(): Router {
  const router = Router();
  router.get('/:id/settings/backups/download', (req: Request, res: Response) => {
    const bot = findBot(req, res);
    if (bot) res.json({ success: true, folder: botBackupsFolderText(bot.inst.id), job: fileJob(bot.inst.id) });
  });
  for (const { path, action, start } of FILE_JOBS) {
    const a = { action, write: true };
    router.post(path, async (req: Request, res: Response) => {
      try {
        const bot = findBot(req, res);
        if (!bot) return;
        const container = await runningContainer(bot.inst, bot.name, a, res);
        if (container === null) return;
        const answer = await start({ botId: bot.inst.id, botName: bot.name, container, command: bot.command }, req);
        if (answer.status !== 200) log(bot.inst, a, `refused (HTTP ${answer.status})`);
        else log(bot.inst, a, 'started');
        res.status(answer.status).json(answer.body);
      } catch (err) {
        console.error(`[Settings] ${req.params.id} ${action}: ${err instanceof Error ? err.message : String(err)}`);
        if (!res.headersSent) res.status(500).json({ success: false, cantConfirm: true, error: `Can't confirm whether the ${action === 'backup-download' ? 'download' : 'restore from a file'} started. Read the backups again to see its state.` });
      }
    });
  }
  for (const { method, path, action } of SETTINGS_ACTIONS) {
    router[method](path, async (req: Request, res: Response) => {
      try {
        await run(action, req, res);
      } catch (err) {
        console.error(`[Settings] ${req.params.id} ${action.action}: ${err instanceof Error ? err.message : String(err)}`);
        if (res.headersSent) return;
        res.status(500).json({
          success: false,
          ...(action.write ? { cantConfirm: true } : {}),
          error: action.write ? `${cantConfirmText(action)}. Read the ${action.setting} again to see what the bot stores.` : `The ${action.setting} could not be read.`,
        });
      }
    });
  }
  return router;
}
