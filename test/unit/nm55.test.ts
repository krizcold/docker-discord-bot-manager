import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm55-'));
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
import * as path from 'path';

import { resetSwitchState, switchTick } from '../../src/instance/fleetSwitch';
import { releaseFleetBackupBusy } from '../../src/instance/fleetBackupGuards';
import { certFingerprint, fp16 } from '../../src/config/joinCode';
import { certDirOf } from '../../src/instance/fleetJoin';
import { COPY_PEM, fake, freshDb, h, MAIN, mainFixture, resetHarness, SETTLED, stored, writeRegistry } from './switch-harness';

const REPLACED = { machine: 'copy-box', host: 'copy.example', port: 5434, generation: 4, own: 3, since: null, cert: COPY_PEM, at: '2026-12-03T14:00:00.000Z' };
const HOLDS = { ...SETTLED, held: { state: 'no', guilds: 3, files: 0 } };
const LIST = [
  'postgresql://app:apppass@a-pg:5432/app?sslmode=no-verify',
  `postgresql://app:apppass@copy.example:5434/app?sslmode=verify-full&sslrootcert=/data/db-certs/${fp16(certFingerprint(COPY_PEM))}.crt`,
].join(',');

let now = Date.parse('2026-12-03T15:00:00Z');
let warned: string[] = [];
const tick = async () => { now += 6 * 60_000; await switchTick(now); };
const sends = () => h.hookCalls.filter(c => c.action === 'addresses');
const replacedMain = (maintenance: Record<string, unknown> = HOLDS, extra: Record<string, unknown> = {}) =>
  writeRegistry({ a: mainFixture({ maintenance, fleetDb: { ...MAIN, replacedBy: { ...REPLACED, ...extra } } }) });

beforeEach(() => {
  resetHarness();
  resetSwitchState();
  releaseFleetBackupBusy('a');
  fake.dbs['a-pg'] = freshDb({ addresses: [] });
  warned = [];
  vi.spyOn(console, 'warn').mockImplementation((m: unknown) => { warned.push(String(m)); });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

describe('NM55: a replaced main gives its bot the new main while the bot holds changes', () => {
  it('a bot that holds changes gets one list naming the new main with its certificate, and stays in Maintenance', async () => {
    replacedMain();
    await tick();
    expect(sends()).toEqual([{ action: 'addresses', body: { url: LIST } }]);
    expect(stored('a').fleetDb.replacedBy.off.state).toBe('held');
    expect(h.events).not.toContain('order:off');
  });

  it('the list is sent again at the next step while the bot still holds changes', async () => {
    replacedMain();
    await tick();
    await tick();
    expect(sends()).toHaveLength(2);
    expect(sends()[1].body).toEqual({ url: LIST });
  });

  it('a failed send is logged once and the bot still stays in Maintenance', async () => {
    replacedMain();
    h.hook = (action) => (action === 'addresses' ? { ok: false, status: 503, error: 'the bot is starting' } : { ok: true, status: 200 });
    await tick();
    await tick();
    const lines = warned.filter(l => l.includes('the address of the new main on copy-box could not be given to the bot'));
    expect(lines).toEqual(['[Switch] A: the address of the new main on copy-box could not be given to the bot, so it cannot save there what it holds (the bot did not confirm the list (the bot is starting)); the manager tries again every 5 minutes']);
    expect(sends()).toHaveLength(2);
    expect(stored('a').fleetDb.replacedBy.off.state).toBe('held');
    expect(h.events).not.toContain('order:off');
  });

  it('the certificate file the list names is in the bot\'s certificate folder after the send', async () => {
    replacedMain();
    const dir = await certDirOf(stored('a'));
    fs.rmSync(dir, { recursive: true, force: true });
    await tick();
    expect(sends()).toHaveLength(1);
    const name = /sslrootcert=\/data\/db-certs\/([^,&/]+\.crt)/.exec((sends()[0].body as { url: string }).url)?.[1];
    expect(name).toBe(`${fp16(certFingerprint(COPY_PEM))}.crt`);
    const file = path.join(dir, name!);
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readFileSync(file, 'utf-8').trim()).toBe(COPY_PEM.trim());
  });

  it('a Maintenance order the bot does not answer: the list is still sent', async () => {
    replacedMain();
    h.order = { settled: false, text: 'the bot did not answer' };
    await tick();
    expect(h.events).toContain('order:maintenance');
    expect(h.events).not.toContain('order:off');
    expect(stored('a').fleetDb.replacedBy.off.state).toBe('failed');
    expect(sends()).toEqual([{ action: 'addresses', body: { url: LIST } }]);
  });

  it('a new main with no certificate recorded: nothing is sent, logged once', async () => {
    replacedMain(HOLDS, { cert: undefined });
    await tick();
    await tick();
    expect(sends()).toEqual([]);
    expect(warned.filter(l => l.includes('no certificate is recorded for copy-box'))).toHaveLength(1);
    expect(stored('a').fleetDb.replacedBy.off.state).toBe('held');
  });

  it('once the bot holds nothing it goes Off as before, with no send', async () => {
    replacedMain();
    await tick();
    expect(sends()).toHaveLength(1);
    const off = stored('a').fleetDb.replacedBy.off;
    writeRegistry({ a: mainFixture({ maintenance: { ...SETTLED, held: { state: 'yes' } }, fleetDb: { ...MAIN, replacedBy: { ...REPLACED, off } } }) });
    await tick();
    expect(h.events).toContain('order:off');
    expect(stored('a').fleetDb.replacedBy.off.state).toBe('off');
    expect(sends()).toHaveLength(1);
  });

  it('an instance that is not replaced gets no send', async () => {
    writeRegistry({ a: mainFixture({ maintenance: HOLDS }) });
    await tick();
    await tick();
    expect(sends()).toEqual([]);
  });

  it('a replaced main whose bot is already Off gets no send', async () => {
    replacedMain({ ...SETTLED, state: 'off', held: { state: 'yes' } });
    await tick();
    expect(sends()).toEqual([]);
  });
});
