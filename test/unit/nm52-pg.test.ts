import { afterAll, describe, expect, it, vi } from 'vitest';

// NM52 against real docker and Postgres 16: the rows counted from a dump's file (readArchiveCounts, pg_restore -f - in
// the database container) equal the database's own counts (COUNTS_SQL). Skipped on Windows and without docker; the
// main session runs it on Linux.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm52-pg-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir };
});

vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import * as fs from 'fs';
import * as path from 'path';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { COUNTS_SQL, parseCountLines } from '../../src/instance/backupFiles';
import { Cluster, docker, dockerRuns, startCluster } from './pg-cluster';

const name = `nm52pg${process.pid}`;
let cluster: Cluster | null = null;

afterAll(() => {
  cluster?.remove();
  fs.rmSync(h.dir, { recursive: true, force: true });
});

const SCHEMA = `
CREATE SCHEMA smdb_data;
CREATE TABLE smdb_data.meta (k text PRIMARY KEY, v text);
INSERT INTO smdb_data.meta VALUES ('schema', '8'), ('two
lines', E'a\\\\.b'), ('slash dot', E'\\\\.'), ('empty', ''), ('null', NULL);
CREATE TABLE smdb_data.empty_one (x integer);
CREATE TABLE smdb_data.store (guild_id text NOT NULL, v jsonb) PARTITION BY HASH (guild_id);
CREATE TABLE smdb_data.store_p0 PARTITION OF smdb_data.store FOR VALUES WITH (MODULUS 2, REMAINDER 0);
CREATE TABLE smdb_data.store_p1 PARTITION OF smdb_data.store FOR VALUES WITH (MODULUS 2, REMAINDER 1);
INSERT INTO smdb_data.store SELECT 'g' || i, jsonb_build_object('n', i, 'text', E'line\\none') FROM generate_series(1, 500) i;
CREATE UNLOGGED TABLE public.scratch (x integer);
INSERT INTO public.scratch SELECT generate_series(1, 7);
CREATE SCHEMA "My Schema";
CREATE TABLE "My Schema"."Ta""ble" (id integer);
INSERT INTO "My Schema"."Ta""ble" SELECT generate_series(1, 3);
CREATE TABLE public."two
lines" ("col
umn" text);
INSERT INTO public."two
lines" VALUES ('x'), (E'y\\nz');
CREATE TABLE public."tablé" (id integer);
INSERT INTO public."tablé" SELECT generate_series(1, 4);
CREATE TYPE public.ty AS (a integer);
CREATE TABLE public.typed OF public.ty;
INSERT INTO public.typed VALUES (1), (2);
CREATE TABLE public.big (id integer, t text);
INSERT INTO public.big SELECT i, repeat('x', 300) FROM generate_series(1, 20000) i;
`;

describe.skipIf(process.platform === 'win32' || !dockerRuns)('NM52: a dump counted from its file against real Postgres 16 (Linux with docker)', () => {
  it('PG1: every table COUNTS_SQL counts, with the same rows, and nothing else', async () => {
    cluster = startCluster({ name, user: 'app', db: 'app', password: 'nm52-pg-password' });
    const made = cluster.psql('dbm_admin', SCHEMA);
    expect(made.status, made.err).toBe(0);
    const dumped = docker(['exec', name, 'pg_dump', '-U', 'dbm_admin', '-d', 'app', '-Fc', '-B', '-f', '/tmp/nm52.dump']);
    expect(dumped.status, dumped.err).toBe(0);
    const file = path.join(h.dir, 'nm52.dump');
    const copied = docker(['cp', `${name}:/tmp/nm52.dump`, file]);
    expect(copied.status, copied.err).toBe(0);

    const counted = await fleetBackup.readArchiveCounts(name, file);
    const own = cluster.psql('dbm_admin', `${COUNTS_SQL};`);
    expect(own.status, own.err).toBe(0);
    const recorded = parseCountLines(own.out);
    expect(recorded.ok).toBe(true);
    expect(counted).toEqual({ ok: true, counts: (recorded as { counts: Record<string, number> }).counts });
    const counts = (counted as { counts: Record<string, number> }).counts;
    expect(counts['smdb_data.meta']).toBe(5);
    expect(counts['smdb_data.empty_one']).toBe(0);
    expect(counts['smdb_data.store_p0'] + counts['smdb_data.store_p1']).toBe(500);
    expect(counts['"My Schema"."Ta""ble"']).toBe(3);
    expect(counts['public."two\nlines"']).toBe(2);
    expect(counts['public."tablé"']).toBe(4);
    expect(counts['public.typed']).toBe(2);
    expect(counts['public.big']).toBe(20000);
    expect('smdb_data.store' in counts).toBe(false);
    expect('public.scratch' in counts).toBe(false);
  }, 300000);

  it('PG2: a file that is not a whole archive fails the count with pg_restore\'s error', async () => {
    const file = path.join(h.dir, 'nm52.dump');
    const cut = path.join(h.dir, 'cut.dump');
    fs.writeFileSync(cut, fs.readFileSync(file).subarray(0, 2000));
    const counted = await fleetBackup.readArchiveCounts(name, cut);
    expect(counted.ok).toBe(false);
    expect((counted as { error: string }).error).toMatch(/pg_restore exited with code 1: pg_restore: error: /);
  });
});
