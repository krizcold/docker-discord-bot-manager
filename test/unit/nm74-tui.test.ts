import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import * as ink from 'ink';
import { render } from 'ink-testing-library';
import { createApp } from '../../src/cli/tui/app';
import { Session } from '../../src/cli/tui/session';
import { updateDbImage } from '../../src/cli/tui/api';
import { dispatch } from '../../src/cli/commands';
import { parseArgs } from '../../src/cli/args';
import { botList, fake, gitSource, noAnswer, ok, refused, Reply, sourceList } from './m2-fake';
import { botRow } from './m3-fake';
import { backupsBody, connectionsBody, mainBot, maintenanceBody, memoryBody, orphansBody, replicaBody, replicationOn, switchBody } from './m4-fake';
import { held, wsFake, WsFake } from './m5-lanekit';

// NM74: the Database images row of the Manager screen, the dbm verbs, U's `only`, and the manager's zone on the
// backup row, through the screens' own keys on the fake client of m6-manager.test.ts.
const App = createApp(ink);
vi.setConfig({ testTimeout: 30_000 });
const ESC = '\u001B';
const RIGHT = '\u001B[C';
const WAIT_MS = 10_000;
const T0 = Date.UTC(2026, 11, 19, 12, 0);
const IMAGES = '/api/manager/db-images';

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const flat = (frame: string) => frame.split('\n').map((l) => l.replace(/^\| /, '').replace(/\s*\|$/, '').trim()).join(' ').replace(/\s+/g, ' ');

const versionBody = () => ok({
  success: true, supported: true, bootId: 'boot-1', branch: 'main', currentCommit: '1a2b3c4', repoCommit: '1a2b3c4', buildStale: false,
  updateAvailable: false, behindBy: 0, checked: true, stamped: true, buildCommit: '1a2b3c4', stackPending: false, updateInProgress: false, lastUpdate: null,
});
const deployBody = () => ok({ success: true, mode: 'docker', casaosAvailable: false, autoDetected: true, forcedByEnv: false });
const RESULTS = [
  { outcome: 'updated', text: 'Aurora: aurora-fleet-postgres-replica moved from PostgreSQL 16.10 to PostgreSQL 16.11' },
  { outcome: 'current', text: 'Aurora: aurora-postgres already runs the newest postgres:16-alpine (PostgreSQL 16.11)' },
  { outcome: 'skipped', text: 'Blasty: blasty-fleet-postgres waits one day, so the copies on other machines can take PostgreSQL 16.11 first; this manager cannot see whether they do' },
  { outcome: 'skipped', text: "Blasty: blasty-mongo skipped: the operation 'update' is running on this bot; it is tried at the next run" },
];
const run = (over: Record<string, unknown> = {}) => ({ day: '2026-12-19', startedAt: '2026-12-19T05:00:00.000Z', endedAt: '2026-12-19T05:03:00.000Z', state: 'done', results: RESULTS, ...over });
const images = (over: Record<string, unknown> = {}) => ok({
  success: true, enabled: true, hour: 5, timeZone: 'UTC', nextRunAt: '2026-12-20T05:00:00.000Z', running: false, lastRun: run(), ...over,
});

const opened: Array<{ unmount: () => void; session: Session }> = [];
afterEach(() => {
  for (const o of opened.splice(0)) {
    o.unmount();
    o.session.stop();
  }
});

function routes(imagesReply: Reply | ((body: unknown) => Reply | Promise<Reply>)): WsFake {
  return wsFake()
    .on('GET', '/api/bots', botList([botRow()]))
    .on('GET', '/api/bots/fleet/orphan-backups', ok({ success: true, folders: [] }))
    .on('GET', '/api/manager/version', versionBody())
    .on('GET', '/api/system/deployment', deployBody())
    .on('GET', IMAGES, imagesReply);
}

async function toManager(f: WsFake) {
  const session = new Session(f.client, () => T0);
  session.managerTimes = { pollMs: 40, limitMs: 15 * 60_000, readMs: 2000, deployReadMs: 2000 };
  session.managerHourSaveMs = 150;
  await session.refresh();
  const view = render(createElement(App, { machine: 'box1', session, onHandOff: vi.fn(), now: () => T0, writeMode: () => undefined }));
  (view.stdout as unknown as { rows: number }).rows = 60;
  Object.defineProperty(view.stdout, 'columns', { value: 200, configurable: true });
  view.stdout.emit('resize');
  opened.push({ unmount: () => view.unmount(), session });
  await tick();
  const frame = () => view.lastFrame() ?? '';
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      view.stdin.write(k);
      await tick();
    }
  };
  const until = async (text: string) => {
    for (const end = Date.now() + WAIT_MS; Date.now() < end && !flat(frame()).includes(text);) await tick(20);
    expect(flat(frame())).toContain(text);
  };
  const puts = () => f.calls.filter((c) => c.method === 'PUT' && c.path === IMAGES).map((c) => c.body);
  await press('m');
  await until('Deployment mode:');
  return { session, frame, press, until, puts };
}

describe('NM74 the Manager screen row', () => {
  it('on, after a run: the row, the next run, the last run and its lines, and the keys', async () => {
    const v = await toManager(routes(images()));
    await v.until('[x] Database images Daily update to the newest build of the same version at 05:00 UTC');
    const text = flat(v.frame());
    expect(text).toContain('Next run: 2026-12-20 05:00 UTC');
    expect(text).toContain('Last run: 2026-12-19 05:00 UTC, finished 05:03: 1 updated, 1 already current, 2 skipped.');
    for (const r of RESULTS) expect(text).toContain(`${r.text}.`);
    expect(text).toContain('Space Database images');
    expect(text).toContain('Left/Right Hour');
  });

  it('off keeps the hour shown and no next run', async () => {
    const v = await toManager(routes(images({ enabled: false, nextRunAt: null })));
    await v.until("[ ] Database images Off: images move only with U on a bot's Database screen (daily time 05:00 UTC)");
    expect(flat(v.frame())).not.toContain('Next run:');
  });

  it('none yet, running, cut short and stopped by off', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ lastRun: null }, 'Last run: none yet.'],
      [{ running: true, lastRun: run({ state: 'running', endedAt: undefined, results: [] }) }, 'Last run: 2026-12-19 05:00 UTC, running.'],
      [{ running: false, lastRun: run({ state: 'running', endedAt: undefined, results: [] }) }, 'Last run: 2026-12-19 05:00 UTC, cut short by a manager restart; the databases it had not reached are tried at the next run.'],
      [{ lastRun: run({ state: 'stopped', endedAt: '2026-12-19T05:01:00.000Z', stopReason: 'the setting was turned off during the run', results: [] }) }, 'Last run: 2026-12-19 05:00 UTC, stopped at 05:01 because the setting was turned off; the databases it had not reached were left as they are.'],
    ];
    for (const [over, line] of cases) {
      const v = await toManager(routes(images(over)));
      await v.until(line);
      for (const o of opened.splice(0)) {
        o.unmount();
        o.session.stop();
      }
    }
  });

  it('a read error hides the row and its keys', async () => {
    const error = 'The database image setting cannot be read (db-image-updates.json: Unexpected end of JSON input; the damaged bytes are kept beside it as db-image-updates.json.corrupt-x); no automatic run starts until the setting is saved again';
    const v = await toManager(routes(refused(500, { success: false, error })));
    await v.until(`Could not read the database image setting: ${error}`);
    expect(flat(v.frame())).not.toContain('[x] Database images');
    expect(flat(v.frame())).not.toContain('Space Database images');
    await v.press(' ');
    await tick(100);
    expect(v.puts()).toEqual([]);
  });

  it('Space sends one PUT with enabled flipped; a running run turned off gives its notice', async () => {
    const f = routes(images()).on('PUT', IMAGES, ok({ success: true, enabled: false, hour: 5, running: true }));
    const v = await toManager(f);
    await v.until('[x] Database images');
    await v.press(' ');
    await v.until('Database image updates saved: off. The run in progress stops after the database it is working on.');
    expect(v.puts()).toEqual([{ enabled: false }]);
  });

  it('Space on an off setting saves on with the hour named', async () => {
    const f = routes(images({ enabled: false })).on('PUT', IMAGES, ok({ success: true, enabled: true, hour: 5, running: false }));
    const v = await toManager(f);
    await v.until('[ ] Database images');
    await v.press(' ');
    await v.until('Database image updates saved: on, daily at 05:00 UTC.');
    expect(v.puts()).toEqual([{ enabled: true }]);
  });

  it('two Right presses show the draft and send one PUT { hour: 7 } after the save delay', async () => {
    const h = held();
    const f = routes(images()).on('PUT', IMAGES, () => h.answer());
    const v = await toManager(f);
    await v.until('[x] Database images');
    await v.press(RIGHT, RIGHT);
    await v.until('at 07:00 UTC (not saved yet)');
    expect(v.puts()).toEqual([]);
    for (const end = Date.now() + WAIT_MS; Date.now() < end && v.puts().length === 0;) await tick(20);
    expect(v.puts()).toEqual([{ hour: 7 }]);
    h.release(ok({ success: true, enabled: true, hour: 7, running: false }));
    await v.until('Database image updates saved: on, daily at 07:00 UTC.');
    await tick(300);
    expect(v.puts()).toHaveLength(1);
  });

  it('an hour moved while a save runs stays and is saved after it; Space during the save says so and sends nothing', async () => {
    const h = held();
    let n = 0;
    const f = routes(images()).on('PUT', IMAGES, () => (n++ === 0 ? h.answer() : ok({ success: true, enabled: false, hour: 7, running: false })));
    const v = await toManager(f);
    await v.until('[x] Database images');
    await v.press(' ');
    for (const end = Date.now() + WAIT_MS; Date.now() < end && v.puts().length === 0;) await tick(20);
    await v.press(' ');
    await v.until('The database image setting is still being saved; press Space again once it answers.');
    await v.press(RIGHT, RIGHT);
    await v.until('at 07:00 UTC (not saved yet)');
    h.release(ok({ success: true, enabled: false, hour: 5, running: false }));
    await v.until('Database image updates saved: off.');
    for (const end = Date.now() + WAIT_MS; Date.now() < end && v.puts().length < 2;) await tick(20);
    expect(v.puts()).toEqual([{ enabled: false }, { hour: 7 }]);
    await tick(300);
    expect(v.puts()).toHaveLength(2);
  });

  it('a lost answer says can\'t confirm; a refusal shows the route error', async () => {
    const answers: Array<[Reply, string]> = [
      [noAnswer(), "can't confirm whether the setting was saved: connect ECONNREFUSED 127.0.0.1:8080; R reads it again."],
      [refused(500, { success: false, error: 'The setting was not saved: EACCES: permission denied' }), 'The setting was not saved: EACCES: permission denied'],
    ];
    for (const [reply, text] of answers) {
      const f = routes(images()).on('PUT', IMAGES, () => reply);
      const v = await toManager(f);
      await v.until('[x] Database images');
      await v.press(' ');
      await v.until(text);
      for (const o of opened.splice(0)) {
        o.unmount();
        o.session.stop();
      }
    }
  });

  it('leaving with an hour not saved says so', async () => {
    const f = routes(images()).on('PUT', IMAGES, ok({ success: true, enabled: true, hour: 6, running: false }));
    const v = await toManager(f);
    await v.until('[x] Database images');
    v.session.managerHourSaveMs = 60_000;
    await v.press(RIGHT);
    await v.until('at 06:00 UTC (not saved yet)');
    await v.press(ESC);
    await v.until('The database image hour 06:00 was not saved.');
    expect(v.puts()).toEqual([]);
  });
});

describe('NM74 the dbm verbs', () => {
  function client() {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    return {
      calls,
      request: async (method: string, path: string, opts: { body?: unknown } = {}) => {
        calls.push({ method, path, body: opts.body });
        return { status: 200, ok: true, body: { success: true } };
      },
    };
  }
  const run = async (argv: string[]) => {
    const c = client();
    const { positionals, flags } = parseArgs([...argv, '--json']);
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    let thrown: string | null = null;
    try {
      await dispatch(c as never, positionals, flags);
    } catch (e) {
      thrown = (e as Error).message;
    } finally {
      out.mockRestore();
      err.mockRestore();
      exit.mockRestore();
    }
    return { calls: c.calls, thrown };
  };

  it('db-images reads, db-images-set sends the switch and the hour, and a bad hour is refused before any request', async () => {
    expect((await run(['manager', 'db-images'])).calls).toEqual([{ method: 'GET', path: IMAGES, body: undefined }]);
    expect((await run(['manager', 'db-images-set', '--on', '--hour', '6'])).calls).toEqual([{ method: 'PUT', path: IMAGES, body: { enabled: true, hour: 6 } }]);
    expect((await run(['manager', 'db-images-set', '--off'])).calls).toEqual([{ method: 'PUT', path: IMAGES, body: { enabled: false } }]);
    for (const argv of [['--on', '--hour', '25'], ['--on', '--hour', 'x'], [], ['--on', '--off']]) {
      const r = await run(['manager', 'db-images-set', ...argv]);
      expect(r.calls, argv.join(' ')).toEqual([]);
      expect(r.thrown).toBe('exit 2');
    }
  });
});

describe('NM74 the auto-update hour names the manager\'s zone', () => {
  it('Preferred hour carries the zone the bot list named', async () => {
    const row = botRow({ status: 'running', sourceId: 's1', source: { id: 's1', url: 'https://github.com/acme/coolbot.git' }, autoUpdate: true, autoUpdateInterval: 86_400_000, autoUpdateHour: 4 });
    const f = fake()
      .on('GET', '/api/bots', ok({ success: true, bots: [row], deploymentMode: 'docker', portBind: { bind: '127.0.0.1', loopback: true }, timeZone: 'America/Sao_Paulo' }))
      .on('GET', '/api/sources', sourceList([gitSource()]));
    const session = new Session(f.client, () => T0);
    await session.refresh();
    const view = render(createElement(App, { machine: 'box1', session, onHandOff: vi.fn(), now: () => T0, databaseOptions: { timeZone: 'UTC' } }));
    opened.push({ unmount: () => view.unmount(), session });
    await tick();
    const frame = () => flat(view.lastFrame() ?? '');
    view.stdin.write('\r');
    await tick();
    for (const end = Date.now() + WAIT_MS; Date.now() < end && !frame().includes('Source and updates of mybot');) {
      view.stdin.write('n');
      await tick(50);
    }
    for (const end = Date.now() + WAIT_MS; Date.now() < end && !frame().includes('Preferred hour 04:00 America/Sao_Paulo');) await tick(20);
    expect(frame()).toContain('Preferred hour 04:00 America/Sao_Paulo');
  });
});

describe('NM74 U sends the digest its question answered', () => {
  it('updateDbImage carries only when given', async () => {
    const f = fake().on('POST', '/api/bots/b1/database/image', ok({ success: true, restarted: true }));
    const digest = `postgres@sha256:${'e'.repeat(64)}`;
    await updateDbImage(f.client, 'b1', 'main', digest);
    await updateDbImage(f.client, 'b1', 'main');
    expect(f.calls.map((c) => c.body)).toEqual([{ which: 'main', confirm: true, only: digest }, { which: 'main', confirm: true }]);
  });

  it('NM111: the confirmed update goes to the image route of the bot\'s database, and its answer comes back', async () => {
    const f = fake().on('POST', '/api/bots/b1/database/image', ok({ success: true, restarted: true }));
    const answer = await updateDbImage(f.client, 'b1', 'main');
    expect(f.paths()).toEqual(['POST /api/bots/b1/database/image']);
    expect(answer).toEqual({ ok: true, value: { success: true, restarted: true } });
  });

  it('the question\'s Y on the Database screen sends the previewed to.image', async () => {
    const B = '/api/bots/b1';
    const digest = `postgres@sha256:${'e'.repeat(64)}`;
    const f = fake()
      .on('GET', '/api/bots', ok({ success: true, bots: [mainBot()], deploymentMode: 'docker', portBind: { bind: '127.0.0.1', loopback: true }, timeZone: 'America/Sao_Paulo' }))
      .on('GET', '/api/bots/fleet/orphan-backups', orphansBody())
      .on('GET', `${B}/maintenance`, maintenanceBody())
      .on('GET', `${B}/memory`, memoryBody())
      .on('GET', `${B}/fleet-connections`, connectionsBody())
      .on('GET', `${B}/fleet-replica`, replicaBody())
      .on('GET', `${B}/fleet-backups`, backupsBody([]))
      .on('GET', `${B}/fleet-replication`, replicationOn())
      .on('GET', `${B}/fleet-switch`, switchBody())
      .on('POST', `${B}/database/image`, (body) => ((body as { confirm?: boolean }).confirm
        ? ok({ success: true, restarted: true, message: 'done' })
        : ok({ success: true, container: 'smdb-db-b1', from: { image: `postgres@sha256:${'d'.repeat(64)}`, version: '16.4' }, to: { image: digest, version: '16.6' }, same: false, bots: ['mybot'], copiesFirst: false })));
    const session = new Session(f.client, () => T0);
    await session.refresh();
    const view = render(createElement(App, { machine: 'box1', session, onHandOff: vi.fn(), now: () => T0, databaseOptions: { everyMs: 60_000, limitMs: 2000, env: { HOST_DATA_DIR: '/srv' }, timeZone: 'UTC' } }));
    (view.stdout as unknown as { rows: number }).rows = 80;
    Object.defineProperty(view.stdout, 'columns', { value: 160, configurable: true });
    view.stdout.emit('resize');
    opened.push({ unmount: () => { view.unmount(); session.held.database?.close(); }, session });
    await tick();
    const frame = () => flat(view.lastFrame() ?? '');
    const until = async (text: string) => {
      for (const end = Date.now() + WAIT_MS; Date.now() < end && !frame().includes(text);) await tick(20);
      expect(frame()).toContain(text);
    };
    view.stdin.write('\r');
    await until('Name mybot');
    for (const end = Date.now() + WAIT_MS; Date.now() < end && !frame().includes('Database: mybot');) {
      view.stdin.write('d');
      await tick(50);
    }
    await until('[x] Backups Daily backup and test restore at 04:00 America/Sao_Paulo');
    view.stdin.write('u');
    for (const end = Date.now() + WAIT_MS; Date.now() < end && !f.calls.some((c) => c.method === 'POST' && (c.body as { confirm?: boolean }).confirm !== true);) await tick(20);
    for (let i = 0; i < 40 && !f.calls.some((c) => (c.body as { confirm?: boolean })?.confirm === true); i++) {
      view.stdin.write('y');
      await tick(50);
    }
    const sent = f.calls.find((c) => c.method === 'POST' && (c.body as { confirm?: boolean }).confirm === true);
    expect(sent?.body).toEqual({ which: 'main', confirm: true, only: digest });
  });
});
