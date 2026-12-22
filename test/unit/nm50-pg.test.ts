import { afterAll, describe, expect, it, vi } from 'vitest';

// NM50 against real docker, the compose plugin and Postgres 16: a database started for a lane's dump is under the
// write fence from its first connection. Skipped on Windows and without docker; the main session runs it on Linux.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm50-pg-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir };
});

vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import * as fs from 'fs';
import * as path from 'path';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { addFleetPostgresService } from '../../src/templates/pcsProcessing';
import { docker, dockerRuns, PG_IMAGE } from './pg-cluster';
import { seedBot } from './nm2-harness';

const U = 'app';
const DB = 'app';
const PW = 'nm50-pg-password';
const id = `nm50pg${process.pid}`;
const name = `${id}-fleet-postgres`;
const VOL = `${name}-data`;
const WRITER = `${id}-writer`;
const NET = `${id}_default`;
const OWNER = 'reseed:1796000000000';
const composePath = path.join(h.dir, 'bots', id, 'docker-compose.yml');

const ok = (r: { status: number | null; out: string; err: string }) => {
  expect(r.status, r.err).toBe(0);
  return r.out;
};
const composeRuns = dockerRuns && docker(['compose', 'version']).status === 0;
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const socketSql = (sql: string) => docker(['exec', '-i', name, 'psql', '-X', '-U', 'dbm_admin', '-d', DB, '-tA', '-v', 'ON_ERROR_STOP=1'], sql);
const tcpSql = (sql: string) => docker(['run', '--rm', '--network', NET, '-e', `PGPASSWORD=${PW}`, PG_IMAGE, 'psql', '-X', '-h', name, '-U', 'dbm_admin', '-d', DB, '-tA', '-v', 'ON_ERROR_STOP=1', '-c', sql]);

function waitReady(): void {
  for (let i = 0; i < 240; i++) {
    if (docker(['exec', name, 'pg_isready', '-h', '127.0.0.1', '-q']).status === 0) return;
    pause(500);
  }
  throw new Error(`${name} did not become ready`);
}

let net: string | null = null;
afterAll(() => {
  if (dockerRuns) {
    docker(['rm', '-f', '-v', WRITER]);
    docker(['rm', '-f', '-v', name]);
    docker(['network', 'rm', NET]);
    docker(['volume', 'rm', '-f', VOL]);
    if (net) docker(['network', 'rm', net]);
  }
  fs.rmSync(h.dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32' || !dockerRuns)('NM50: the fenced start against real docker and Postgres 16 (Linux with docker)', () => {
  it('PG1: a writer that tries over TCP from before the start lands no row; the server reads the fence at its start; liftLaneFence lifts it as a lane does', async () => {
    expect(composeRuns, 'this row needs the docker compose plugin in the runner').toBe(true);
    net = docker(['network', 'inspect', 'dbm_internal']).status === 0 ? null : 'dbm_internal';
    if (net) ok(docker(['network', 'create', net]));
    process.env.DEPLOYMENT_MODE = 'docker';
    const fleetDb = { containerName: name, user: U, db: DB, volume: VOL, password: PW };
    seedBot({ sourceUrl: 'https://github.com/x/fully-modular-discord-bot', sanitizedName: id, status: 'stopped', fleetDb }, id);
    envManager.setEnvVars(id, { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: `postgresql://${U}:${PW}@${name}:5432/${DB}` });
    fs.mkdirSync(path.dirname(composePath), { recursive: true });
    fs.writeFileSync(composePath, addFleetPostgresService('services:\n  app:\n    image: app\n', containerManager.getBot(id) as any, fleetDb, { mode: 'docker' }));
    ok(docker(['compose', '-f', composePath, '-p', id, 'up', '-d', 'fleet-postgres']));
    waitReady();
    ok(socketSql('CREATE TABLE probe_rows (at timestamptz);'));
    ok(tcpSql('INSERT INTO probe_rows VALUES (now())'));
    ok(socketSql('TRUNCATE probe_rows;'));
    expect(await containerManager.stopContainerExact(name, 60)).toEqual({ ok: true });

    // The bot's stand-in: from before the start it tries an insert over TCP every 50 ms, as every bot of the machine could.
    ok(docker(['run', '-d', '--name', WRITER, '--network', NET, '-e', `PGPASSWORD=${PW}`, '--entrypoint', 'sh', PG_IMAGE, '-c',
      `while true; do psql -X -h ${name} -U dbm_admin -d ${DB} -v ON_ERROR_STOP=1 -c 'INSERT INTO probe_rows VALUES (now())' >> /tmp/log 2>&1 && echo ok >> /tmp/ok; sleep 0.05; done`]));
    pause(1000);

    expect(await containerManager.startFleetDbSidecar(id, { retireRetry: true, handedOver: true, fence: OWNER })).toEqual({ success: true, fence: 'held' });
    pause(5000);
    const log = docker(['exec', WRITER, 'cat', '/tmp/log']).out;
    const landed = docker(['exec', WRITER, 'sh', '-c', 'cat /tmp/ok 2>/dev/null | wc -l']).out.trim();
    ok(docker(['rm', '-f', '-v', WRITER]));
    expect(landed).toBe('0');
    expect(log).toContain('pg_hba.conf rejects connection');
    expect(ok(socketSql('SELECT count(*) FROM probe_rows;')).trim()).toBe('0');

    // What the server loaded at its start.
    expect(ok(socketSql('SHOW default_transaction_read_only;')).trim()).toBe('on');
    expect(ok(docker(['exec', name, 'cat', '/var/lib/postgresql/data/smdb-fence-owner']))).toBe(OWNER);
    const hba = ok(docker(['exec', name, 'cat', '/var/lib/postgresql/data/pg_hba.conf'])).split('\n');
    expect(hba.slice(0, 2)).toEqual([
      `host replication all all reject # smdb-fence-owner=${OWNER} # smdb-write-fence`,
      `host all all all reject # smdb-fence-owner=${OWNER} # smdb-write-fence`,
    ]);
    expect(await fleetBackup.fenceLayers(fleetDb)).toEqual({ readOnly: true, hba: true, readOnlyOwner: OWNER, hbaOwner: OWNER, ownerFile: OWNER });

    // A lane that ends lifts it with its owner, as it lifts a fence applyWriteFence set.
    expect(await fleetBackup.liftLaneFence(id, fleetDb, OWNER, 'a re-seed', 'retrying the re-seed retries the lift')).toBe('');
    expect(await fleetBackup.fenceLayers(fleetDb)).toEqual({ readOnly: false, hba: false, readOnlyOwner: null, hbaOwner: null, ownerFile: '' });
    ok(tcpSql('INSERT INTO probe_rows VALUES (now())'));
    expect(ok(socketSql('SELECT count(*) FROM probe_rows;')).trim()).toBe('1');
  }, 480_000);

  it('PG2: after a restart the fence is still in force (saved in the volume), and applyWriteFence takes it over with the same owner marks', async () => {
    expect(await containerManager.stopContainerExact(name, 60)).toEqual({ ok: true });
    expect(await containerManager.startFleetDbSidecar(id, { retireRetry: true, handedOver: true, fence: OWNER })).toEqual({ success: true, fence: 'held' });
    const fleetDb = containerManager.getBot(id)!.fleetDb!;
    expect(await containerManager.stopContainerExact(name, 60)).toEqual({ ok: true });
    ok(docker(['start', name]));
    waitReady();
    expect(tcpSql('SELECT 1').err).toContain('pg_hba.conf rejects connection');
    expect(ok(socketSql('SHOW default_transaction_read_only;')).trim()).toBe('on');
    const fence = await fleetBackup.applyWriteFence(fleetDb, OWNER, 'any');
    expect(fence).toMatchObject({ ok: true, changed: true, owned: { readOnly: true, hba: true } });
    expect(await fleetBackup.liftLaneFence(id, fleetDb, OWNER, 'a re-seed', 'retrying the re-seed retries the lift')).toBe('');
    expect(ok(tcpSql('SELECT 1')).trim()).toBe('1');
  }, 480_000);

  it("PG3 (review 1, finding 3): a running, unfenced database gets the fence in its volume ('files', not loaded), and a restart by docker brings it up fenced", async () => {
    const fleetDb = containerManager.getBot(id)!.fleetDb!;
    expect(ok(tcpSql('SELECT 1')).trim()).toBe('1');
    expect(await containerManager.startFleetDbSidecar(id, { retireRetry: true, handedOver: true, fence: OWNER })).toEqual({ success: true, fence: 'files' });
    expect(ok(tcpSql('SELECT 1')).trim()).toBe('1');
    ok(docker(['restart', name]));
    waitReady();
    expect(tcpSql('SELECT 1').err).toContain('pg_hba.conf rejects connection');
    expect(await fleetBackup.fenceLayers(fleetDb)).toEqual({ readOnly: true, hba: true, readOnlyOwner: OWNER, hbaOwner: OWNER, ownerFile: OWNER });
    expect(await fleetBackup.liftLaneFence(id, fleetDb, OWNER, 'a re-seed', 'retrying the re-seed retries the lift')).toBe('');
    expect(ok(tcpSql('SELECT 1')).trim()).toBe('1');
  }, 480_000);

  it('PG4 (review 1, finding 4): a volume whose pg_hba.conf is missing: the write fails and every file is put back, under BusyBox', async () => {
    const vol = `${id}-partial`;
    try {
      ok(docker(['volume', 'create', vol]));
      ok(docker(['run', '--rm', '--network', 'none', '-v', `${vol}:/pgdata`, '--entrypoint', 'sh', PG_IMAGE, '-c',
        "printf '16\\n' > /pgdata/PG_VERSION && printf '%s\\n' \"work_mem = '8MB'\" > /pgdata/postgresql.auto.conf"]));
      const error = await fleetBackup.writeStartFence(id, { containerName: name, user: U, db: DB, volume: vol }, OWNER);
      expect(error).toMatch(/^the write fence could not be written into the volume .* before the start \(.*\), so the database was not started; the files it had changed were put back$/);
      expect(ok(docker(['run', '--rm', '--network', 'none', '-v', `${vol}:/pgdata`, '--entrypoint', 'sh', PG_IMAGE, '-c', 'cd /pgdata && ls -A && cat postgresql.auto.conf']))).toBe("PG_VERSION\npostgresql.auto.conf\nwork_mem = '8MB'");
    } finally {
      docker(['volume', 'rm', '-f', vol]);
    }
  }, 480_000);
});
