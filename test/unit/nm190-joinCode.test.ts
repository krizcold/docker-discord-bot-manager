// NM190: a join code is made only when the database accepts the join password on record. The real getJoinCode, New join
// code and Enable run on nm22-lane-fake, whose smdb_join holds the verifier the last role write gave it.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { trackLanes } from './lanes';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm190-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir };
});

vi.mock('child_process', async (importOriginal) => (await import('./nm22-lane-fake')).laneChildProcess(await importOriginal<typeof import('child_process')>()));
vi.mock('../../src/instance/fleetJoin', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/fleetJoin')>()),
  sendAddresses: async () => ({ state: 'applied' }),
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import * as fs from 'fs';
import * as path from 'path';
import { decodeJoinCode, decodeMoveCode } from '../../src/config/joinCode';
import { verifierAccepts } from '../../src/config/secretText';
import { replicationLines } from '../../src/cli/tui/dbtext';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import * as dbLogin from '../../src/instance/dbLogin';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { receive } from '../../src/instance/fleetMove';
import { enableFleetReplication as enableInLane, getFleetReplicationStatus, getJoinCode, renewJoinCode as renewInLane } from '../../src/instance/fleetReplication';
import * as maintenance from '../../src/instance/maintenance';
import { lane, resetLane, sqlTexts } from './nm22-lane-fake';
import { holdJoinPassword, joinRole } from './roles-fake';

const ID = '0f1e2d3c-4b5a-4968-8776-655443322110';
const JOIN_PW = 'Join-Secret-0123456789';
const DUMP = 'pre-receive-2026-12-20T10-00-00-000Z.dump';
const fleetDb = { containerName: 'm-fleet-postgres', user: 'smdb', db: 'smdb', volume: 'm-fleet-postgres-data', password: 'Db-Secret,%x' };
/** The record as adoptPromotedReplica writes it: no slotWalKeepMb, which a finished Enable adds. */
const adopted = { role: 'smdb_join', password: JOIN_PW, hostPort: 15432, publicHost: 'main.invalid', certHost: 'main.invalid' };
const RECEIVE = { startedAt: '2026-12-20T10:00:00.000Z', expiresAt: '2026-12-21T10:00:00.000Z', safetyDump: DUMP, pushId: 'p1', priorIds: [], dbOid: '16384', copies: [] };
const PUSH_BROKEN = { at: '2026-12-20T11:00:00.000Z', safetyDump: DUMP };
const HANDED_OVER = { mode: 'stream', phase: 'stopped', machine: 'copy.invalid', at: '2026-12-20T09:00:00.000Z', generation: 4 };

const write = (over: Record<string, unknown> = {}): void => {
  fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify({ instances: { [ID]: {
    id: ID, sanitizedName: 'm', displayName: 'M', titleName: 'M', status: 'running', sourceType: 'git',
    sourceUrl: 'https://example.invalid/fake/super-modular-discord-bot', envVars: { DATA_BACKEND: 'postgres' }, fleetLogin: { password: 'Own-Machine-Secret-01' },
    createdAt: '2026-10-24T00:00:00.000Z', updatedAt: '2026-10-24T00:00:00.000Z', fleetDb: { ...fleetDb, replication: adopted, ...over },
  } } }));
};
const bot = () => containerManager.getBot(ID)!;
const lanes = trackLanes();
const renewJoinCode = lanes.wrap(renewInLane);
const enableFleetReplication = lanes.wrap(enableInLane);
lanes.settleAfterEach([ID]);

const replOf = (code: string | undefined) => { const d = decodeJoinCode(code!); return d.ok ? d.code.repl : null; };
const DEAD = (way: string) => `The database does not accept the join password on record (an Enable replication or a New join code that did not finish can leave this), so no join code was made; ${way}`;
const KEEP = '. Machines that joined before keep their logins.';
const UNCHECKED = (why: string) => `The join password on record could not be checked against the database (${why}), so no join code was made`;
const NO_PASSWORD = 'the database keeps no SCRAM-SHA-256 password for smdb_join';
const TOO_MANY = "the database's SCRAM-SHA-256 password for smdb_join uses 2147483647 iterations, more than the 100000 the manager checks";
const VERIFIER_READ = "rolname = 'smdb_join') THEN 'missing'";

beforeEach(() => {
  resetLane();
  fs.rmSync(path.join(h.dir, 'bots'), { recursive: true, force: true });
  fs.mkdirSync(path.join(h.dir, 'bots', ID, 'env'), { recursive: true });
  write();
  envManager.setEnvVars(ID, { DATA_BACKEND_URL: 'postgresql://smdb:Db-Secret%2C%25x@m-fleet-postgres:5432/smdb?sslmode=no-verify' });
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe.each([
  ['the Join code action', undefined, 'press New join code', KEEP],
  ['Receive', { forReceive: true }, 'press New join code, then Receive a main again', ''],
] as const)('NM190 the join password on record against the database: %s', (_name, opts, way, keep) => {
  it('a password that fits gives the code, read as dbm_admin on postgres', async () => {
    const r = await getJoinCode(bot(), opts);
    expect(r.error).toBeUndefined();
    expect(replOf(r.joinCode)).toEqual({ user: 'smdb_join', password: JOIN_PW });
    expect(sqlTexts().filter(t => t.includes(VERIFIER_READ)).map(t => t.includes('-U dbm_admin -d postgres'))).toEqual([true]);
  });

  it('a password that does not fit: the whole refusal, and no code', async () => {
    holdJoinPassword('the-password-of-the-old-main');
    expect(await getJoinCode(bot(), opts)).toEqual({ success: false, error: `${DEAD(way)}${keep}` });
  });

  it('a role without a password: the reason and the way out', async () => {
    joinRole.verifier = '';
    expect(await getJoinCode(bot(), opts)).toEqual({ success: false, error: `${UNCHECKED(NO_PASSWORD)}; ${way}` });
  });

  it('a verifier the manager does not check: the reason and the way out', async () => {
    joinRole.verifier = joinRole.verifier!.replace('$4096:', '$2147483647:');
    expect(await getJoinCode(bot(), opts)).toEqual({ success: false, error: `${UNCHECKED(TOO_MANY)}; ${way}` });
  });

  it('a read that fails: the reason, and no way out that would not help', async () => {
    lane.rules.push({ match: VERIFIER_READ, code: 2, err: 'psql: error: connection to server on socket failed\n' });
    expect(await getJoinCode(bot(), opts)).toEqual({ success: false, error: UNCHECKED('connection to server on socket failed') });
  });

  it('a role that is missing: the roles read says so first; gone after it, the reason', async () => {
    joinRole.verifier = null;
    lane.copyRoles = 'copyroles|join-missing';
    expect(await getJoinCode(bot(), opts)).toEqual({ success: false, error: 'The logins that machines get with the join code are not set up as the manager needs (join-missing), so no join code was made; press Enable replication to set them up again' });
    lane.copyRoles = 'copyroles|ok';
    expect(await getJoinCode(bot(), opts)).toEqual({ success: false, error: UNCHECKED('the role smdb_join does not exist in the database') });
  });

  it('no refusal carries the password or a verifier', async () => {
    const dead = joinRole.verifier!;
    holdJoinPassword('the-password-of-the-old-main');
    for (const verifier of [joinRole.verifier!, dead.replace('$4096:', '$2147483647:'), `md5${dead}`]) {
      joinRole.verifier = verifier;
      const { error } = await getJoinCode(bot(), opts);
      expect(error).toBeDefined();
      expect(error).not.toContain(JOIN_PW);
      expect(error).not.toContain('SCRAM-SHA-256$');
    }
  });
});

describe('NM190 Receive: the way out for what is recorded', () => {
  it.each<[string, Record<string, unknown>, string]>([
    ['waiting to receive', { receive: RECEIVE }, 'press Stop receiving, then New join code, then Receive a main again'],
    ['a push that did not finish', { pushBroken: PUSH_BROKEN }, `restore the dump ${DUMP}, then press New join code, then Receive a main again`],
    ['waiting again after a push that did not finish', { receive: RECEIVE, pushBroken: PUSH_BROKEN }, `press Stop receiving, then restore the dump ${DUMP}, then press New join code, then Receive a main again`],
  ])('%s', async (_name, over, way) => {
    write(over);
    holdJoinPassword('the-password-of-the-old-main');
    expect(await getJoinCode(bot(), { forReceive: true })).toEqual({ success: false, error: DEAD(way) });
  });

  it('New join code is refused in the states whose way out ends them first', async () => {
    for (const over of [{ receive: RECEIVE }, { pushBroken: PUSH_BROKEN }]) {
      write(over);
      expect((await renewJoinCode(bot())).success).toBe(false);
    }
    write();
    expect((await renewJoinCode(bot())).success).toBe(true);
  });
});

describe('NM190 Receive under a hand-over to a copy with no address', () => {
  const OFF = { state: 'off', message: '', orderedAt: '2026-12-20T00:00:00.000Z', settled: true, hook: 'confirmed', login: 'blocked', savedByBot: 'maintenance' };
  const RENEWED = 'The join password on record did not fit this database or could not be checked against it, so the manager made a new one; join codes made earlier add no more machines.';
  const RENEWAL = "SELECT 'renewed'";
  const LOCKED = 'psql:<stdin>:7: ERROR:  canceling statement due to lock timeout\n';
  const started = `The move code could not be made (${DEAD('')}`;
  const STOPPED = `; the dump ${DUMP} was kept; receiving was not started`;
  let up = false;

  const setUp = (over: Record<string, unknown> = {}) => {
    write({ handover: HANDED_OVER, ...over });
    const file = path.join(h.dir, 'instances.json');
    const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
    registry.instances[ID].maintenance = OFF;
    fs.writeFileSync(file, JSON.stringify(registry));
    holdJoinPassword('the-password-of-the-old-main');
  };
  const record = () => bot().fleetDb!.replication!.password;

  beforeEach(() => {
    up = false;
    lane.rules.push({ match: /SELECT oid(::text)? FROM pg_(catalog\.pg_)?database/, out: '16384\n' }, { match: 'FROM smdb_manager.generation)', out: '4|main.invalid|2026-12-20T09:00:00Z\n' });
    vi.spyOn(maintenance, 'requireMaintenance').mockResolvedValue({ ok: true, state: 'off', enforcement: 'database', botConfirmed: true });
    vi.spyOn(fleetBackup, 'runFleetDump').mockResolvedValue({ success: true, file: DUMP } as any);
    vi.spyOn(containerManager, 'appContainerRunning').mockResolvedValue(false);
    vi.spyOn(dbLogin, 'readWriteFence').mockResolvedValue({ ok: true, on: false });
    vi.spyOn(dbLogin, 'sidecarRunning').mockImplementation(async () => up);
    vi.spyOn(containerManager, 'startFleetDbSidecar').mockImplementation(async () => { up = true; return { success: true } as any; });
    vi.spyOn(containerManager, 'stopFleetDbSidecar').mockImplementation(async () => { up = false; return { success: true } as any; });
  });
  afterEach(() => vi.restoreAllMocks());

  it.each<[string, Record<string, unknown>]>([
    ['the first Receive', {}],
    ['waiting to receive already', { receive: RECEIVE }],
    ['after a push that did not finish', { pushBroken: PUSH_BROKEN }],
  ])('%s: the join login gets a new password, and the move code carries it', async (_name, over) => {
    setUp(over);
    const r = await receive(ID);
    expect(r.text).toContain(` ${RENEWED}`);
    expect(r.success).toBe(true);
    const code = decodeMoveCode(r.moveCode!);
    const password = code.ok ? code.code.repl.password : '';
    expect(password).toBe(record());
    expect(password).not.toBe(JOIN_PW);
    expect(await verifierAccepts(joinRole.verifier!, password, 'smdb_join')).toBe(true);
    expect(bot().fleetDb!.handover).toMatchObject({ phase: 'stopped' });
    expect(bot().fleetDb!.receive).toBeDefined();
    expect(bot().fleetLogin).toEqual({ password: 'Own-Machine-Secret-01' });
    expect(up).toBe(true);
  });

  it('a password that fits is kept, and the reply names no new one', async () => {
    setUp();
    holdJoinPassword();
    const r = await receive(ID);
    expect(r.success).toBe(true);
    expect(r.text).not.toContain(RENEWED);
    expect(record()).toBe(JOIN_PW);
    expect(sqlTexts().some(t => t.includes(RENEWAL))).toBe(false);
  });

  it.each([['no password', () => ''], ['too many iterations', () => joinRole.verifier!.replace('$4096:', '$2147483647:')]])('a role with %s is repaired too', async (_name, verifier) => {
    setUp();
    joinRole.verifier = verifier();
    expect((await receive(ID)).success).toBe(true);
    expect(await verifierAccepts(joinRole.verifier!, record(), 'smdb_join')).toBe(true);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['the database refuses the write', { code: 3, out: 'BEGIN\n', err: LOCKED }, 'a new join password could not be written into the database (canceling statement due to lock timeout)'],
    ['the call ends after COMMIT was sent', { code: 2, out: 'BEGIN\ncommitting\n', err: '' }, "the manager can't confirm whether a new join password was written into the database (the manager did not read the result)"],
  ])('%s: refused with the reason, the database stopped again, and Receive pressed again gives the code', async (_name, rule, why) => {
    setUp();
    lane.rules.unshift({ match: RENEWAL, once: true, ...rule });
    const r = await receive(ID);
    expect(r).toMatchObject({ success: false, text: `${started}${why}; press Receive a main again)${STOPPED}` });
    expect(r.moveCode).toBeUndefined();
    expect(up).toBe(false);
    expect(bot().fleetDb!.receive).toBeUndefined();
    expect((await receive(ID)).success).toBe(true);
    expect(await verifierAccepts(joinRole.verifier!, record(), 'smdb_join')).toBe(true);
  });

  it('while a receive is recorded a failed write names the press that the screen offers then', async () => {
    setUp({ receive: RECEIVE });
    lane.rules.unshift({ match: RENEWAL, once: true, code: 3, out: 'BEGIN\n', err: LOCKED });
    const r = await receive(ID);
    expect(r.success).toBe(false);
    expect(r.text).toContain('a new join password could not be written into the database (canceling statement due to lock timeout); press Make a new move code again)');
    expect((await receive(ID)).success).toBe(true);
  });

  it.each<[string, Record<string, unknown>]>([
    ['cannot be read', { code: 1, err: 'cat: server.crt: Input/output error' }],
    ['is no certificate', { out: 'not a certificate' }],
  ])('a certificate that %s after the new password: the reply still says that a new one was made', async (_name, rule) => {
    setUp();
    lane.rules.unshift({ match: 'server.crt', once: true, ...rule });
    const r = await receive(ID);
    expect(r.success).toBe(false);
    expect(r.text).toContain("The database's certificate could not be read, so no join code was made");
    expect(r.text).toContain(RENEWED);
    expect(r.text).not.toMatch(/nothing (else )?was changed/);
    expect(record()).not.toBe(JOIN_PW);
  });

  it('a new password that cannot be saved is not written into the role', async () => {
    setUp();
    const save = vi.spyOn(containerManager, 'updateInstanceFleetDbReplication').mockImplementation(() => { throw new Error('disk full'); });
    const held = joinRole.verifier;
    const r = await receive(ID);
    expect(r.text).toBe(`${started}a new join password could not be saved (disk full); press Receive a main again)${STOPPED}`);
    expect(joinRole.verifier).toBe(held);
    save.mockRestore();
  });

  it('a Receive that stops after the new password says so and does not say that nothing else was changed', async () => {
    setUp();
    lane.rules.unshift({ match: 'CREATE ROLE smdb_receive ', code: 3, err: 'psql:<stdin>:1: ERROR:  out of shared memory\n' });
    const r = await receive(ID);
    expect(r.success).toBe(false);
    expect(r.text).toMatch(/^The receive login could not be created \(.*out of shared memory.*\)\. The join password on record/);
    expect(r.text).toContain(RENEWED);
    expect(r.text).not.toMatch(/nothing (else )?was changed/);
    expect(up).toBe(false);
  });
});

describe('NM190 the ways that repair it', () => {
  it('New join code from that state, then a code that fits', async () => {
    holdJoinPassword('the-password-of-the-old-main');
    expect((await getJoinCode(bot())).success).toBe(false);
    expect((await renewJoinCode(bot())).success).toBe(true);
    const repl = replOf((await getJoinCode(bot())).joinCode)!;
    expect(repl.password).not.toBe(JOIN_PW);
    expect(await verifierAccepts(joinRole.verifier!, repl.password, 'smdb_join')).toBe(true);
  });

  it('a second Enable writes the recorded password into the role again, and the same record gives a code that fits', async () => {
    holdJoinPassword('the-password-of-the-old-main');
    expect((await enableFleetReplication(bot(), 'main.invalid')).success).toBe(true);
    expect(replOf((await getJoinCode(bot())).joinCode)).toEqual({ user: 'smdb_join', password: JOIN_PW });
  });
});

describe('NM190 an Enable that has not finished, in the replication state', () => {
  const lines = (replication: any) => replicationLines({ ok: true, value: { replication } } as any, () => '').map(l => l.text);
  const LINE = 'Enable replication has not finished on this database, so other machines may not be able to join or copy it. Disable replication, then Enable replication, runs all of its steps again.';

  it('the record a take-over writes shows the line until an Enable finishes', async () => {
    const before = await getFleetReplicationStatus(bot(), { probeEndpoint: false });
    expect(before.enableUnfinished).toBe(true);
    expect(lines(before)).toContain(LINE);
    expect((await enableFleetReplication(bot(), 'main.invalid')).success).toBe(true);
    const after = await getFleetReplicationStatus(bot(), { probeEndpoint: false });
    expect(after.enableUnfinished).toBeUndefined();
    expect(lines(after)).not.toContain(LINE);
  });

  it('an unfinished Disable shows only its own line', async () => {
    write({ replication: { ...adopted, disablingSince: '2026-12-20T10:00:00.000Z' } });
    const status = await getFleetReplicationStatus(bot(), { probeEndpoint: false });
    expect(status.enableUnfinished).toBeUndefined();
    expect(lines(status)).not.toContain(LINE);
  });
});
