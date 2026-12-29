// The ways on of a replaced main and of two mains (fleetSwitch.waysOn): each named way is pressed for real up to the
// point where its own admission has passed, and each admission, when it changes alone, changes the texts.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm154-ways-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, compose: true, envCorrupt: false, companion: true };
});

vi.mock('child_process', async (o) => (await import('./switch-harness')).childProcessMock(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./switch-harness')).dbLoginMock(await o()));
vi.mock('../../src/docker/containerManager', async (o) => ({
  ...(await import('./switch-harness')).containerManagerMock(await o()),
  deployedComposeExists: () => tmp.compose,
  runningNonSidecarContainers: async () => [],
}));
vi.mock('../../src/instance/fleetBackup', async (o) => (await import('./switch-harness')).fleetBackupMock(await o()));
vi.mock('../../src/instance/fleetJoin', async (o) => (await import('./switch-harness')).fleetJoinMock(await o()));
vi.mock('../../src/instance/appHookClient', async (o) => {
  const real = await o<typeof import('../../src/instance/appHookClient')>();
  return { ...(await import('./switch-harness')).appHookMock(real), capabilityRefusal: real.capabilityRefusal };
});
vi.mock('../../src/instance/backupCheck', async (o) => (await import('./switch-harness')).backupCheckMock(await o()));
vi.mock('../../src/env/manager', async (o) => {
  const { ENV, envMock } = await import('./switch-harness');
  return { ...envMock(await o()), getEnvVarsWithStatus: () => ({ vars: { ...ENV }, corrupt: tmp.envCorrupt, undecryptable: [] }) };
});
vi.mock('../../src/config/appCapabilities', async (o) => {
  const caps = (await import('./switch-harness')).capsMock(await o()) as { findAppCapabilities: () => object };
  return { ...caps, findAppCapabilities: () => (tmp.companion ? caps.findAppCapabilities() : { hooks: { port: 3000, basePath: '/hooks' } }) };
});
// volumeState runs the real docker synchronously, which a test machine may not have.
vi.mock('../../src/docker/dockerClient', async (o) => ({
  ...(await o<typeof import('../../src/docker/dockerClient')>()),
  volumeState: () => 'absent',
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => undefined }));

import * as fs from 'fs';
import * as path from 'path';
import type { Bot } from '../../src/cli/tui/api';
import { switchBadges } from '../../src/cli/tui/dbtext';
import { encodeJoinCode } from '../../src/config/joinCode';
import * as containerManager from '../../src/docker/containerManager';
import { backupDir } from '../../src/instance/backupFiles';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { releaseFleetBackupBusy } from '../../src/instance/fleetBackupGuards';
import { stopReceive } from '../../src/instance/fleetMove';
import * as fleetReplica from '../../src/instance/fleetReplica';
import { decommissionFleetDb, reseedStalePrimary } from '../../src/instance/fleetReplica';
import { cancelHandOver, keepThisMain, mainAdmission, rejoinComposed, resetSwitchState, switchView, SWITCH_TIMING, waysOn } from '../../src/instance/fleetSwitch';
import { switchStartRefusal, switchStateRefusal } from '../../src/instance/switchSql';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { writeDumpMeta } from './restore-fake';
import { COPY_PEM, fakeJoin, h, mainFixture, resetHarness, seedDbs, stored, writeRegistry } from './switch-harness';

const AT = '2026-12-20T09:30:00.000Z';
const OFF = { state: 'off', message: '', orderedAt: AT, settled: true, hook: 'confirmed', login: 'blocked', savedByBot: 'maintenance', held: { state: 'yes' } };
const DUMP = 'pre-receive-2026-10-28T12-00-00-000Z.dump';
const W = { machine: 'b.example', host: 'b.example', port: 5450, at: AT, cert: COPY_PEM };
const REPLACED = { replacedBy: { ...W, generation: 5, own: 3, since: null } };
const CONFLICT = { mainConflict: { ...W, generation: 3 } };
const REJOIN = 'rejoin this machine as a copy';
const KEEP = 'press Keep this machine as the main';
const DECOMMISSION = "decommission this database and add a live copy with that main's join code";
const RESTORE = `restore the dump ${DUMP} with the bot in Maintenance or Off`;
const BUILD = 'press Build, since this instance has no deployed compose file,';
const STORE = 'restore the env store of this instance, which cannot be read,';
const NOTICE = { fleetRestoreError: { file: 'r.dump', text: 'x', at: AT, doubt: true } };

const STREAM = { mode: 'stream', slot: 'slot_c', machine: 'copy.example', generation: 4, at: AT };
const ADDRESSED = { ...STREAM, host: 'copy.example', port: 5434, cert: COPY_PEM };
const PUSH = { mode: 'push', machine: 'srv', host: 'srv.example', port: 5440, generation: 4, pushId: 'p1', at: AT };
const RECEIVE = { startedAt: AT, expiresAt: '2030-01-01T00:00:00.000Z', safetyDump: DUMP, pushId: 'p2', priorIds: [], dbOid: '16384', copies: [], generation: 3 };
const BROKEN = { at: AT, safetyDump: DUMP, copies: [], generation: 3 };

const bot = () => containerManager.getBot('a')!;
const set = (db: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  writeRegistry({ a: mainFixture({ maintenance: OFF, fleetDb: { ...(mainFixture().fleetDb as object), ...db }, ...over }) });

beforeEach(() => {
  resetHarness({ app: false });
  resetSwitchState();
  releaseFleetBackupBusy('a');
  seedDbs();
  Object.assign(tmp, { compose: true, envCorrupt: false, companion: true });
  SWITCH_TIMING.catchUpMs = 60;
  SWITCH_TIMING.pollMs = 5;
  fs.rmSync(backupDir('a'), { recursive: true, force: true });
  fs.mkdirSync(backupDir('a'), { recursive: true });
  fs.writeFileSync(path.join(backupDir('a'), DUMP), 'dump');
  writeDumpMeta(backupDir('a'), DUMP, undefined, { file: 'other.dump' });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

// ─── Each press, up to the first step past its admission ───

const CERT = 'the certificate was not read';
const PAST_REJOIN = { success: false, error: CERT };
const noCert = () => { h.cert = { ok: false, kind: 'unreachable', reason: 'x', text: CERT }; };
async function restores(): Promise<void> {
  const q = await fleetBackup.restoreFleetBackup('a', DUMP);
  expect(q.error).toMatch(/names the dump other\.dump, so it does not describe this dump/);
}
const PRESS: Array<[RegExp, () => Promise<unknown>]> = [
  [/^stop the bot here$/, async () => writeRegistry({ a: { ...stored('a'), status: 'stopped' } })],
  [/^press Build, since this instance has no deployed compose file,$/, async () => {
    expect([tmp.compose, tmp.envCorrupt, containerManager.buildPreflightRefusal('a')]).toEqual([false, false, null]);
    tmp.compose = true;
  }],
  [/^restore the env store of this instance, which cannot be read,$/, async () => { expect(tmp.envCorrupt).toBe(true); tmp.envCorrupt = false; }],
  [/^press Stop receiving$/, async () => expect(await stopReceive('a')).toMatchObject({ success: true })],
  [/^press Cancel the (hand-over|move)$/, async () => {
    const q = await cancelHandOver('a');
    expect(q.success ? q : await cancelHandOver('a', true, q.confirmRead)).toMatchObject({ success: true });
  }],
  [/^dismiss the restore notice$/, async () => expect(fleetBackup.dismissShownRestoreNotice('a', AT)).toEqual({ dismissed: true })],
  [/^rejoin this machine as a copy$/, async () => { noCert(); expect(await rejoinComposed('a')).toEqual(PAST_REJOIN); }],
  [/^rejoin this machine as a copy with b\.example's join code$/, async () => {
    noCert();
    const code = encodeJoinCode(fakeJoin({ host: 'b.example', port: 5450, machine: 'b.example', db: 'app', app: { user: 'app', password: 'apppass' } }));
    expect(await reseedStalePrimary(bot(), code, undefined, undefined)).toEqual(PAST_REJOIN);
  }],
  [/^decommission this database and add a live copy with /, async () => {
    h.dbStart = { success: false, error: 'the port is in use' };
    expect((await decommissionFleetDb('a')).error).toMatch(/^Refused, nothing was destroyed: the database did not come up for the pre-decommission dump: the port is in use/);
  }],
  [/^press Keep this machine as the main$/, async () => expect(await keepThisMain('a')).toMatchObject({ success: false, needsConfirm: true })],
  [/^restore (the dump \S+|a dump) with the bot in Maintenance or Off$/, restores],
];
async function press(text: string): Promise<void> {
  for (const step of text.split(' and then ')) {
    const known = PRESS.find(([re]) => re.test(step));
    if (!known) throw new Error(`no press for: ${step}`);
    await known[1]();
  }
}

const CANCEL = (what: string) => `press Cancel the ${what} and then ${KEEP}`;
/** The records of a state, the text beside a replacement, and beside a second main where it differs. */
const STATES: Array<[string, Record<string, unknown>, Record<string, unknown>, string, string?]> = [
  ['nothing else', {}, {}, KEEP],
  ['a receive', { receive: RECEIVE }, {}, `press Stop receiving and then ${KEEP}`],
  ['a hand-over not finished', { handover: { ...ADDRESSED, phase: 'waiting' } }, {}, CANCEL('hand-over')],
  ['a hand-over', { handover: { ...ADDRESSED, phase: 'stopped' } }, {}, CANCEL('hand-over')],
  ['a hand-over without an address', { handover: { ...STREAM, phase: 'stopped' } }, {}, KEEP],
  ['a push not finished', { handover: { ...PUSH, phase: 'pushing' } }, {}, CANCEL('move'), KEEP],
  ['a push that finished', { handover: { ...PUSH, phase: 'done' } }, {}, KEEP],
  ['a backup for a move', { handover: { mode: 'file', file: 'x.dump', phase: 'done', at: AT } }, {}, CANCEL('move')],
  ['a broken push here', { pushBroken: BROKEN }, {}, RESTORE, KEEP],
  ['a receive over a broken push', { receive: { ...RECEIVE, dbOid: '' }, pushBroken: BROKEN }, {}, `press Stop receiving and then ${RESTORE}`, `press Stop receiving and then ${KEEP}`],
  ['a restore notice', {}, NOTICE, `dismiss the restore notice and then ${KEEP}`],
  ['a notice of a new, empty database, which stays until a restore', {}, { fleetRestoreError: { ...NOTICE.fleetRestoreError, aside: true } }, 'restore a dump with the bot in Maintenance or Off'],
];
const CASES = STATES.flatMap(([name, db, over, replaced, second = replaced]) => [
  { name: `${name}, replaced`, db: { ...db, ...REPLACED }, over, stay: replaced },
  { name: `${name}, two mains`, db: { ...db, ...CONFLICT }, over, stay: second },
]);

describe('each way that is named is admitted by its own action', () => {
  it.each(CASES)('$name: to follow the other main', async ({ db, over }) => {
    set(db, over);
    expect(waysOn(bot()).follow?.text).toBe(REJOIN);
    await press(REJOIN);
  });
  it.each(CASES)('$name: to go on here', async ({ db, over, stay }) => {
    set(db, over);
    expect(waysOn(bot()).stay?.text).toBe(stay);
    await press(stay);
  });
  it('the bot runs: the stop is named first for the ways that a running bot refuses', async () => {
    set(REPLACED, { status: 'running' });
    expect((await rejoinComposed('a')).error).toMatch(/^Stop the instance first/);
    const { follow, stay } = waysOn(bot());
    expect([follow?.text, stay?.text]).toEqual([`stop the bot here and then ${REJOIN}`, KEEP]);
    await press(follow!.text);
  });
});

describe('one admission changes alone: the texts follow it', () => {
  const REPLACED_NO_CERT = { replacedBy: { ...REPLACED.replacedBy, cert: undefined } };
  it.each([
    ['the recorded main has no certificate, so only a pasted code reaches it', () => set(REPLACED_NO_CERT), `${REJOIN} with b.example's join code`, KEEP, async () => expect((await rejoinComposed('a')).error).toMatch(/^No main is recorded to rejoin/)],
    ['no compose is deployed', () => { set(REPLACED); tmp.compose = false; }, `${BUILD} and then ${REJOIN}`, `${BUILD} and then ${KEEP}`, async () => expect((await rejoinComposed('a')).error).toMatch(/^Install\/build the instance first/)],
    ['the env store does not read', () => { set(REPLACED); tmp.envCorrupt = true; }, `${STORE} and then ${REJOIN}`, KEEP, async () => expect((await rejoinComposed('a')).error).toMatch(/^The env store for this instance cannot be read/)],
    ['neither the compose nor the env store is there, and a Build reads the store', () => { set(REPLACED); Object.assign(tmp, { compose: false, envCorrupt: true }); }, `${STORE} and then ${BUILD} and then ${REJOIN}`, `${STORE} and then ${BUILD} and then ${KEEP}`, async () => expect((await rejoinComposed('a')).error).toMatch(/^Install\/build the instance first/)],
    ['no compose is deployed and the bot runs', () => { set(REPLACED, { status: 'running' }); tmp.compose = false; }, `${BUILD} and then stop the bot here and then ${REJOIN}`, `${BUILD} and then ${KEEP}`, async () => expect((await rejoinComposed('a')).error).toMatch(/^Stop the instance first/)],
    ['the app has no capability record', () => { set(REPLACED); tmp.companion = false; }, undefined, KEEP, async () => {
      expect((await rejoinComposed('a')).error).toBe('This app declares no managed database companion');
      expect((await decommissionFleetDb('a')).error).toMatch(/its app declares no capability record/);
    }],
  ])('%s', async (_n, change, follow, stay, refused) => {
    change();
    await refused();
    const ways = waysOn(bot());
    expect(ways.follow?.text).toBe(follow);
    expect(ways.stay?.text).toBe(stay);
    if (follow) await press(follow);
    change();
    await press(stay);
  });

  it('no compose is deployed: every text says the Build first', () => {
    set(REPLACED);
    tmp.compose = false;
    expect(switchStartRefusal(bot())).toBe(`b.example replaced this database as the main, so the bot does not start here; ${BUILD} and then ${REJOIN}, or ${KEEP}`);
    expect(switchView(bot()).lines.at(-1)).toContain(` Press Build, since this instance has no deployed compose file, and then ${REJOIN}. To keep this database instead, ${BUILD} and then ${KEEP}; it says what it found before it acts.`);
    set(CONFLICT);
    expect(switchView(bot()).lines.at(-1)).toContain(` Press Build, since this instance has no deployed compose file, and then ${KEEP}, which says what it found, asks, `);
  });

  /** No compose file, and a Delete that did not finish refuses the Build. */
  const noBuild = (db: Record<string, unknown>, over: Record<string, unknown> = {}) => {
    set(db, { ...over, lane: { op: 'delete', keepData: true, startedAt: AT, step: 'delete' } });
    tmp.compose = false;
    expect(containerManager.buildPreflightRefusal('a')?.error).toBe(DELETING);
  };
  const DELETING = 'A Delete of this instance (keeping its data) did not finish, so its containers, image or compose may already be gone; Build is refused until Delete is run again';
  const WHILE = `while this database runs (a stopped one needs a Build first, which is refused now: ${DELETING}), `;

  it.each([
    ['nothing else', {}, KEEP],
    ['a backup for a move', { handover: { mode: 'file', file: 'x.dump', phase: 'done', at: AT } }, CANCEL('move')],
  ])('no compose is deployed and the Build is refused too, with %s: Keep is named for a database that runs, and only there it is admitted', async (_n, db, presses) => {
    noBuild({ ...REPLACED, ...db });
    expect((await rejoinComposed('a')).error).toMatch(/^Install\/build the instance first/);
    expect(waysOn(bot())).toEqual({ follow: null, stay: { kind: 'keep', first: '', text: `${WHILE}${presses}` }, closed: '' });
    expect(switchStartRefusal(bot())).toMatch(/so the bot does not start here; while this database runs \(/);
    await press(presses);
    h.sidecar['a-pg'] = false;
    h.dbStart = { success: false, error: 'Deployed compose not found' };
    expect((await keepThisMain('a')).text).toBe("This machine's database is stopped and did not start (Deployed compose not found), so this machine was not kept as the main and nothing was changed");
  });

  it('no compose is deployed and the Build is refused too: the lines on the Database screen say the same', () => {
    noBuild(REPLACED);
    expect(switchView(bot()).lines.at(-1)).toContain(` To keep this database instead, ${WHILE}${KEEP}; it says what it found before it acts.`);
    noBuild(CONFLICT);
    expect(switchView(bot()).lines.at(-1)).toContain(` W${WHILE.slice(1)}${KEEP}, which says what it found, asks, `);
  });

  it('no compose is deployed, the Build is refused, and an unfinished removal refuses Keep: every way is refused', async () => {
    noBuild({ ...REPLACED, retiringAt: AT });
    expect((await keepThisMain('a')).success).toBe(false);
    expect(waysOn(bot())).toEqual({ follow: null, stay: null, closed: `every way on is refused now: ${DELETING}` });
  });

  it('a migration that ends for this text is not named as what refuses the Build of a missing compose file', () => {
    set(REPLACED, { migrate: { to: 'file', from: 'postgres', phase: 'preparing', startedAt: AT, text: 'x' } });
    tmp.compose = false;
    expect(containerManager.buildPreflightRefusal('a')?.error).toMatch(/^A data migration to JSON files is open on this bot; Update waits until it ends/);
    expect(switchStartRefusal(bot(), { laneOver: true })).toBe(`b.example replaced this database as the main, so the bot does not start here; ${BUILD} and then ${REJOIN}, or ${KEEP}`);
  });

  it('a broken push here whose restore is refused too: only the rejoin is left', async () => {
    set({ ...REPLACED, pushBroken: BROKEN });
    tmp.envCorrupt = true;
    expect((await fleetBackup.restoreFleetBackup('a', DUMP)).error).toMatch(/^The env store for this instance cannot be read/);
    expect(waysOn(bot())).toMatchObject({ follow: { text: `${STORE} and then ${REJOIN}` }, stay: null });
  });

  it('a restore notice on a main that nothing replaced: Keep names the restore and the dismissal only while each is open', async () => {
    const LEAD = 'A restore of r.dump has not finished cleanly here (its notice is on the Database screen), so this machine was not kept as the main and nothing was changed. ';
    const ASIDE = { fleetRestoreError: { ...NOTICE.fleetRestoreError, aside: true } };
    const text = async () => (await keepThisMain('a')).text;
    set({}, NOTICE);
    expect(await text()).toBe(`${LEAD}Restore a dump again or dismiss the notice first.`);
    set({}, ASIDE);
    expect(fleetBackup.dismissShownRestoreNotice('a', AT).dismissed).toBe(false);
    expect(await text()).toBe(`${LEAD}Restore a dump again first.`);
    tmp.envCorrupt = true;
    expect(await text()).toContain(`${LEAD}The notice stays until a dump is restored, and a restore is refused now: The env store for this instance cannot be read`);
    set({}, NOTICE);
    expect(await text()).toBe(`${LEAD}Dismiss the notice first.`);
  });

  it('an unfinished removal: Keep is refused, the rejoin finishes it', async () => {
    set({ ...REPLACED, retiringAt: AT });
    expect((await keepThisMain('a')).success).toBe(false);
    expect(waysOn(bot())).toMatchObject({ follow: { text: REJOIN }, stay: null });
    await press(REJOIN);
  });

  it('a migration is open: every way is refused, and the texts say what has to end first', async () => {
    set(REPLACED, { migrate: { to: 'file', from: 'postgres', phase: 'waiting', startedAt: AT, text: 'x' } });
    const FIRST = 'A data migration to JSON files is open on this bot, so its database setup cannot change until it ends';
    expect((await keepThisMain('a')).text).toContain(FIRST);
    expect(waysOn(bot())).toEqual({ follow: null, stay: null, closed: `every way on is refused now: ${FIRST}` });
    expect(switchStartRefusal(bot())).toBe(`b.example replaced this database as the main, so the bot does not start here; every way on is refused now: ${FIRST}`);
    expect(switchView(bot()).lines.at(-1)).toContain(`so nothing writes to it. Every way on is refused now: ${FIRST}.`);
    // The migration writes this refusal into its own end, so its record does not close the ways.
    expect(switchStartRefusal(bot(), { laneOver: true })).toBe(`b.example replaced this database as the main, so the bot does not start here; ${REJOIN}, or ${KEEP}`);
  });
});

describe('every text takes the same words', () => {
  const clause = (stay: string) => `${REJOIN}, or ${stay}`;
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  it.each([
    ['nothing else', {}, {}, KEEP],
    ['a restore notice', {}, NOTICE, `dismiss the restore notice and then ${KEEP}`],
    ['a broken push here', { pushBroken: BROKEN }, {}, RESTORE],
  ])('replaced, with %s', (_n, db, over, stay) => {
    set({ ...REPLACED, ...db }, over);
    expect(switchStateRefusal(bot(), 'running')).toBe(`b.example replaced this database as the main, so Running would start the bot on an old database. ${cap(clause(stay))}; nothing was changed`);
    expect(switchStartRefusal(bot())).toBe(`b.example replaced this database as the main, so the bot does not start here; ${clause(stay)}`);
    expect(mainAdmission(bot(), { replication: false, noun: 'push' })).toBe(`Another database replaced this one as the main; ${clause(stay)}; nothing was changed`);
  });
  it.each([
    ['nothing else', {}, {}, KEEP],
    ['a backup for a move', { handover: { mode: 'file', file: 'x.dump', phase: 'done', at: AT } }, {}, CANCEL('move')],
  ])('two mains, with %s', (_n, db, over, stay) => {
    set({ ...CONFLICT, ...db }, over);
    expect(mainAdmission(bot(), { replication: false, noun: 'push' })).toBe(`Two databases accept writes as the main; choose one first: ${clause(stay)}; nothing was changed`);
  });
  it.each([
    ['a finished push', { ...PUSH, phase: 'done' }, 'srv', 'a push to srv', KEEP],
    ['a hand-over', { ...ADDRESSED, phase: 'stopped' }, 'copy.example', 'a hand-over to copy.example', CANCEL('hand-over')],
    ['a backup for a move', { mode: 'file', file: 'x.dump', phase: 'done', at: AT }, 'another machine', 'a backup made for a move', CANCEL('move')],
  ])('%s beside another main: Start and State name what the records admit', async (_n, handover, machine, move, stay) => {
    for (const [mark, beside] of [[REPLACED, 'b.example replaced this database as the main'], [CONFLICT, 'two databases of this bot are mains with the same generation']] as const) {
      set({ ...mark, handover });
      expect(switchStartRefusal(bot())).toBe(`This machine handed its main database to ${machine}, and ${beside}, so the bot does not start here; ${clause(stay)}`);
      expect(switchStateRefusal(bot(), 'off')).toBe(`This machine handed its main database to ${machine} (${move}), and ${beside}, so its state cannot change now. ${cap(clause(stay))}; nothing was changed`);
      await press(stay);
    }
    set({ handover });
    expect(switchStartRefusal(bot())).toBe(`This machine handed its main database to ${machine}, so the bot does not start here; rejoin it as a copy, or cancel the move`);
  });
  it('two mains whose rejoin is refused: the line does not offer it', () => {
    set(CONFLICT);
    expect(switchView(bot()).lines.at(-1)).toMatch(/ Or rejoin this machine as a copy of b\.example, which replaces this database after a dump of it\.$/);
    tmp.companion = false;
    expect(switchView(bot()).lines.at(-1)).toMatch(/ the bot's login here opens only in Running\.$/);
  });

  it.each([
    ['nothing else', {}, `${cap(REJOIN)}. To keep this database instead, ${KEEP}; it says what it found before it acts.`],
    ['a broken push here', { pushBroken: BROKEN }, `${cap(REJOIN)}. Keep this machine as the main is refused now, because a push into this database did not finish: ${RESTORE}.`],
  ])('the badge of the terminal reads as the line of the Database screen, with %s', async (_n, db, ways) => {
    set({ ...REPLACED, ...db });
    const router = createBotRoutes({ clients: new Set() } as any);
    const layer = (router as any).stack.find((l: any) => l.route?.path === '/' && l.route.methods.get);
    const res: any = { status: () => res, json: (b: unknown) => { res.body = b; return res; } };
    await layer.route.stack.at(-1).handle({ params: {}, query: {} }, res);
    const served = res.body.bots[0] as Bot;
    const badges = switchBadges(served);
    expect(badges[0]).toEqual({ text: 'Replaced by b.example', title: `b.example replaced this database as the main (generation 5). ${ways}`, danger: true });
    expect(switchView(bot()).lines.find(l => l.startsWith('b.example replaced'))).toContain(` ${ways}`);
    if ('pushBroken' in db) expect(badges[1].title).toMatch(/ and did not finish, so the bot cannot run on it\.$/);
  });

  it('a restore over a replacement that answers as the main names the rejoin only while it is open', async () => {
    set(REPLACED);
    h.peer = () => ({ kind: 'writable', systemId: '7001', timeline: 2, gen: { generation: 5, machine: 'b.example', since: null }, receiveMark: false }) as any;
    writeDumpMeta(backupDir('a'), DUMP);
    const LEAD = 'b.example (b.example:5450) replaced this database as the main and accepts writes now with generation 5, so a restore here would make a second main';
    const TAIL = '. If the bot is to go on here all the same, stop the bot on b.example with "Also stop its database" ticked (if it is stopped already, stop its database on b.example), then restore again (nothing was changed)';
    expect((await fleetBackup.restoreFleetBackup('a', DUMP)).error).toBe(`${LEAD}; ${REJOIN} instead${TAIL}`);
    tmp.compose = false;
    expect((await fleetBackup.restoreFleetBackup('a', DUMP)).error).toBe(`${LEAD}; ${BUILD} and then ${REJOIN} instead${TAIL}`);
  });

  it('Cancel of a finished push beside a replacement: what Keep needs first is named, and a rejoin only while it is open', async () => {
    const done = { ...REPLACED, handover: { ...PUSH, phase: 'done' } };
    const LEAD = 'b.example is recorded here as the main that replaced this database, so the push was not cancelled and nothing was changed. ';
    set(done);
    expect((await cancelHandOver('a')).text).toBe(`${LEAD}Press Keep this machine as the main first, which says what it finds of b.example and asks; then press Cancel the move again. To follow a main that runs, ${REJOIN}.`);
    set(done, NOTICE);
    tmp.companion = false;
    expect((await cancelHandOver('a')).text).toBe(`${LEAD}Dismiss the restore notice and then ${KEEP}; then press Cancel the move again.`);
  });

  it.each([
    ['a replacement', REPLACED, 'B.example replaced this database as the main'],
    ['a second main', CONFLICT, 'Two databases of this bot are mains with the same generation'],
  ])('a restore and its fence remedy under a finished push beside %s name what the records admit, and no Cancel', async (_n, mark, lead) => {
    const done = { ...mark, handover: { ...PUSH, phase: 'done' } };
    const text = (ways: string) => `${lead}, so no dump is restored here while a push to srv is recorded; ${ways} (nothing was changed)`;
    for (const [over, stay] of [[{}, KEEP], [NOTICE, `dismiss the restore notice and then ${KEEP}`]] as const) {
      set(done, over);
      expect((await cancelHandOver('a')).text).toMatch(/so the push was not cancelled and nothing was changed/);
      expect((await fleetBackup.restoreFleetBackup('a', DUMP)).error).toBe(text(clause(stay)));
      expect(fleetBackup.restoreRetryRemedy(bot())).toBe(`${clause(stay)}; Keep this machine as the main leaves the database read-only, so after it press Cancel the move and run a restore with the bot in Maintenance or Off, which lifts that`);
      await press(stay);
      await press(REJOIN);
      Object.assign(h, { cert: { ok: true, pem: COPY_PEM } });
    }
    // The notice of a new, empty database keeps Keep refused, and a restore cannot be the way out of its own refusal.
    set(done, { fleetRestoreError: { ...NOTICE.fleetRestoreError, aside: true } });
    expect((await fleetBackup.restoreFleetBackup('a', DUMP)).error).toBe(text(REJOIN));
  });

  describe('a push that srv took', () => {
    const code = encodeJoinCode(fakeJoin({ host: 'srv.example', port: 5440, machine: 'srv', db: 'app', app: { user: 'app', password: 'apppw' } }));
    const LEAD = {
      pushing: 'srv took over as the main: it answers as a main with generation 4 and holds the record of this push, which writes generation 4. The push can no longer be cancelled. ',
      done: 'srv is the main: its database answers as a main with generation 4 and holds the record of this push, so the push was not cancelled. ',
    };
    const REST = ": it dumps this database, then replaces it with a copy of srv's.";
    const PRESS_REJOIN = `stop the bot here if it runs, then press Rejoin as a copy${REST}`;
    const DELETE_LANE = { lane: { op: 'delete', keepData: true, startedAt: AT, step: 'delete' } };
    /** srv.example is also an address of this manager's bot b, so an admitted rejoin stops at its question. */
    const pushed = (phase: string, over: Record<string, unknown> = {}, db: Record<string, unknown> = {}) => {
      h.peer = () => ({ kind: 'writable', systemId: '7001', timeline: 2, gen: { generation: 4, machine: 'srv', since: null }, receiveMark: false, received: true }) as any;
      set({ handover: { ...PUSH, phase, code }, ...db }, over);
      writeRegistry({ a: stored('a'), b: mainFixture({ fleetDb: { ...(mainFixture().fleetDb as object), containerName: 'b-pg', replication: { role: 'r', password: 'p', hostPort: 5440, publicHost: 'srv.example', certHost: 'srv.example' } } }) });
    };
    const cancelText = async (phase: 'pushing' | 'done', says: string) => {
      const { text } = await cancelHandOver('a');
      const first = phase === 'done' && says.startsWith('This machine cannot') ? says : phase === 'done' ? `To follow it, ${says}` : cap(says);
      expect(text.startsWith(`${LEAD[phase]}${first} `), text).toBe(true);
    };
    const REJOINS = { success: false, needsConfirm: true };

    describe.each(['pushing', 'done'] as const)('recorded as %s', phase => {
      it.each([
        ['nothing is missing', {}, PRESS_REJOIN, null],
        ['no compose is deployed', { compose: false }, `${BUILD} and then ${PRESS_REJOIN}`, /^Install\/build the instance first/],
        ['the env store does not read', { envCorrupt: true }, `${STORE} and then ${PRESS_REJOIN}`, /^The env store for this instance cannot be read/],
        ['neither is there', { compose: false, envCorrupt: true }, `${STORE} and then ${BUILD} and then ${PRESS_REJOIN}`, /^Install\/build the instance first/],
      ])('%s: the rejoin is named after what it needs, and is admitted then', async (_n, lacks, says, refused) => {
        pushed(phase);
        Object.assign(tmp, lacks);
        await cancelText(phase, says);
        if (refused) expect((await rejoinComposed('a')).error).toMatch(refused);
        Object.assign(tmp, { compose: true, envCorrupt: false });
        expect(await rejoinComposed('a')).toMatchObject(REJOINS);
      });
      it('no rejoin is open: the text says what refuses it, and names none', async () => {
        pushed(phase, DELETE_LANE);
        tmp.compose = false;
        await cancelText(phase, `This machine cannot rejoin srv as a copy now: ${containerManager.buildPreflightRefusal('a')!.error}.`);
        pushed(phase);
        Object.assign(tmp, { compose: true, companion: false });
        await cancelText(phase, `This machine cannot rejoin srv as a copy now: ${fleetReplica.decommissionRefusal(bot())!.error.replace(/\.$/, '')}.`);
        expect((await rejoinComposed('a')).error).toBe('This app declares no managed database companion');
      });
      it('only a decommission is open: it is named', async () => {
        pushed(phase);
        vi.spyOn(fleetReplica, 'reseedRefusal').mockReturnValue({ success: false, error: 'x' });
        await cancelText(phase, `${DECOMMISSION}.`);
      });
    });

    it("the main recorded here is srv, without its certificate: only srv's join code reaches it", async () => {
      pushed('pushing', {}, { replacedBy: { ...REPLACED.replacedBy, machine: 'srv', host: 'srv.example', port: 5440, cert: undefined } });
      expect((await rejoinComposed('a')).error).toMatch(/^No main is recorded to rejoin; paste its join code instead/);
      await cancelText('pushing', `stop the bot here if it runs, then press Rejoin as a copy with srv's join code${REST}`);
      expect(await reseedStalePrimary(bot(), code, undefined, undefined)).toMatchObject(REJOINS);
    });
  });

  it("a push that srv took, beside another main: the rejoin is named with srv's join code, since without one it follows that main", async () => {
    h.peer = () => ({ kind: 'writable', systemId: '7001', timeline: 2, gen: { generation: 4, machine: 'srv', since: null }, receiveMark: false, received: true }) as any;
    const code = encodeJoinCode(fakeJoin({ host: 'srv.example', port: 5440, machine: 'srv', db: 'app', app: { user: 'app', password: 'apppw' } }));
    const pushing = { handover: { ...PUSH, phase: 'pushing', code } };
    set(pushing);
    expect((await cancelHandOver('a')).text).toContain('then press Rejoin as a copy: it dumps this database');
    set({ ...pushing, ...REPLACED });
    expect((await cancelHandOver('a')).text).toContain("then press Rejoin as a copy with srv's join code: it dumps this database");
  });

  it('a push that srv took and that another database follows now: the decommission says the stop that it needs', async () => {
    h.peer = () => ({ kind: 'in-recovery', systemId: '7001', timeline: 2, gen: { generation: 4, machine: 'srv', since: null }, received: true }) as any;
    const code = encodeJoinCode(fakeJoin({ host: 'srv.example', port: 5440, machine: 'srv', db: 'app', app: { user: 'app', password: 'apppw' } }));
    set({ handover: { ...PUSH, phase: 'pushing', code } });
    expect((await cancelHandOver('a')).text).toContain(`To follow that main, ${DECOMMISSION}.`);
    Object.assign(tmp, { compose: false, envCorrupt: true });
    expect((await cancelHandOver('a')).text).toContain(`To follow that main, ${STORE} and then ${BUILD} and then ${DECOMMISSION}.`);
    Object.assign(tmp, { compose: true, envCorrupt: false });
    h.capsMode = { key: 'DATA_BACKEND', value: 'postgres' };
    expect((await cancelHandOver('a')).text).toContain("To follow that main, decommission this database, set Data Backend to postgres in the env editor and add a live copy with that main's join code.");
    h.capsMode = null;
    set({ handover: { ...PUSH, phase: 'pushing', code } }, { status: 'running' });
    expect((await cancelHandOver('a')).text).toContain(`To follow that main, stop the bot here and then ${DECOMMISSION}.`);
    tmp.companion = false;
    expect((await cancelHandOver('a')).text).toContain(`To follow that main, ${DECOMMISSION}, which is refused now: This instance runs a managed database but its app declares no capability record`);
  });
});
