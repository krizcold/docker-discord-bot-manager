import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// NM185 against a real Postgres: the backup a bot asks for through the hook is restored, and its counts are compared.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm185-dump-'));
  process.env.DATA_DIR = dir;
  return { dir, url: '' };
});

vi.mock('../../src/config/appCapabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/config/appCapabilities')>()),
  findAppCapabilities: () => ({ companionDb: { env: { url: 'DATABASE_URL' } } }),
}));
vi.mock('../../src/env/manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/env/manager')>()),
  getEnvVars: () => ({ DATABASE_URL: h.url }),
  getEnvVarsWithStatus: () => ({ vars: { DATABASE_URL: h.url }, undecryptable: [], corrupt: false, chosen: [] }),
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import { backupDir, compareCounts, COUNTS_SQL, parseCountLines } from '../../src/instance/backupFiles';
import { createHookApp } from '../../src/webui/routes/hooks';
import { Cluster, docker, dockerRuns, PG_IMAGE, provisionedCluster } from './pg-cluster';

const NAME = `nm185-dump-${process.pid}`;
const BOT = `nm185${process.pid}`;
const USER = 'app';
const DB = 'app';
const ADMIN = 'dbm_admin';
const TOKEN = 'tok-nm185-0123456789';
const RESTORED = 'restored';
const VERSION_SQL = "SELECT value FROM smdb_data.meta WHERE key = 'schema_version';";
const START_SQL = 'SELECT (extract(epoch FROM pg_postmaster_start_time()) * 1000000)::bigint::text;';

describe.skipIf(process.platform === 'win32' || !dockerRuns)('NM185 the backup before a change of the layout, against a real Postgres (Linux with docker)', () => {
  let cluster: Cluster;
  let server: http.Server;

  const sql = (role: string, text: string, db = DB) => {
    const r = cluster.psql(role, text, db);
    expect(r.status, r.err).toBe(0);
    return r.out;
  };
  const countsOf = (db: string) => {
    const parsed = parseCountLines(`${sql(USER, `${COUNTS_SQL};`, db)}\n`);
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.counts;
  };
  const ask = (database: string): Promise<{ status: number; body: any }> => new Promise((resolve, reject) => {
    const text = JSON.stringify({ from: 10, to: 12, database, ask: 'nm185-ask-0001' });
    const req = http.request({
      host: '127.0.0.1', port: (server.address() as net.AddressInfo).port, method: 'POST', path: `/api/bots/${BOT}/schema-backup`, agent: false,
      headers: { 'x-bot-token': TOKEN, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) },
    }, (res) => {
      let all = '';
      res.on('data', (c) => { all += c; });
      res.on('end', () => { try { resolve({ status: res.statusCode || 0, body: JSON.parse(all) }); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.end(text);
  });

  beforeAll(async () => {
    h.url = `postgresql://${USER}:pw@${NAME}:5432/${DB}`;
    cluster = await provisionedCluster({ name: NAME, user: USER, db: DB, password: 'pw' });
    sql(USER, `CREATE SCHEMA smdb_data;
      CREATE TABLE smdb_data.meta (key text PRIMARY KEY, value text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());
      INSERT INTO smdb_data.meta (key, value) VALUES ('schema_version', '{"v":10}'), ('store_id', 'x');
      CREATE TABLE smdb_data.guild_data (guild_id text NOT NULL, name text NOT NULL, content jsonb, PRIMARY KEY (guild_id, name)) PARTITION BY HASH (guild_id);
      CREATE TABLE smdb_data.guild_data_p0 PARTITION OF smdb_data.guild_data FOR VALUES WITH (MODULUS 2, REMAINDER 0);
      CREATE TABLE smdb_data.guild_data_p1 PARTITION OF smdb_data.guild_data FOR VALUES WITH (MODULUS 2, REMAINDER 1);
      INSERT INTO smdb_data.guild_data SELECT g::text, 'settings', jsonb_build_object('n', g) FROM generate_series(1, 500) g;
      CREATE TABLE smdb_data.empty (id int);`);
    fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify({ instances: { [BOT]: {
      id: BOT, displayName: 'NM185', sanitizedName: BOT, sourceUrl: 'x', status: 'running', createdAt: new Date().toISOString(), updateToken: TOKEN,
      fleetDb: { containerName: NAME, user: USER, db: DB, volume: `${NAME}-data`, password: 'pw', image: PG_IMAGE },
    } } }));
    server = http.createServer(createHookApp({ clients: new Set() } as any));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  }, 300000);

  afterAll(async () => {
    if (server) await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections?.(); });
    cluster?.remove();
    fs.rmSync(h.dir, { recursive: true, force: true });
  }, 120000);

  it('another start time or another database makes no dump; the right one makes a dump that restores with the counts it recorded', async () => {
    const start = sql(ADMIN, START_SQL, 'postgres');
    expect(start).toMatch(/^\d{16}$/);
    const oidOf = (db: string) => sql(ADMIN, `SELECT oid FROM pg_database WHERE datname = '${db}';`, 'postgres');
    const own = `${start}|${oidOf(DB)}`;
    for (const other of [`${BigInt(start) + 1n}|${oidOf(DB)}`, `${start}|${oidOf('postgres')}`]) {
      expect(await ask(other)).toEqual({ status: 200, body: { success: true, state: 'other-database' } });
    }
    expect(fs.existsSync(backupDir(BOT))).toBe(false);

    const before = countsOf(DB);
    let last = await ask(own);
    expect(last).toEqual({ status: 200, body: { success: true, state: 'running' } });
    for (let i = 0; i < 480 && last.body.state === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 250));
      last = await ask(own);
    }
    expect(last).toEqual({ status: 200, body: { success: true, state: 'done', file: expect.stringMatching(/^pre-schema-10-to-12-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.dump$/), endedAgoMs: expect.any(Number) } });
    expect(last.body.endedAgoMs).toBeGreaterThanOrEqual(0);
    expect(last.body.endedAgoMs).toBeLessThan(60_000);

    const file: string = last.body.file;
    const meta = JSON.parse(fs.readFileSync(path.join(backupDir(BOT), `${file}.json`), 'utf-8'));
    expect(meta).toMatchObject({ file, family: 'main', kind: 'safety', inRecovery: false, database: own });
    expect(compareCounts(before, meta.counts)).toEqual({ ok: true, text: '' });

    // What the change of the layout and the bot do after the dump is not in it.
    sql(USER, `ALTER TABLE smdb_data.meta ADD COLUMN extra text; UPDATE smdb_data.meta SET value = '{"v":12,"reads":10}' WHERE key = 'schema_version'; INSERT INTO smdb_data.empty VALUES (1);`);

    const copied = docker(['cp', path.join(backupDir(BOT), file), `${NAME}:/tmp/nm185.dump`]);
    expect(copied.status, copied.err).toBe(0);
    sql(ADMIN, `CREATE DATABASE ${RESTORED} OWNER ${USER};`, 'postgres');
    const restored = docker(['exec', NAME, 'pg_restore', '-U', USER, '--no-owner', '--no-privileges', '--exit-on-error', '-d', RESTORED, '/tmp/nm185.dump'], undefined, 300000);
    expect(restored.status, restored.err).toBe(0);
    expect(compareCounts(meta.counts, countsOf(RESTORED))).toEqual({ ok: true, text: '' });
    expect(sql(USER, VERSION_SQL, RESTORED)).toBe('{"v":10}');
    expect(sql(USER, VERSION_SQL)).toBe('{"v":12,"reads":10}');
  }, 600000);
});
