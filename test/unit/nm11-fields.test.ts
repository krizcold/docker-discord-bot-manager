import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { findAppCapabilities } from '../../src/config/appCapabilities';
import { buildWizardEnvList } from '../../src/env/envList';

const URL = 'https://github.com/krizcold/fully-modular-discord-bot';
const PG = { key: 'DATA_BACKEND', equals: 'postgres' };
const fields = () => findAppCapabilities(URL)?.wizardFields ?? [];
const row = (k: string) => fields().find(f => f.key === k);

describe('NM11: the fleet shard fields', () => {
  it('lists the keys in order', () => {
    expect(fields().map(f => f.key)).toEqual(['DEVS', 'DISCORD_CLIENT_SECRET', 'FLEET_SHARD_COUNT', 'FLEET_SHARD_CAPACITY', 'FLEET_TAKEOVER_SECONDS', 'FLEET_SHARD_RETURN', 'FLEET_RESHARD_OVERLAP', 'NODE_NAME', 'DATA_BACKEND', 'DATA_BACKEND_URL', 'DATA_NOTICE_CHECK']);
  });
  it('FLEET_SHARD_COUNT label and type', () => {
    expect(row('FLEET_SHARD_COUNT')).toMatchObject({ displayLabel: 'Fleet Shard Count', inputType: 'number', advanced: true, defaultValue: '' });
    expect(row('FLEET_SHARD_COUNT')?.showWhen).toBeUndefined();
  });
  it('FLEET_SHARD_COUNT says a change reshards', () => {
    expect(row('FLEET_SHARD_COUNT')?.description).toBe("Total shards across all machines. Blank = Discord's recommended count. Changing it reshards the whole bot; on a database bot, machines whose value did not change follow the database.");
  });
  it('FLEET_SHARD_CAPACITY', () => {
    expect(row('FLEET_SHARD_CAPACITY')).toMatchObject({
      displayLabel: 'Fleet Shard Capacity', inputType: 'number', advanced: true, defaultValue: '', showWhen: PG,
      description: 'How many shards this machine takes before others do; default 1, 0 for none. A machine takes more when no other machine has room.',
    });
  });
  it('FLEET_TAKEOVER_SECONDS', () => {
    expect(row('FLEET_TAKEOVER_SECONDS')).toMatchObject({
      displayLabel: 'Fleet Takeover Seconds', inputType: 'number', advanced: true, defaultValue: '', showWhen: PG,
      description: 'Seconds another machine waits before it takes a shard this machine stopped renewing; a whole number from 15 to 3600, default 30. This machine leaves Discord when it has not renewed for two thirds of it.',
    });
  });
  it('FLEET_SHARD_RETURN', () => {
    expect(row('FLEET_SHARD_RETURN')).toMatchObject({
      displayLabel: 'Fleet Shard Return', options: [{ value: 'true' }, { value: 'false' }], advanced: true, defaultValue: 'true', showWhen: PG,
      description: "true: once a machine with room has been healthy for 5 minutes, this machine gives it back the shards it first held and moves to it the shards above this machine's target. false: this machine does neither. Default true.",
    });
  });
  it('FLEET_RESHARD_OVERLAP', () => {
    expect(row('FLEET_RESHARD_OVERLAP')).toMatchObject({
      displayLabel: 'Fleet Reshard Overlap', options: [{ value: 'true' }, { value: 'false' }], advanced: true, defaultValue: 'true',
      description: 'Reshard beside the running shards when every machine has room. false: the bot reshards only when FLEET_SHARD_COUNT changes, by stopping and starting every machine. Default true.',
    });
    expect(row('FLEET_RESHARD_OVERLAP')?.showWhen).toBeUndefined();
  });
  it('PIN_TEST_GUILD_SHARD is gone', () => {
    expect(row('PIN_TEST_GUILD_SHARD')).toBeUndefined();
  });
  it('the five rows reach the wizard list in the Fleet group', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nm11-'));
    try {
      const vars = buildWizardEnvList(dir, { sourceUrl: URL }).vars;
      for (const k of ['FLEET_SHARD_COUNT', 'FLEET_SHARD_CAPACITY', 'FLEET_TAKEOVER_SECONDS', 'FLEET_SHARD_RETURN', 'FLEET_RESHARD_OVERLAP']) {
        expect(vars.find(v => v.key === k), k).toMatchObject({ group: 'Fleet' });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

const BOUNDS: Record<string, { min?: number; max?: number; step?: number }> = {
  FLEET_SHARD_COUNT: { min: 1, step: 1 },
  FLEET_SHARD_CAPACITY: { min: 0, step: 1 },
  FLEET_TAKEOVER_SECONDS: { min: 15, max: 3600, step: 1 },
};

describe('NM11 fix 1: number bounds', () => {
  it('the record carries each field\'s bounds', () => {
    for (const [k, b] of Object.entries(BOUNDS)) expect({ min: row(k)?.min, max: row(k)?.max, step: row(k)?.step }, k).toEqual({ max: undefined, ...b });
  });
  it('the editor list carries the bounds through envFieldMeta', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nm11-ed-'));
    const prev = { d: process.env.DATA_DIR, r: process.env.DATA_ROOT };
    process.env.DATA_DIR = dir;
    process.env.DATA_ROOT = path.join(dir, 'DATA');
    try {
      const { buildBotEnvList } = await import('../../src/env/envList');
      const rows = buildBotEnvList(dir, 'nm11bot', 'DISCORD_TOKEN', URL);
      for (const [k, b] of Object.entries(BOUNDS)) {
        const r = rows.find(v => v.key === k);
        expect({ min: r?.min, max: r?.max, step: r?.step }, k).toEqual({ max: undefined, ...b });
      }
    } finally {
      process.env.DATA_DIR = prev.d;
      process.env.DATA_ROOT = prev.r;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
