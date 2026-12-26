import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const r = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm99-screen-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, keepCalls: [] as unknown[][], answer: null as null | (() => Promise<any>), started: [] as string[] };
});

vi.mock('child_process', async (o) => {
  const real = await o<typeof import('child_process')>();
  const run = (cmd: string, args: unknown, opts: any, cb?: any) => {
    r.started.push(`${cmd} ${Array.isArray(args) ? args.join(' ') : ''}`);
    const done = [args, opts, cb].find(f => typeof f === 'function') as undefined | ((e: Error) => void);
    done?.(new Error('no docker in this test'));
  };
  const none = (cmd: string) => { r.started.push(cmd); throw new Error('no docker in this test'); };
  const mod = { ...real, exec: run, execFile: run, execSync: none, execFileSync: none, spawn: none };
  return { ...mod, default: mod };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => undefined }));
vi.mock('../../src/casaos/detector', async (o) => ({ ...(await o<typeof import('../../src/casaos/detector')>()), getDeploymentMode: async () => 'docker' }));
vi.mock('../../src/instance/fleetSwitch', async (o) => ({
  ...(await o<typeof import('../../src/instance/fleetSwitch')>()),
  keepMain: (...args: unknown[]) => { r.keepCalls.push(args); return r.answer!(); },
}));

import * as fs from 'fs';
import * as path from 'path';
import { actionRows } from '../../src/cli/tui/actions';
import type { Bot } from '../../src/cli/tui/api';
import { innerWidth } from '../../src/cli/tui/app';
import { switchBadges } from '../../src/cli/tui/dbtext';
import { wrap } from '../../src/cli/tui/install';
import * as containerManager from '../../src/docker/containerManager';
import { switchView } from '../../src/instance/fleetSwitch';
import * as maintenance from '../../src/instance/maintenance';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { COPY_PEM } from './join-fake';
import { refused, Reply } from './m2-fake';
import { copyBot, mainBot } from './m4-fake';
import { copyRecorded, laneDone, laneRefused } from './m5-fake';
import { bars, calls, closeAll, KEEP, mainLaneBot, mainRoutes, readWhole, start, take, tick, toDb, ENTER } from './m5-lanekit';

vi.setConfig({ testTimeout: 40_000 });
afterEach(closeAll);
afterAll(() => fs.rmSync(r.dir, { recursive: true, force: true }));

const LABEL = 'Keep this machine as the main';
const AT = '2026-11-20T09:30:00.000Z';
const TO_KEEP = 'To keep this database instead, press Keep this machine as the main; it says what it found before it acts.';
const QUESTION = "Make this machine the main of mybot? This database has generation 3. yundera (y.example.net:15432) accepts writes with generation 3. It was recorded here on 2026-11-20 09:30 UTC as a second main, with generation 3. The manager could not check everything: the switch notices could not be read (the bot is Off here); a copy on laptop has no address this manager can read, so whether it took over is not known. What it could not read can hold a higher generation. Confirm to raise this database to generation 4. The bot's state here is Off, so its login stays blocked until you choose Running; the bots that reach this database use it after that. Nothing is copied from another database: what was saved only there stays there. To go on with yundera instead, answer no, make it the main in its own Bot Manager, and rejoin this machine as its copy.";
const SECOND = QUESTION.replace('Confirm to raise this database to generation 4.', 'Confirm to raise this database to generation 6.').replace('accepts writes with generation 3', 'accepts writes with generation 5');
/** A question longer than an 80x24 frame: a bot with many machines, most of them mains. */
const LONG = QUESTION.replace(' The manager could not', () => `${Array.from({ length: 14 }, (_, i) => ` machine${i} (machine${i}.example.net:15432) accepts writes with generation 2.`).join('')} The manager could not`);
const DONE = "This database holds generation 6 now; the bot's state here is Off, so its login stays blocked until you choose Running.";
const asks = (text: string): Reply => refused(409, { success: false, error: text, needsConfirm: true, confirmRead: text });

const HANDOVER = { mode: 'stream', phase: 'stopped', machine: 'yundera', host: 'y.example.net', at: AT };
const RECEIVE = { startedAt: AT, expiresAt: AT, safetyDump: 'pre-receive-x.dump' };
const BROKEN = { at: AT, safetyDump: 'pre-receive-x.dump' };
const STATES: Array<[string, Record<string, unknown>]> = [
  ['no record', {}],
  ['no record and no replication', { replication: null }],
  ['a conflict', { mainConflict: { machine: 'yundera' } }],
  ['a replacement', { replacedBy: { machine: 'yundera', generation: 5 } }],
  ['a hand-over', { handover: HANDOVER }],
  ['a push', { handover: { ...HANDOVER, mode: 'push', phase: 'pushing' } }],
  ['a receive', { receive: RECEIVE }],
  ['an unfinished push', { pushBroken: BROKEN }],
];
const READ = { ok: true as const, value: { lines: [], copies: [] } };
const READS: Array<[string, unknown]> = [
  ['a switch read that answered', READ],
  ['a refused switch read', { ok: false, text: 'Bot not found' }],
  ['a switch read with no answer', { ok: null, text: 'the manager did not answer within 15 s' }],
  ['a switch read that has not landed', undefined],
];

describe('K17: the row on every main', () => {
  it.each(STATES.flatMap(([state, db]) => READS.map(([read, sw]) => ({ state, read, db, sw }))))('$state, with $read: listed once', ({ db, sw }) => {
    const rows = actionRows('main', { ...(sw ? { switch: sw as never } : {}) }, mainLaneBot(db) as Bot);
    expect(rows.filter(x => x.kind === 'keep').map(x => x.label)).toEqual([LABEL]);
  });
  it('a failed switch read offers Keep and no other move', () => {
    const rows = actionRows('main', { switch: { ok: false, text: 'x' } }, mainLaneBot({ handover: HANDOVER, mainConflict: { machine: 'yundera' } }) as Bot);
    expect(rows.map(x => x.label)).toEqual([LABEL]);
  });
  it('a copy, and a bot with no managed database: not listed', () => {
    const replica = { ok: true as const, value: { replica: copyRecorded() } };
    expect(actionRows('copy', { replica: replica as never, switch: READ as never }, copyBot() as Bot).map(x => x.kind)).not.toContain('keep');
    for (const layout of ['main', 'hooks', 'none'] as const) expect(actionRows(layout as never, { switch: READ as never }, mainBot({ fleetDb: null }) as Bot).map(x => x.kind)).not.toContain('keep');
  });
});

describe("K17: the press sends the request at once and shows the manager's question", () => {
  const onMain = (db: Record<string, unknown>, answers: Reply[], sw?: Reply) => mainRoutes({ bot: mainLaneBot(db), ...(sw ? { switch: sw } : {}) }).on('POST', KEEP, () => answers.shift()!);
  const sent = (f: ReturnType<typeof mainRoutes>) => calls(f, 'POST', KEEP).map(c => c.body ?? {});

  it.each(STATES.slice(0, 4))('%s: no question of its own; Y sends confirm with the question it answers, once', async (_n, db) => {
    const f = onMain(db, [asks(QUESTION), laneDone(DONE)]);
    const v = await toDb(f);
    await take(v, LABEL);
    await v.until('Confirm to raise this database to generation 4.');
    expect(sent(f)).toEqual([{}]);
    await readWhole(v, 'Y Confirm', 120);
    expect(sent(f)).toEqual([{}]);
    await v.press('y', 'y');
    await v.until(DONE);
    expect(sent(f)).toEqual([{}, { confirm: true, confirmRead: QUESTION }]);
    expect(v.session.notice).toBe(`mybot: ${DONE}`);
  });

  it('another key sends nothing more', async () => {
    const f = onMain({}, [asks(QUESTION)]);
    const v = await toDb(f);
    await take(v, LABEL);
    await readWhole(v, 'Y Confirm', 120);
    await v.press('n');
    await v.until('Cancelled: nothing was changed.');
    await tick(100);
    expect(sent(f)).toEqual([{}]);
  });

  it('a question that changed is asked again with its own words, and the second yes sends those', async () => {
    const f = onMain({}, [asks(QUESTION), asks(SECOND), laneDone(DONE)]);
    const v = await toDb(f);
    await take(v, LABEL);
    await readWhole(v, 'Y Confirm', 120);
    await v.press('y');
    await v.until('The question changed; read it again:');
    await readWhole(v, 'Y Confirm', 120);
    await v.press('y');
    await v.until(DONE);
    expect(sent(f)).toEqual([{}, { confirm: true, confirmRead: QUESTION }, { confirm: true, confirmRead: SECOND }]);
  });

  it('at 80x24 the question is shown whole before Y counts', async () => {
    const want = wrap(LONG, innerWidth(80));
    expect(want.length).toBeGreaterThan(24);
    const f = onMain({}, [asks(LONG), laneDone(DONE)]);
    const v = await toDb(f, { columns: 80, rows: 24 });
    await take(v, LABEL);
    await v.untilFn(() => sent(f).length === 1);
    await v.until('Down More');
    await v.press('y');
    await tick(100);
    expect(sent(f)).toEqual([{}]);
    const seen = await readWhole(v, 'Y Confirm', 80);
    for (const l of want) expect(seen).toContain(l);
    await v.press('y');
    await v.until('This database holds generation 6 now');
  });

  it("a state that refuses, and no answer: the press shows the manager's words, and asks nothing", async () => {
    const REFUSED = 'This machine was not kept as the main and nothing was changed: this database is waiting to receive a main from another machine. Stop receiving ends it; then press Keep this machine as the main.';
    const f = onMain({ receive: RECEIVE }, [laneRefused(REFUSED), new Error('connect ECONNREFUSED 127.0.0.1:8080')]);
    const v = await toDb(f);
    await take(v, LABEL);
    await v.until(REFUSED);
    expect(bars(v.frame())).not.toContain('Y Confirm');
    await take(v, LABEL);
    await v.until('the keep may still be running');
    expect(sent(f)).toEqual([{}, {}]);
  });

  it('with a failed switch read the row works the same', async () => {
    const f = onMain({}, [asks(QUESTION)], { status: 500, ok: false, body: { success: false, error: 'boom' } });
    const v = await toDb(f);
    await v.until('Could not read the move state (boom); retrying.');
    await take(v, LABEL);
    await readWhole(v, 'Y Confirm', 120);
    expect(sent(f)).toEqual([{}]);
  });
});

// ─── The manager's side: one main 'a' in a real registry ───

const REPLACED = { machine: 'copy.example', host: 'copy.example', port: 5434, generation: 5, own: 4, since: '2026-10-29T08:00:00.000Z', at: AT, cert: COPY_PEM };
const MAINT = { state: 'off', message: '', orderedAt: '2026-10-30T00:00:00.000Z', settled: true, hook: 'confirmed', login: 'blocked', savedByBot: 'maintenance' };
const writeBot = (fleetDb: Record<string, unknown>, over: Record<string, unknown> = {}) => fs.writeFileSync(path.join(r.dir, 'instances.json'), JSON.stringify({ instances: {
  a: { id: 'a', sanitizedName: 'a', displayName: 'A', status: 'stopped', sourceUrl: 'https://github.com/krizcold/fully-modular-discord-bot', fleetLogin: { password: 'ownpass' }, createdAt: 'x', updatedAt: 'x', maintenance: MAINT,
    fleetDb: { containerName: 'a-pg', user: 'app', db: 'app', volume: 'v', password: 'apppass', ...fleetDb }, ...over },
} }));
const storedA = () => JSON.parse(fs.readFileSync(path.join(r.dir, 'instances.json'), 'utf-8')).instances.a;
beforeEach(() => {
  r.keepCalls = []; r.answer = null; r.started = [];
  vi.spyOn(containerManager, 'deployedComposeExists').mockReturnValue(true);
});

describe('K18: a replaced main names Keep beside the rejoin', () => {
  const LINE = `copy.example replaced this database as the main on 2026-10-29 08:00 UTC (generation 5, this one 4). The manager blocked the bot's database login here so nothing writes to it. Rejoin this machine as a copy. ${TO_KEEP}`;
  it('the line and its badge', () => {
    writeBot({ replacedBy: REPLACED });
    const v = switchView(containerManager.getBot('a')!);
    expect(v.lines).toEqual([LINE]);
    expect(v.badges).toEqual([{ text: 'Replaced by copy.example', title: LINE, danger: true }]);
  });
  it('the line with a failed block, the state of the bot and the message to the owner: they follow it', () => {
    writeBot({ replacedBy: { ...REPLACED, blockError: 'denied', off: { state: 'failed', at: AT, error: 'no answer' }, dm: { key: 'k', state: 'posted', place: 'dm', triedAt: Date.parse(AT) } } });
    expect(switchView(containerManager.getBot('a')!).lines).toEqual([`${LINE} The login could not be blocked (denied); the manager tries again every 5 minutes. The manager could not put the bot in Off yet (no answer); it tries again every minute, and the bot's database login stays blocked. The owner was told on 2026-11-20 09:30 UTC (in the owner's DMs).`]);
  });
  it('the badge of the terminal, on the bot screen too', async () => {
    const bot = mainBot({ fleetDb: { containerName: 'smdb-db-b1', replacedBy: { machine: 'yundera', generation: 4 } }, replacedWays: `Rejoin this machine as a copy. ${TO_KEEP}` });
    const title = `yundera replaced this database as the main (generation 4). Rejoin this machine as a copy. ${TO_KEEP}`;
    expect(switchBadges(bot as unknown as Bot)).toEqual([{ text: 'Replaced by yundera', title, danger: true }]);
    const v = await start(mainRoutes({ bot }));
    await v.press(ENTER);
    await v.until('Name mybot');
    await v.until(`! Replaced by yundera ${title}`);
  });
  it('the orders Running and Start', async () => {
    writeBot({ replacedBy: REPLACED });
    const order = await maintenance.runMaintenanceOrder('a', 'running', '');
    expect(order).toMatchObject({ settled: false, text: 'copy.example replaced this database as the main, so Running would start the bot on an old database. Rejoin this machine as a copy, or press Keep this machine as the main; nothing was changed' });
    expect(storedA().maintenance).toEqual(MAINT);
    writeBot({ replacedBy: REPLACED }, { maintenance: undefined });
    expect(await containerManager.startBot('a')).toEqual({ success: false, error: 'copy.example replaced this database as the main, so the bot does not start here; rejoin this machine as a copy, or press Keep this machine as the main' });
    expect(r.started.filter(c => /docker.*(up|start|run)\b/.test(c))).toEqual([]);
  });
});

describe('the route POST /api/bots/:id/fleet-keep-main', () => {
  const post = async (body: unknown, id = 'a'): Promise<{ status: number; body: any }> => {
    const router = createBotRoutes({ clients: new Set() } as any);
    const layer = (router as any).stack.find((l: any) => l.route?.path === '/:id/fleet-keep-main' && l.route.methods.post);
    const res: any = { statusCode: 200 };
    res.status = (c: number) => { res.statusCode = c; return res; };
    res.json = (b: unknown) => { res.body = b; return res; };
    await layer.route.stack[layer.route.stack.length - 1].handle({ params: { id }, query: {}, body }, res);
    return { status: res.statusCode, body: res.body };
  };
  it('hands confirm and confirmRead to the lane: confirm only for true, confirmRead only when it is text', async () => {
    writeBot({});
    r.answer = async () => ({ success: false, status: 409, text: 'no' });
    for (const body of [undefined, {}, { confirm: true, confirmRead: QUESTION }, { confirm: 'true', confirmRead: QUESTION }, { confirm: 1 }, { confirm: true, confirmRead: [QUESTION] }, { confirm: true }]) await post(body);
    expect(r.keepCalls.map(([id, confirm, read]) => [id, confirm, read ?? ''])).toEqual([
      ['a', false, ''], ['a', false, ''], ['a', true, QUESTION], ['a', false, QUESTION], ['a', false, ''], ['a', true, ''], ['a', true, ''],
    ]);
  });
  it('a question is a 409 with needsConfirm and its own text in confirmRead; the outcome of the yes is its text', async () => {
    writeBot({});
    r.answer = async () => ({ success: false, status: 409, needsConfirm: true, text: QUESTION, confirmRead: QUESTION });
    expect(await post({})).toEqual({ status: 409, body: { success: false, error: QUESTION, needsConfirm: true, confirmRead: QUESTION } });
    r.answer = async () => ({ success: true, text: DONE });
    expect(await post({ confirm: true, confirmRead: QUESTION })).toEqual({ status: 200, body: { success: true, text: DONE } });
  });
  it('an unknown bot is a 404, and the lane is not asked', async () => {
    writeBot({});
    expect(await post({}, 'zz')).toEqual({ status: 404, body: { success: false, error: 'Bot not found' } });
    expect(r.keepCalls).toEqual([]);
  });
});
