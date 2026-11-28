import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import * as ink from 'ink';
import { render } from 'ink-testing-library';
import { createApp, FrameState } from '../../src/cli/tui/app';
import type { EditRequest } from '../../src/cli/tui/editbody';
import { Session } from '../../src/cli/tui/session';
import { fake, Fake, noAnswer, ok, refused, Reply } from './m2-fake';
import { botRow } from './m3-fake';

const App = createApp(ink);
vi.setConfig({ testTimeout: 30_000 });
const ESC = '\u001B';
const ENTER = '\r';
const DOWN = '\u001B[B';
const WAIT_MS = 10_000;
const BASE = '/api/bots/b1/settings';
const SECRET = 'sekret-7c19e2aa';
const REPOS = 'global/appstore/repos.json';
const CREDS = 'global/appstore/credentials/giveaway.json';
const fileGet = (p: string) => `${BASE}/keyfiles/file?path=${encodeURIComponent(p)}`;

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const flat = (frame: string) => frame.split('\n').map((l) => l.replace(/^\| /, '').replace(/\s*\|$/, '').trim()).join(' ').replace(/\s+/g, ' ');
const keyBar = (frame: string) => frame.split('\n').slice(-3, -1).map((l) => l.replace(/^\| /, '').replace(/\s*\|$/, '').trim()).join('  ');
const listOf = (bots: unknown[]) => ok({ success: true, bots, deploymentMode: 'docker', portBind: { bind: '127.0.0.1', loopback: true } });

// routes/botSettings.ts: a done answer is { success, answer: <the bot route's body> }, with extra fields beside it.
const done = (answer: unknown, extra: Record<string, unknown> = {}) => ok({ success: true, answer, ...extra });
const keyFiles = () => done({
  success: true,
  files: [
    { path: REPOS, kind: 'repos', state: 'read' },
    { path: CREDS, kind: 'credentials', module: 'giveaway', state: 'unreadable', error: 'Unexpected token } in JSON at position 9' },
  ],
});
const credsText = `{\n  "API_KEY": "${SECRET}"\n}\n`;

const snap = (over: Record<string, unknown> = {}) => ({
  name: 'hourly-20261126T1000Z', kind: 'hourly', takenAt: Date.UTC(2026, 10, 26, 10, 0), files: 12, bytes: 3 * 1024 * 1024,
  guilds: 2, graveyardEntries: 0, test: 'passed', state: 'complete', ...over,
});
const archive = (over: Record<string, unknown> = {}) => ({
  file: 'daily-20261120T0300Z.tar.gz', bytes: 2048, modifiedAt: '2026-11-25T08:00:00.000Z', sha256: 'a'.repeat(64), ...over,
});
const backups = (answer: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => done(
  { success: true, json: true, snapshots: [snap()], restore: null, notes: [], ...answer },
  { folder: 'backups/b1/bot-backups', archives: [archive()], job: null, ...extra },
);

function manager(bot: Record<string, unknown> = {}) {
  const f = fake()
    .on('GET', '/api/bots', () => listOf([botRow({ status: 'running', botSettings: true, ...bot })]))
    .on('GET', `${BASE}/keyfiles`, keyFiles())
    .on('GET', fileGet(REPOS), done({ success: true, path: REPOS, kind: 'repos', exists: true, text: '{\n  "repositories": []\n}\n', sha: 'sha-repos-1' }))
    .on('GET', fileGet(CREDS), done({ success: true, path: CREDS, kind: 'credentials', exists: true, text: credsText, sha: 'sha-creds-1' }))
    .on('GET', `${BASE}/backups`, backups());
  return f;
}

function later() {
  let answer: (r: Reply) => void = () => {};
  const p = new Promise<Reply>((resolve) => {
    answer = resolve;
  });
  return { reply: () => p, answer: (r: Reply) => answer(r) };
}

async function start(f: Fake, opts: { env?: NodeJS.ProcessEnv; session?: Session; initial?: FrameState } = {}) {
  const session = opts.session ?? new Session(f.client, () => 0);
  if (!opts.session) await session.refresh();
  const edits: Array<{ state: FrameState; request: EditRequest }> = [];
  const onEdit = (state: FrameState, request: EditRequest) => {
    edits.push({ state, request });
  };
  const view = render(createElement(App, {
    machine: 'box1', session, onHandOff: vi.fn(), onEdit, now: () => 0,
    databaseOptions: { timeZone: 'UTC' },
    settingsOptions: { pollMs: 40, env: opts.env ?? {} },
    ...(opts.initial ? { initial: opts.initial } : {}),
  }));
  const stdout = view.stdout as unknown as { rows: number };
  stdout.rows = 34;
  Object.defineProperty(view.stdout, 'columns', { value: 120, configurable: true });
  view.stdout.emit('resize');
  await tick();
  const frame = () => view.lastFrame() ?? '';
  const frames = view.frames as string[];
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      view.stdin.write(k);
      await tick();
    }
  };
  const until = async (test: () => boolean, what: string) => {
    const end = Date.now() + WAIT_MS;
    while (!test() && Date.now() < end) await tick(20);
    expect(test(), what).toBe(true);
  };
  const untilText = (text: string) => until(() => flat(frame()).includes(text), text);
  const count = (method: string, path: string) => f.calls.filter((c) => c.method === method && c.path === path).length;
  const bodies = (method: string, path: string) => f.calls.filter((c) => c.method === method && c.path === path).map((c) => c.body);
  if (!opts.initial) {
    await press(ENTER);
    await untilText('Name mybot');
  }
  return { ...view, session, frame, frames, press, until, untilText, count, bodies, edits };
}

async function openSection(f: Fake, row: 'keyfiles' | 'backups', opts: { env?: NodeJS.ProcessEnv } = {}) {
  const v = await start(f, opts);
  await v.press('k');
  await v.untilText('Bot settings of mybot');
  await v.press(DOWN, DOWN, ...(row === 'backups' ? [DOWN] : []), ENTER);
  await v.untilText(row === 'keyfiles' ? REPOS : 'Backups on the bot');
  return v;
}

describe('m7 M4: the menu', () => {
  it('lists the four sections of decision 14', async () => {
    const v = await start(manager());
    await v.press('k');
    await v.untilText('Bot settings of mybot');
    const text = flat(v.frame());
    for (const t of ['Module repositories', 'Module credentials', 'Files that hold keys', 'Backups']) expect(text).toContain(t);
    v.unmount();
  });
});

describe('m7 M4: files that hold keys', () => {
  it('lists each file with its state, and names an unreadable one with its cause', async () => {
    const v = await openSection(manager(), 'keyfiles');
    await v.untilText(CREDS);
    expect(flat(v.frame())).toContain('module repositories');
    expect(flat(v.frame())).toContain('keys of giveaway, cannot be read');
    await v.press(DOWN);
    await v.untilText(`${CREDS} cannot be read as a module credentials file: Unexpected token } in JSON at position 9.`);
    v.unmount();
  });

  it('Enter opens the text in nano; a changed text asks Y, then sends it with the sha it was opened with', async () => {
    const f = manager().on('PUT', `${BASE}/keyfiles/file`, done({ success: true, path: CREDS, message: `${CREDS} was saved.` }));
    const v = await openSection(f, 'keyfiles');
    await v.press(DOWN, ENTER);
    await v.until(() => v.edits.length === 1, 'the edit hand-off');
    const { request, state } = v.edits[0];
    expect(state.screen).toBe('settings');
    expect(request.name).toBe(CREDS);
    expect(request.body).toBe(credsText);
    const edited = `{\n  "API_KEY": "${SECRET}-2"\n}\n`;
    request.done({ ok: true, changed: true, body: edited });
    await v.untilText(`Save ${CREDS} on mybot?`);
    expect(v.count('PUT', `${BASE}/keyfiles/file`)).toBe(0);
    const reads = v.count('GET', `${BASE}/keyfiles`);
    await v.press('y');
    await v.untilText(`${CREDS} was saved.`);
    expect(v.bodies('PUT', `${BASE}/keyfiles/file`)).toEqual([{ path: CREDS, text: edited, sha: 'sha-creds-1' }]);
    await v.until(() => v.count('GET', `${BASE}/keyfiles`) > reads, 'a read after the save');
    expect(v.frames.some((fr) => fr.includes(SECRET))).toBe(false);
    v.unmount();
  });

  it('a text nano did not change sends nothing', async () => {
    const f = manager();
    const v = await openSection(f, 'keyfiles');
    await v.press(ENTER);
    await v.until(() => v.edits.length === 1, 'the edit hand-off');
    v.edits[0].request.done({ ok: true, changed: false, body: v.edits[0].request.body });
    await v.untilText(`No change to ${REPOS}; nothing was sent.`);
    expect(v.count('PUT', `${BASE}/keyfiles/file`)).toBe(0);
    v.unmount();
  });

  it('a refused save keeps the edit: Enter opens the edited text again, S saves it again, and Esc asks before discarding', async () => {
    const f = manager().on('PUT', `${BASE}/keyfiles/file`, refused(400, {
      success: false, refused: true, error: 'The text was not saved: Unexpected end of JSON input.',
    }));
    const v = await openSection(f, 'keyfiles');
    await v.press(ENTER);
    await v.until(() => v.edits.length === 1, 'the edit hand-off');
    v.edits[0].request.done({ ok: true, changed: true, body: '{ "repositories": [' });
    await v.untilText(`Save ${REPOS} on mybot?`);
    await v.press('y');
    await v.untilText(`Could not save ${REPOS}: The text was not saved: Unexpected end of JSON input.`);
    await v.untilText('The edit is held');
    expect(keyBar(v.frame())).toContain('Enter Edit again');
    await v.press(ENTER);
    await v.until(() => v.edits.length === 2, 'the second hand-off');
    expect(v.edits[1].request.body).toBe('{ "repositories": [');
    v.edits[1].request.done({ ok: true, changed: false, body: '{ "repositories": [' });
    await v.untilText('No further change');
    await v.press('s');
    await v.untilText(`Save ${REPOS} on mybot?`);
    await v.press('y');
    await v.until(() => v.count('PUT', `${BASE}/keyfiles/file`) === 2, 'the second save');
    expect(v.bodies('PUT', `${BASE}/keyfiles/file`)[1]).toEqual({ path: REPOS, text: '{ "repositories": [', sha: 'sha-repos-1' });
    await v.untilText('The edit is held');
    await v.press(ESC);
    await v.untilText(`Discard the edit of ${REPOS}?`);
    await v.press('y');
    await v.untilText(`Discarded the edit of ${REPOS}.`);
    expect(flat(v.frame())).toContain(CREDS);
    v.unmount();
  });

  it('after the remount that follows nano, a refused save opens nano again from the frame now mounted', async () => {
    const f = manager().on('PUT', `${BASE}/keyfiles/file`, refused(400, {
      success: false, refused: true, error: 'The text was not saved: Unexpected end of JSON input.',
    }));
    const v = await openSection(f, 'keyfiles');
    await v.press(ENTER);
    await v.until(() => v.edits.length === 1, 'the edit hand-off');
    const state = v.edits[0].state;
    v.unmount();
    v.edits[0].request.done({ ok: true, changed: true, body: '{ "repositories": [' });
    const w = await start(f, { session: v.session, initial: state });
    await w.untilText(`Save ${REPOS} on mybot?`);
    await w.press('y');
    await w.untilText('The edit is held');
    await w.press(ENTER);
    await w.until(() => w.edits.length === 1, 'the hand-off from the new frame');
    expect(w.edits[0].request.body).toBe('{ "repositories": [');
    expect(v.edits).toHaveLength(1);
    w.unmount();
  });

  it('a save the bot refuses for a stale sha says so, offers the current version instead of S, and keeps the held text', async () => {
    let reads = 0;
    let puts = 0;
    const current = '{\n  "repositories": [{ "id": "r1" }]\n}\n';
    const f = manager()
      .on('GET', fileGet(REPOS), () => {
        reads++;
        return reads === 1
          ? done({ success: true, path: REPOS, kind: 'repos', exists: true, text: '{\n  "repositories": []\n}\n', sha: 'sha-repos-1' })
          : done({ success: true, path: REPOS, kind: 'repos', exists: true, text: current, sha: 'sha-repos-2' });
      })
      .on('PUT', `${BASE}/keyfiles/file`, () => {
        puts++;
        return puts === 1
          ? refused(409, { success: false, refused: true, error: 'repos.json changed after it was opened, so nothing was saved. Open it again to see the current text.' })
          : done({ success: true, path: REPOS, message: `${REPOS} was saved.` });
      });
    const v = await openSection(f, 'keyfiles');
    await v.press(ENTER);
    await v.until(() => v.edits.length === 1, 'the edit hand-off');
    v.edits[0].request.done({ ok: true, changed: true, body: '{ "repositories": [] }' });
    await v.untilText(`Save ${REPOS} on mybot?`);
    await v.press('y');
    await v.untilText('changed after it was opened, so nothing was saved');
    await v.untilText('O opens the current version of the file in nano');
    expect(keyBar(v.frame())).toContain('O Open the current version');
    expect(keyBar(v.frame())).not.toContain('S Save');
    await v.press('s');
    await tick(100);
    expect(flat(v.frame())).not.toContain(`Save ${REPOS} on mybot?`);
    expect(v.count('PUT', `${BASE}/keyfiles/file`)).toBe(1);
    await v.press(ENTER);
    await v.until(() => v.edits.length === 2, 'the held edit in nano');
    expect(v.edits[1].request.body).toBe('{ "repositories": [] }');
    v.edits[1].request.done({ ok: true, changed: false, body: '{ "repositories": [] }' });
    await v.untilText('No further change');
    await v.press('o');
    await v.until(() => v.edits.length === 3, 'the current version in nano');
    expect(v.edits[2].request.body).toBe(current);
    v.edits[2].request.done({ ok: true, changed: false, body: current });
    await v.untilText('The earlier edit is still held');
    expect(keyBar(v.frame())).toContain('O Open the current version');
    await v.press('o');
    await v.until(() => v.edits.length === 4, 'the current version in nano again');
    const edited = '{\n  "repositories": [{ "id": "r1" }, { "id": "r2" }]\n}\n';
    v.edits[3].request.done({ ok: true, changed: true, body: edited });
    await v.untilText(`Save ${REPOS} on mybot?`);
    await v.press('y');
    await v.untilText(`${REPOS} was saved.`);
    expect(v.bodies('PUT', `${BASE}/keyfiles/file`)[1]).toEqual({ path: REPOS, text: edited, sha: 'sha-repos-2' });
    v.unmount();
  });

  it('row 25: a save answered can\'t confirm says so and starts a read', async () => {
    const f = manager().on('PUT', `${BASE}/keyfiles/file`, refused(502, {
      success: false, cantConfirm: true, error: "Can't confirm whether the files that hold keys changed: the bot gave no answer. Read the files that hold keys again to see what the bot stores.",
    }));
    const v = await openSection(f, 'keyfiles');
    await v.press(ENTER);
    await v.until(() => v.edits.length === 1, 'the edit hand-off');
    v.edits[0].request.done({ ok: true, changed: true, body: '{ "repositories": [] }' });
    await v.untilText(`Save ${REPOS} on mybot?`);
    const reads = v.count('GET', `${BASE}/keyfiles`);
    await v.press('y');
    await v.untilText(`Can't confirm whether ${REPOS} was saved; read again`);
    await v.until(() => v.count('GET', `${BASE}/keyfiles`) > reads, 'a read after the save');
    v.unmount();
  });

  it('a key file the manager does not answer for opens no editor', async () => {
    const f = manager().on('GET', fileGet(REPOS), noAnswer());
    const v = await openSection(f, 'keyfiles');
    await v.press(ENTER);
    await v.untilText(`Could not open ${REPOS}`);
    expect(flat(v.frame())).toContain('the manager did not answer');
    expect(v.edits.length).toBe(0);
    v.unmount();
  });
});

describe('m7 M4: backups', () => {
  it('lists the bot\'s backups and the archives in the folder, with the host folder', async () => {
    const v = await openSection(manager(), 'backups', { env: { HOST_DATA_DIR: '/srv/dbm' } });
    const text = flat(v.frame());
    expect(text).toContain('hourly-20261126T1000Z 2026-11-26 10:00 UTC 3.0 MB test passed');
    expect(text).toContain('Archives in the backups folder');
    expect(text).toContain('daily-20261120T0300Z.tar.gz');
    expect(text).toContain('Backups folder on the host: /srv/dbm/backups/b1/bot-backups');
    expect(keyBar(v.frame())).toContain('D Download');
    await v.press(DOWN);
    await v.untilText('Archive: daily-20261120T0300Z.tar.gz');
    expect(flat(v.frame())).toContain('Checksum file: daily-20261120T0300Z.tar.gz.sha256');
    v.unmount();
  });

  it('a bot that keeps its data in Postgres points to the Database screen', async () => {
    const f = manager().on('GET', `${BASE}/backups`, backups({ json: false, snapshots: [] }, { archives: [] }));
    const v = await start(f);
    await v.press('k', DOWN, DOWN, DOWN, ENTER);
    await v.untilText('mybot keeps its data in Postgres; its backups are on the Database screen (D).');
    expect(keyBar(v.frame())).not.toContain('Restore');
    v.unmount();
  });

  it('row 24: the restore dialog names the backup, the stop and the pre-restore backup; Y posts it and the bot\'s line shows until no restore runs', async () => {
    let phase = 0;
    const f = manager()
      .on('POST', `${BASE}/backups/restore`, () => {
        phase = 1;
        return done({ success: true, state: 'started', name: 'hourly-20261126T1000Z' });
      })
      .on('GET', `${BASE}/backups`, () => {
        if (phase === 0) return backups();
        if (phase < 4) {
          phase++;
          return backups({ restore: { running: true, name: 'hourly-20261126T1000Z', line: 'Restoring hourly-20261126T1000Z: copying the files.' } });
        }
        return backups({ restore: { running: false, name: 'hourly-20261126T1000Z', line: 'Restored hourly-20261126T1000Z; the data it replaced is kept as a pre-restore backup.' } });
      });
    const v = await openSection(f, 'backups');
    await v.press(ENTER);
    await v.untilText('Restore the backup hourly-20261126T1000Z on mybot?');
    const text = flat(v.frame());
    expect(text).toContain('mybot must be in Maintenance first (its State screen); a bot that runs outside Maintenance refuses the restore and nothing changes.');
    expect(text).not.toContain('Off');
    expect(text).toContain("The restore stops the bot, replaces every server's data with the data in hourly-20261126T1000Z");
    expect(text).toContain('then starts the bot again');
    expect(text).toContain('kept as a pre-restore backup');
    expect(v.count('POST', `${BASE}/backups/restore`)).toBe(0);
    await v.press('y');
    await v.untilText('The restore of hourly-20261126T1000Z started; its progress shows here.');
    expect(v.bodies('POST', `${BASE}/backups/restore`)).toEqual([{ name: 'hourly-20261126T1000Z' }]);
    await v.untilText('Restoring hourly-20261126T1000Z: copying the files.');
    expect(keyBar(v.frame())).not.toContain('Enter Restore');
    await v.untilText('Restored hourly-20261126T1000Z; the data it replaced is kept');
    const reads = v.count('GET', `${BASE}/backups`);
    await tick(200);
    expect(v.count('GET', `${BASE}/backups`)).toBe(reads);
    v.unmount();
  });

  it('a restore answered "running" for another backup names the backup the bot is restoring, never the one picked', async () => {
    const f = manager().on('POST', `${BASE}/backups/restore`, done({
      success: true, state: 'running', name: 'daily-20261120T0300Z', note: 'A restore of daily-20261120T0300Z is already running.',
    }));
    const v = await openSection(f, 'backups');
    await v.press(ENTER, 'y');
    await v.untilText('The restore of hourly-20261126T1000Z did not start. A restore of daily-20261120T0300Z is already running. Its progress shows here.');
    expect(v.frames.some((fr) => flat(fr).includes('A restore of hourly-20261126T1000Z was already running'))).toBe(false);
    v.unmount();
  });

  it('a cancelled restore dialog sends nothing', async () => {
    const f = manager();
    const v = await openSection(f, 'backups');
    await v.press(ENTER);
    await v.untilText('Restore the backup hourly-20261126T1000Z on mybot?');
    await v.press('n');
    await v.untilText('Cancelled: nothing was changed.');
    expect(v.count('POST', `${BASE}/backups/restore`)).toBe(0);
    v.unmount();
  });

  it('row 25: a restore answered can\'t confirm says so and reads again', async () => {
    const f = manager().on('POST', `${BASE}/backups/restore`, refused(502, {
      success: false, cantConfirm: true, error: "Can't confirm whether the restore started: the bot did not answer within 100 s.",
    }));
    const v = await openSection(f, 'backups');
    const reads = v.count('GET', `${BASE}/backups`);
    await v.press(ENTER, 'y');
    await v.untilText("Can't confirm whether the restore of hourly-20261126T1000Z was started; read again");
    await v.until(() => v.count('GET', `${BASE}/backups`) > reads, 'a read after the restore');
    v.unmount();
  });

  it('D downloads into the folder: the job\'s progress shows, then its outcome and the new archive', async () => {
    let job: Record<string, unknown> | null = null;
    let polls = 0;
    const running = (bytes: number) => ({ kind: 'download', name: 'hourly-20261126T1000Z', file: 'hourly-20261126T1000Z.tar.gz', state: 'running', bytes, total: 3 * 1024 * 1024, text: 'Downloading hourly-20261126T1000Z.' });
    const ended = { ...running(3 * 1024 * 1024), state: 'done', text: "Downloaded hourly-20261126T1000Z as hourly-20261126T1000Z.tar.gz (3.0 MiB) in the manager's backups/b1/bot-backups folder, with its sha256 in hourly-20261126T1000Z.tar.gz.sha256; it matched the bot's." };
    const gate = later();
    const f = manager()
      .on('POST', `${BASE}/backups/download`, () => {
        job = running(0);
        return ok({ success: true, job });
      })
      .on('GET', `${BASE}/backups/download`, async () => {
        polls++;
        if (polls === 1) return ok({ success: true, folder: 'backups/b1/bot-backups', job: running(1024 * 1024) });
        await gate.reply();
        job = ended;
        return ok({ success: true, folder: 'backups/b1/bot-backups', job });
      })
      .on('GET', `${BASE}/backups`, () => backups({}, {
        job,
        archives: job === ended ? [archive({ file: 'hourly-20261126T1000Z.tar.gz', modifiedAt: '2026-11-27T09:00:00.000Z' }), archive()] : [archive()],
      }));
    const v = await openSection(f, 'backups');
    await v.press('d');
    await v.untilText("Downloading hourly-20261126T1000Z into the manager's backups folder.");
    expect(v.bodies('POST', `${BASE}/backups/download`)).toEqual([{ name: 'hourly-20261126T1000Z' }]);
    await v.untilText('1.0 MB of 3.0 MB written');
    expect(keyBar(v.frame())).not.toContain('D Download');
    gate.answer(ok({}));
    await v.untilText('it matched the bot\'s.');
    expect(flat(v.frame())).toContain('hourly-20261126T1000Z.tar.gz');
    v.unmount();
  });

  it('a download the manager refuses says why and copies nothing', async () => {
    const f = manager().on('POST', `${BASE}/backups/download`, refused(507, {
      success: false, error: 'Not enough free disk space for hourly-20261126T1000Z: 10.0 MiB free under the manager\'s data folder, and the download needs 259.0 MiB (the backup\'s 3.0 MiB and 256 MiB kept free). Nothing was copied.',
    }));
    const v = await openSection(f, 'backups');
    await v.press('d');
    await v.untilText('Could not download hourly-20261126T1000Z: Not enough free disk space');
    expect(flat(v.frame())).not.toContain("Can't confirm");
    v.unmount();
  });

  it('Enter on an archive asks Y, then posts it; the job and the bot\'s restore line follow', async () => {
    let phase = 0;
    const sending = { kind: 'restore-file', name: 'daily-20261120T0300Z.tar.gz', file: 'daily-20261120T0300Z.tar.gz', state: 'running', bytes: 0, total: 2048, text: 'Sending daily-20261120T0300Z.tar.gz to the bot.' };
    const took = { ...sending, state: 'done', bytes: 2048, text: 'The bot took daily-20261120T0300Z.tar.gz as the backup daily-20261120T0300Z and started its restore.' };
    const f = manager()
      .on('POST', `${BASE}/backups/restore-file`, () => {
        phase = 1;
        return ok({ success: true, job: sending });
      })
      .on('GET', `${BASE}/backups/download`, () => {
        phase = 2;
        return ok({ success: true, folder: 'backups/b1/bot-backups', job: took });
      })
      .on('GET', `${BASE}/backups`, () => {
        if (phase === 0) return backups();
        if (phase === 1) return backups({}, { job: sending });
        if (phase === 2) {
          phase = 3;
          return backups({ restore: { running: true, name: 'daily-20261120T0300Z', line: 'Restoring daily-20261120T0300Z: staging the files.' } }, { job: took });
        }
        return backups({ restore: { running: false, name: 'daily-20261120T0300Z', line: 'Restored daily-20261120T0300Z.' } }, { job: took });
      });
    const v = await openSection(f, 'backups');
    await v.press(DOWN, ENTER);
    await v.untilText('Restore from the archive daily-20261120T0300Z.tar.gz (2.0 KB) on mybot?');
    expect(flat(v.frame())).toContain('kept as a pre-restore backup');
    expect(flat(v.frame())).toContain('mybot must be in Maintenance first (its State screen); a bot that runs outside Maintenance refuses the restore once the archive is sent');
    expect(flat(v.frame())).not.toContain('Off');
    expect(flat(v.frame())).toContain("The restore stops the bot, replaces every server's data with the data in the archive, then starts the bot again.");
    await v.press('y');
    await v.untilText('Sending daily-20261120T0300Z.tar.gz to the bot; it checks the archive, then restores it.');
    expect(v.bodies('POST', `${BASE}/backups/restore-file`)).toEqual([{ file: 'daily-20261120T0300Z.tar.gz' }]);
    await v.untilText('Restoring daily-20261120T0300Z: staging the files.');
    await v.untilText('Restored daily-20261120T0300Z.');
    expect(flat(v.frame())).toContain('The bot took daily-20261120T0300Z.tar.gz as the backup');
    v.unmount();
  });

  it('leaving the section stops its reads', async () => {
    const f = manager().on('GET', `${BASE}/backups`, backups({ restore: { running: true, name: 'x', line: 'Restoring x: copying the files.' } }));
    const v = await openSection(f, 'backups');
    await v.untilText('Restoring x: copying the files.');
    await v.press(ESC);
    await v.untilText('Bot settings of mybot');
    const reads = v.count('GET', `${BASE}/backups`);
    await tick(250);
    expect(v.count('GET', `${BASE}/backups`)).toBe(reads);
    v.unmount();
  });
});
