// M10-18B case 54: a whole restore through the new route on a real Postgres 16, in the way of nm4-pg.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-18-pg-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  process.env.DEPLOYMENT_MODE = 'docker';
  return { dir, urls: {} as Record<string, string> };
});

vi.mock('../../src/config/appCapabilities', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/config/appCapabilities')>();
  return { ...real, findAppCapabilities: () => ({ companionDb: { env: { url: 'DATABASE_URL' } } }) };
});
vi.mock('../../src/env/manager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/env/manager')>();
  return {
    ...real,
    getEnvVarsWithStatus: (id: string) => ({ vars: { DATABASE_URL: h.urls[id] ?? '' }, corrupt: false, chosen: [], undecryptable: [], encrypted: [] }),
    getEnvVars: (id: string) => ({ DATABASE_URL: h.urls[id] ?? '' }),
  };
});
// The bot is a record alone: no container of it runs, and its database is the one container of this file.
vi.mock('../../src/docker/containerManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/containerManager')>();
  return { ...real, runningInstanceContainers: async () => [], appContainerRunning: async () => false, runningAppContainer: async () => null };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import { spawnSync } from 'child_process';
import express from 'express';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import { COUNTS_SQL, backupDir, compareCounts, parseCountLines } from '../../src/instance/backupFiles';
import * as containerManager from '../../src/docker/containerManager';
import * as dbLogin from '../../src/instance/dbLogin';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { provisionedCluster } from './pg-cluster';

const dockerRuns = (() => {
  try {
    return spawnSync('docker', ['version'], { stdio: 'ignore', timeout: 10000 }).status === 0;
  } catch {
    return false;
  }
})();

// The one container this file starts, removed by exact name.
const NAME = `m10-18-pg-${process.pid}`;
const USER = 'app';
const ADMIN = dbLogin.MANAGER_DB_ROLE;

const run = (args: string[]) => {
  const r = spawnSync('docker', args, { encoding: 'utf-8', timeout: 300000 });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
};
const ok = (sql: string, db = 'postgres') => {
  const r = run(['exec', NAME, 'psql', '-X', '-U', ADMIN, '-d', db, '-tA', '-v', 'ON_ERROR_STOP=1', '-c', sql]);
  expect(r.status, r.err).toBe(0);
  return r.out;
};
const countsOf = (db: string) => {
  const parsed = parseCountLines(`${ok(COUNTS_SQL, db)}\n`);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.counts;
};
// The restore compares smdb_data before it writes its own smdb_manager rows.
const dataOnly = (counts: Record<string, number>) => Object.fromEntries(Object.entries(counts).filter(([k]) => k.startsWith('smdb_data.')));
const metaOf = (id: string, file: string) => JSON.parse(fs.readFileSync(path.join(backupDir(id), `${file}.json`), 'utf-8'));
const canLogin = () => ok(`SELECT rolcanlogin FROM pg_roles WHERE rolname = '${USER}'`);

const SCHEMA = `CREATE SCHEMA smdb_data AUTHORIZATION ${USER};
CREATE TABLE smdb_data.meta (key text PRIMARY KEY, value text);
CREATE TABLE smdb_data.guild_ownership (guild_id text PRIMARY KEY, node_id text NOT NULL, shard_id integer NOT NULL, claim bigint NOT NULL, shard_count integer NOT NULL, retired_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now());
CREATE SEQUENCE smdb_data.claim_seq;
ALTER TABLE smdb_data.meta OWNER TO ${USER};
ALTER TABLE smdb_data.guild_ownership OWNER TO ${USER};
ALTER SEQUENCE smdb_data.claim_seq OWNER TO ${USER};`;
const row = (guild: string, claim: number) => `INSERT INTO smdb_data.guild_ownership (guild_id, node_id, shard_id, claim, shard_count) VALUES ('${guild}', 'n1', 0, ${claim}, 1);`;

const STATES = {
  running: undefined,
  maintenance: { state: 'maintenance', message: '', orderedAt: '2026-12-28T00:00:00.000Z', settled: true, hook: 'none', login: 'blocked', savedByBot: null },
};
const bot = (id: string, db: string, state: keyof typeof STATES) => ({
  id, displayName: `M10-18 ${id}`, sanitizedName: id, sourceUrl: 'https://example.invalid/fake/app', status: 'stopped', createdAt: '2026-12-28T00:00:00.000Z',
  fleetDb: { containerName: NAME, user: USER, db, volume: `${NAME}-data`, password: 'pw', image: 'postgres:16-alpine' },
  fleetBackup: { enabled: false, hour: 4, keep: 7 }, ...(STATES[state] ? { maintenance: STATES[state] } : {}),
});
const stored = (id: string): any => JSON.parse(fs.readFileSync(path.join(h.dir, 'instances.json'), 'utf-8')).instances[id];

let server: http.Server;
function post(route: string, body: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const text = JSON.stringify(body);
    const { port } = server.address() as net.AddressInfo;
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: `/api/bots${route}`, agent: false, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) } }, (res) => {
      let all = '';
      res.on('data', c => { all += c; });
      res.on('end', () => {
        let parsed: any = null;
        try { parsed = JSON.parse(all); } catch { /* not JSON */ }
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    req.on('error', reject);
    req.end(text);
  });
}

afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });

describe.skipIf(process.platform === 'win32' || !dockerRuns)('M10-18B 54: a whole restore on a real Postgres 16 (Linux with docker)', () => {
  beforeAll(async () => {
    await provisionedCluster({ name: NAME, user: USER, db: USER, password: 'pw' });
    const web = express();
    web.use(express.json());
    web.use('/api/bots', createBotRoutes({ clients: new Set() } as any));
    server = http.createServer(web);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  }, 300000);

  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); });
    run(['rm', '-f', '-v', NAME]);
    run(['volume', 'rm', '-f', `${NAME}-data`]);
  }, 120000);

  /** A database with a backup, and what the bot did since the backup was made. */
  async function made(id: string, db: string, state: keyof typeof STATES): Promise<string> {
    ok(`ALTER ROLE ${USER} ${state === 'running' ? 'LOGIN' : 'NOLOGIN'}`);
    ok(`CREATE DATABASE ${db} OWNER ${USER}`);
    ok(`${SCHEMA}\nSELECT setval('smdb_data.claim_seq', 5); ${row('g3', 3)} ${row('g5', 5)}`, db);
    h.urls[id] = `postgres://${USER}:pw@${NAME}:5432/${db}`;
    fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify({ instances: { [id]: bot(id, db, state) } }));
    const dump = await fleetBackup.runFleetDump(bot(id, db, state) as any, 'm10-18-');
    expect(dump.success, dump.error).toBe(true);
    ok(`SELECT setval('smdb_data.claim_seq', 20); ${row('g20', 20)}`, db);
    return dump.file!;
  }
  async function restored(id: string, file: string): Promise<any> {
    const answer = await post(`/${id}/restore`, { file });
    expect(answer).toEqual({ status: 200, body: { success: true, opId: expect.any(String) } });
    await vi.waitFor(() => expect(containerManager.isBotBusy(id)).toBeNull(), { timeout: 240_000, interval: 50 });
    const work = stored(id).lastWork;
    expect(work, work?.text).toMatchObject({ id: answer.body.opId, kind: 'restore', outcome: 'good' });
    expect(work.text).toMatch(new RegExp(`^M10-18 ${id} is back to the backup of `));
    expect(stored(id)).not.toHaveProperty('chain');
    expect(stored(id)).not.toHaveProperty('fleetRestoreError');
    return work;
  }
  /** The data of the backup stands with its claims above every number used before, and no fence is left. */
  function expectData(id: string, db: string, file: string, floor: number): void {
    expect(ok('SELECT DISTINCT claim FROM smdb_data.guild_ownership', db)).toBe(String(floor + 1));
    expect(ok("SELECT nextval('smdb_data.claim_seq')", db)).toBe(String(floor + 2));
    expect(JSON.parse(fs.readFileSync(path.join(backupDir(id), 'claim-floor.json'), 'utf-8'))).toEqual({ claim: floor });
    expect(compareCounts(dataOnly(metaOf(id, file).counts), dataOnly(countsOf(db)))).toEqual({ ok: true, text: '' });
    expect(ok('SHOW default_transaction_read_only')).toBe('off');
    expect(run(['exec', NAME, 'grep', '-c', 'smdb-write-fence', '/var/lib/postgresql/data/pg_hba.conf']).out).toBe('0');
  }
  const safetyOf = (id: string): string => {
    const files = fs.readdirSync(backupDir(id)).filter(f => /^pre-restore-.*\.dump$/.test(f));
    expect(files).toHaveLength(1);
    return files[0];
  };

  it('from Running: what the bot saved up to its Off is in the backup made before, the data and its claims are back, and the login is open again', async () => {
    const id = `m1018r${process.pid}`;
    const file = await made(id, 'opr', 'running');
    expect(canLogin()).toBe('t');
    // The last save of the bot, a moment before its login is blocked.
    const block = dbLogin.blockBotLogin;
    let blocked = 0;
    vi.spyOn(dbLogin, 'blockBotLogin').mockImplementation(async (...args) => {
      if (++blocked === 1) ok(row('g30', 30), 'opr');
      return block(...args);
    });
    await restored(id, file);
    expect(blocked).toBe(1);
    expect(metaOf(id, safetyOf(id)).counts).toMatchObject({ 'smdb_data.guild_ownership': 4 });
    expectData(id, 'opr', file, 30);
    expect(canLogin()).toBe('t');
    expect(stored(id).maintenance).toMatchObject({ state: 'running', settled: true, login: 'open' });
  }, 300000);

  it('from Maintenance: no order, and the login stays blocked', async () => {
    const id = `m1018m${process.pid}`;
    const file = await made(id, 'opm', 'maintenance');
    await restored(id, file);
    expect(metaOf(id, safetyOf(id)).counts).toMatchObject({ 'smdb_data.guild_ownership': 3 });
    expectData(id, 'opm', file, 20);
    expect(canLogin()).toBe('f');
    expect(stored(id).maintenance).toEqual(STATES.maintenance);
  }, 300000);
});
