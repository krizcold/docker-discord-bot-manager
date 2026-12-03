import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm53-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir };
});

vi.mock('child_process', async (o) => (await import('./switch-harness')).childProcessMock(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./switch-harness')).dbLoginMock(await o()));
vi.mock('../../src/instance/maintenance', async (o) => (await import('./switch-harness')).maintenanceMock(await o()));
vi.mock('../../src/docker/containerManager', async (o) => (await import('./switch-harness')).containerManagerMock(await o()));
vi.mock('../../src/instance/fleetBackup', async (o) => (await import('./switch-harness')).fleetBackupMock(await o()));
vi.mock('../../src/instance/fleetJoin', async (o) => (await import('./switch-harness')).fleetJoinMock(await o()));
vi.mock('../../src/instance/fleetReplica', async (o) => (await import('./switch-harness')).fleetReplicaMock(await o()));
vi.mock('../../src/instance/appHookClient', async (o) => (await import('./switch-harness')).appHookMock(await o()));
vi.mock('../../src/instance/backupCheck', async (o) => (await import('./switch-harness')).backupCheckMock(await o()));
vi.mock('../../src/env/manager', async (o) => (await import('./switch-harness')).envMock(await o()));
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./switch-harness')).capsMock(await o()));

import * as fs from 'fs';

import { rejoinComposed, resetSwitchState, switchTick, switchView } from '../../src/instance/fleetSwitch';
import { releaseFleetBackupBusy } from '../../src/instance/fleetBackupGuards';
import { COPY_PEM, fake, freshDb, h, mainFixture, resetHarness, stored, writeRegistry } from './switch-harness';
import { fakeJoinCode } from './join-fake';

const PEER = { host: 'copy.example', port: 5434, slot: 'fleet_standby_cccccccccccccccccccccccccccccccc', machine: 'copy-box', cert: COPY_PEM };
const withDb = (extra: Record<string, unknown> = {}) => writeRegistry({ a: mainFixture({ fleetDb: { ...mainFixture().fleetDb as object, ...extra } }) });
const writable = (g: number) => () => ({ kind: 'writable', systemId: '7001', timeline: 2, gen: { generation: g, machine: 'x', since: null }, receiveMark: false }) as any;
const LEAD = '[Switch] A: the manager could not check whether another database replaced this one as the main';
const logLine = (reason: string) => `${LEAD} (${reason}); the manager tries again every 5 minutes`;
const viewText = (reason: string) => `This machine could not check whether another database replaced it as the main: ${reason}. It keeps checking every 5 minutes.`;
const FORMER = { code: fakeJoinCode({ host: 'old.example', port: 5500, machine: 'old-box' }), slot: 'fleet_standby_cccccccccccccccccccccccccccccccc', machine: 'old-box', host: 'old.example', port: 5500, generation: 2, at: '2026-10-28T12:00:00.000Z' };

let now = Date.parse('2026-12-03T15:00:00Z');
let warned: string[] = [];
const tick = async () => { now += 6 * 60_000; await switchTick(now); };
const peerWarns = () => warned.filter(l => l.startsWith(LEAD));

beforeEach(() => {
  resetHarness();
  resetSwitchState();
  releaseFleetBackupBusy('a');
  fake.dbs['a-pg'] = freshDb({ addresses: [PEER] });
  withDb();
  warned = [];
  vi.spyOn(console, 'warn').mockImplementation((m: unknown) => { warned.push(String(m)); });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

describe('NM53: the old main logs and shows a peer check it could not make', () => {
  it('the copies list unread: logged once, shown as unread; a read clears it; a new failure logs again', async () => {
    h.peer = writable(2);
    fake.dbs['a-pg'].fail['own-peers'] = 'ERROR:  permission denied for table addresses';
    await tick();
    await tick();
    const reason = 'the list of its copies could not be read (ERROR:  permission denied for table addresses)';
    expect(peerWarns()).toEqual([logLine(reason)]);
    expect(switchView(stored('a')).peerCheck).toEqual({ state: 'unread', text: viewText(reason) });
    delete fake.dbs['a-pg'].fail['own-peers'];
    await tick();
    expect(switchView(stored('a')).peerCheck).toBeUndefined();
    expect('peerCheck' in switchView(stored('a'))).toBe(false);
    fake.dbs['a-pg'].fail['own-peers'] = 'ERROR:  permission denied for table addresses';
    await tick();
    expect(peerWarns()).toEqual([logLine(reason), logLine(reason)]);
  });

  it.each([
    ['unreachable', { kind: 'unreachable', reason: 'connection to server at "copy.example", port 5434 failed: timeout' }, 'copy-box did not answer'],
    ['login refused', { kind: 'login-refused', reason: 'password authentication failed for user "smdb_copy_a"' }, "copy-box refused this machine's login"],
    ['fenced', { kind: 'fenced', systemId: '7001', reason: 'pg_hba.conf rejects connection for host "copy.example"' }, 'copy-box is under a write fence'],
  ])('a peer %s: logged once with its machine name only, shown as failed; a check clears it; a new failure logs again', async (_n, probe, reason) => {
    h.peer = () => probe as any;
    await tick();
    await tick();
    expect(peerWarns()).toEqual([logLine(reason)]);
    expect(warned.join('\n')).not.toContain('copy.example');
    expect(warned.join('\n')).not.toContain('smdb_copy_a');
    expect(switchView(stored('a')).peerCheck).toEqual({ state: 'failed', text: viewText(reason) });
    h.peer = writable(2);
    await tick();
    expect(switchView(stored('a')).peerCheck).toBeUndefined();
    h.peer = () => probe as any;
    await tick();
    expect(peerWarns()).toEqual([logLine(reason), logLine(reason)]);
  });

  it('a peer whose certificate does not answer: logged once as not reachable', async () => {
    h.cert = { ok: false, kind: 'unreachable', reason: 'connect ETIMEDOUT copy.example:5434', text: 'x' };
    await tick();
    await tick();
    expect(peerWarns()).toEqual([logLine('copy-box did not answer')]);
  });

  it('a peer that shows another certificate: logged with that reason', async () => {
    h.cert = { ok: false, kind: 'fingerprint', reason: 'fingerprint AA does not match BB', text: 'x' };
    await tick();
    expect(peerWarns()).toEqual([logLine('copy-box shows another certificate than the one it registered')]);
  });

  it('the client image does not pull: the peer and the old main are logged as not checked, with the pull reason', async () => {
    h.pull = 'could not pull postgres:16-alpine: timeout';
    withDb({ formerMain: FORMER });
    await tick();
    expect(peerWarns()).toEqual([
      logLine('copy-box was not checked: the manager could not pull postgres:16-alpine: timeout'),
      logLine('the old main old-box was not checked: the manager could not pull postgres:16-alpine: timeout'),
    ]);
  });

  it("a peer whose join code cannot be composed: logged as not checked, with the composition's reason", async () => {
    writeRegistry({ a: mainFixture({ fleetLogin: undefined }) });
    await tick();
    expect(peerWarns()).toEqual([logLine("copy-box was not checked: its join code could not be composed (this machine's own login to the other databases is not stored)")]);
  });

  it('a list unread and a peer failed together: the view says unread and names both', async () => {
    withDb({ formerMain: FORMER });
    fake.dbs['a-pg'].fail['own-peers'] = 'ERROR:  permission denied for table addresses';
    await tick();
    const peers = 'the list of its copies could not be read (ERROR:  permission denied for table addresses)';
    expect(switchView(stored('a')).peerCheck).toEqual({ state: 'unread', text: viewText(`${peers}; the old main old-box did not answer`) });
  });

  it("this database's generation unread: logged once, shown as unread; a read clears it", async () => {
    h.peer = writable(2);
    fake.dbs['a-pg'].fail['restore-read'] = 'ERROR:  permission denied for table restore_state';
    await tick();
    await tick();
    const lines = peerWarns();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`${LEAD} (this database's generation could not be read (`);
    expect(switchView(stored('a')).peerCheck?.state).toBe('unread');
    delete fake.dbs['a-pg'].fail['restore-read'];
    await tick();
    expect(switchView(stored('a')).peerCheck).toBeUndefined();
  });

  it('a standing failure is cleared once the bot has nothing left to check', async () => {
    writeRegistry({ a: mainFixture({ fleetDb: { containerName: 'a-pg', user: 'app', db: 'app', volume: 'a-pgdata', formerMain: FORMER } }) });
    await tick();
    expect(switchView(stored('a')).peerCheck?.state).toBe('failed');
    writeRegistry({ a: mainFixture({ fleetDb: { containerName: 'a-pg', user: 'app', db: 'app', volume: 'a-pgdata' } }) });
    await tick();
    expect(switchView(stored('a')).peerCheck).toBeUndefined();
  });

  it('a peer that leaves the copies list takes its standing failure with it', async () => {
    await tick();
    expect(switchView(stored('a')).peerCheck?.state).toBe('failed');
    fake.dbs['a-pg'].addresses = [];
    await tick();
    expect(switchView(stored('a')).peerCheck).toBeUndefined();
  });

  it.each([
    ['its certificate read fails', () => { h.cert = { ok: false, kind: 'unreachable', reason: 'connect ETIMEDOUT old.example:5500', text: 'x' }; }],
    ['its probe does not answer', () => { h.peer = (host: string) => ({ kind: 'unreachable', reason: `timeout at ${host}` }) as any; }],
  ])('the old main kept on the new main, %s: logged once, shown; a later check clears it and a new failure logs again', async (_n, fail) => {
    writeRegistry({ a: mainFixture({ fleetDb: { containerName: 'a-pg', user: 'app', db: 'app', volume: 'a-pgdata', formerMain: FORMER } }) });
    fail();
    await tick();
    await tick();
    const reason = 'the old main old-box did not answer';
    expect(peerWarns()).toEqual([logLine(reason)]);
    expect(warned.join('\n')).not.toContain('old.example');
    expect(switchView(stored('a')).peerCheck).toEqual({ state: 'failed', text: viewText(reason) });
    resetHarness();
    fake.dbs['a-pg'] = freshDb({ addresses: [] });
    h.peer = writable(2);
    await tick();
    expect(switchView(stored('a')).peerCheck).toBeUndefined();
    fail();
    await tick();
    expect(peerWarns()).toEqual([logLine(reason), logLine(reason)]);
  });

  it('the decisions stay: an unreachable peer marks nothing and blocks nothing', async () => {
    await tick();
    expect(stored('a').fleetDb.replacedBy).toBeUndefined();
    expect(stored('a').fleetDb.mainConflict).toBeUndefined();
    expect(h.events).not.toContain('block');
  });

  it('a Rejoin with no main recorded logs the text it answers', async () => {
    const r = await rejoinComposed('a');
    expect(r).toEqual({ success: false, error: 'No main is recorded to rejoin; paste its join code instead' });
    expect(warned).toEqual(['[Switch] A: Rejoin as a copy was refused: No main is recorded to rejoin; paste its join code instead']);
  });

  it('a Rejoin whose join code cannot be composed logs the text it answers', async () => {
    const replacedBy = { machine: 'copy-box', host: 'copy.example', port: 5434, generation: 4, own: 3, since: null, cert: COPY_PEM, at: '2026-12-03T14:00:00.000Z' };
    writeRegistry({ a: mainFixture({ fleetLogin: undefined, fleetDb: { ...mainFixture().fleetDb as object, replacedBy } }) });
    const error = "The join code could not be composed (this machine's own login to the other databases is not stored); paste the main's join code instead";
    expect(await rejoinComposed('a')).toEqual({ success: false, error });
    expect(warned).toEqual([`[Switch] A: Rejoin as a copy was refused: ${error}`]);
  });
});
