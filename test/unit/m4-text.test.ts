import path from 'path';
import { describe, expect, it } from 'vitest';
import type { BackupFamilyStatus, Bot, Outcome } from '../../src/cli/tui/api';
import {
  backUpNowOutcome, backupAlertLines, backupStatusLines, connectionLineText, dbImageLines, dbImageOutcome, emptyBackupsText, fleetBackupBadges, formatBackupSize, hasDatabaseScreen, hostDataRoot, hostPathLines, joinStateLines, layoutOf, memoryLineText, migrateConfirmText,
  replicaLines, replicationLines, seedBannerLines, seedPurposeText, stateLineFor, stateLineText, switchLines, timeIn,
} from '../../src/cli/tui/dbtext';
import { family, HOUR, T0 } from './m4-fake';

const when = timeIn('UTC');
const fam = (over: Record<string, unknown> = {}) => family(over) as BackupFamilyStatus;
const texts = (lines: Array<{ text: string }>) => lines.map((l) => l.text);
const good = <T>(value: T): Outcome<T> => ({ ok: true, value });

describe('m4 dbtext: times, sizes and the layout rule', () => {
  it('writes times as YYYY-MM-DD HH:MM and the zone name', () => {
    expect(timeIn('UTC')(T0)).toBe('2026-11-14 10:00 UTC');
    expect(timeIn('Europe/Madrid')(T0)).toBe('2026-11-14 11:00 Europe/Madrid');
    expect(timeIn('America/New_York')(Date.UTC(2026, 10, 14, 3, 5))).toBe('2026-11-13 22:05 America/New_York');
    expect(timeIn('UTC')(NaN)).toBe('an unknown time');
  });

  it('an owed join replaces the joined line (NM46)', () => {
    expect(texts(joinStateLines({ host: 'main.invalid', port: 15432, machine: 'm' }))).toEqual(['Joined the main at main.invalid:15432 (m).']);
    expect(texts(joinStateLines({ host: 'main.invalid', port: 15432, machine: 'm', owed: 'No list yet.', addressesError: 'boom' }))).toEqual(['No list yet.', 'boom']);
    expect(texts(joinStateLines({ owed: 'No list yet.' }))).toEqual(['No list yet.']);
    const answer = (join: Record<string, unknown>) => texts(replicaLines(good({ replica: { present: true, record: { primaryHost: 'm', primaryPort: 1 }, live: { running: true, inRecovery: true, receiverStatus: 'streaming' } }, join } as any), when)).join('\n');
    expect(answer({ host: 'm', port: 1, machine: 'm' })).toContain('Apply (in place) or Restart on the bot screen');
    expect(answer({ host: 'm', port: 1, machine: 'm', owed: 'No list yet.' })).not.toContain('Apply (in place)');
  });

  it('formatBackupSize gives B, KB and MB; seedPurposeText names the seed\'s purpose', () => {
    expect([formatBackupSize(900), formatBackupSize(2048), formatBackupSize(5_400_000)]).toEqual(['900 B', '2.0 KB', '5.1 MB']);
    expect(seedPurposeText('reseed-standby', true, 'cleared')).toBe('Rebuilding the copy (it had been emptied by a Re-seed or rebuild that stopped)');
    expect(seedPurposeText('reseed-standby', true, undefined)).toBe('Rebuilding the copy');
    expect(seedPurposeText('reseed-standby', false, undefined)).toBe('Re-seeding the standby');
    expect(seedPurposeText('provision', false, undefined)).toBe('Provisioning the standby');
  });

  it('picks the layout from the fleet fields, and offers the database screen by the bot\'s fields', () => {
    const b = (over: Partial<Bot>): Bot => ({ id: 'b1', ...over });
    expect(layoutOf(b({}))).toBe('none');
    expect(layoutOf(b({ fleetDb: {} }))).toBe('main');
    expect(layoutOf(b({ fleetDbReplica: {} }))).toBe('copy');
    expect(layoutOf(b({ hasDbBackups: true }))).toBe('copy');
    expect(hasDatabaseScreen(b({}))).toBe(false);
    expect(hasDatabaseScreen(b({ fleetDb: {} }))).toBe(false);
    expect(hasDatabaseScreen(b({ appHooks: true }))).toBe(true);
    expect(hasDatabaseScreen(b({ fleetBackup: {} }))).toBe(true);
  });

  it('takes the host folder by hostBotDirFor\'s rule', () => {
    expect(hostDataRoot({ HOST_DATA_DIR: '/srv/data//', DATA_DIR: '/data/data' })).toBe('/srv/data');
    expect(hostDataRoot({ HOST_DATA_DIR: 'D:\\smdb\\data' })).toBe('D:/smdb/data');
    expect(hostDataRoot({ DATA_DIR: 'rel/data' })).toBe(path.resolve('rel/data').replace(/\\/g, '/'));
    expect(hostDataRoot({})).toBeNull();
    expect(hostPathLines('/srv/data', 'b1', 'x.dump', true)).toEqual([
      'Folder on the host: /srv/data/backups/b1/fleet-postgres', 'Dump: x.dump', 'Counts file: x.dump.json', 'Copy both files to keep the counts check.',
    ]);
    expect(hostPathLines(null, 'b1', 'x.dump', false)).toEqual([
      "In the manager's data folder: backups/b1/fleet-postgres", 'Dump: x.dump', 'Counts file: x.dump.json could not be read.',
    ]);
  });
});

describe('m4 dbtext: backup lines', () => {
  it('backupStatusHtml: off, scope, seed, paused, failing, last error, list error, copy and none yet', () => {
    expect(texts(backupStatusLines(fam({ enabled: false }), when))[0]).toBe('Backups are off for this bot: no backup is taken and none is deleted.');
    expect(backupStatusLines(fam({ skip: 'scope' }), when)).toEqual([]);
    expect(texts(backupStatusLines(fam({ skip: 'seed' }), when))).toEqual(['Backups of this copy start after its seed finishes.']);
    expect(texts(backupStatusLines(fam({ paused: true }), when))[0]).toBe(
      'The database container is not running, so no backup is taken; nothing can change in it while it is stopped. Newest backup: hourly-2026-11-14T09-00-00-000Z.dump.');
    const failing = backupStatusLines(fam({ failingSince: T0 - 4 * HOUR, lastError: 'pg_dump exited 1', alerts: { dumps: { text: 'x', since: T0, dm: 'failed', dmError: 'the bot is stopped' }, test: null } }), when);
    expect(texts(failing)).toContain('No backup has succeeded since 2026-11-14 06:00 UTC. Last error: pg_dump exited 1.');
    expect(texts(failing)).toContain('The message to the owner could not be sent: the bot is stopped. The manager tries again every hour.');
    expect(failing[0].error).toBe(true);
    expect(texts(backupStatusLines(fam({ lastError: 'disk full' }), when))[0]).toBe('The last backup attempt failed: disk full. The next attempt starts at the next hour.');
    expect(texts(backupStatusLines(fam({ listError: 'The backup folder could not be read' }), when))[0]).toBe('The backup folder could not be read.');
    expect(texts(backupStatusLines(fam({ family: 'copy', dataAt: null }), when))[0]).toBe(
      'Last backup of this copy: hourly-2026-11-14T09-00-00-000Z.dump at 2026-11-14 09:00 UTC, holding no replayed change yet.');
    expect(texts(backupStatusLines(fam({ lastFile: null, lastAt: null, test: null }), when))).toEqual([
      'No backup yet; the first one starts within a minute.', 'No test restore yet; the first runs after the daily backup at 04:00.',
    ]);
  });

  it('backupTestHtml: running, interrupted and failed', () => {
    const t = (test: Record<string, unknown>) => texts(backupStatusLines(fam({ lastFile: null, test: { file: 'd.dump', startedAt: T0, finishedAt: T0, ...test } }), when))[1];
    expect(t({ result: 'running' })).toBe('Test restore of d.dump running since 2026-11-14 10:00 UTC.');
    expect(t({ result: 'interrupted' })).toBe('Test restore of d.dump was cut short by a manager restart; it runs again within a minute.');
    expect(t({ result: 'failed', text: 'counts differ' })).toBe('Test restore of d.dump failed at 2026-11-14 10:00 UTC: counts differ.');
  });

  it('backupAlertHtml: every message outcome', () => {
    const a = (over: Record<string, unknown>) => texts(backupAlertLines({ text: 'x', since: T0, dmAt: T0, ...over }, when))[0];
    expect(a({ dm: 'sent', dmRepeat: true })).toBe('At 2026-11-14 10:00 UTC the bot answered that it had already posted this message, so it posted nothing new.');
    expect(a({ dm: 'sent', dmPlace: 'channel', dmNote: 'posted in #owner' })).toBe("The owner was sent a message in the owner messages channel at 2026-11-14 10:00 UTC. The bot's note: posted in #owner");
    expect(a({ dm: 'sent', dmPlace: 'dm' })).toBe('The owner was sent a DM at 2026-11-14 10:00 UTC.');
    expect(a({ dm: 'sent' })).toBe('The owner was sent a Discord message at 2026-11-14 10:00 UTC.');
    expect(a({ dm: 'pending' })).toBe('The message to the owner is being sent.');
    expect(a({ dm: 'unknown' })).toBe("The bot did not answer within 30 s, so the manager can't confirm the owner got the message.");
    expect(a({ dm: 'unknown', dmError: 'timeout' })).toBe("The manager can't confirm the owner got the message: timeout.");
    expect(a({ dm: 'unsupported' })).toBe('This app has no notify-owner hook, so this failure shows only here.');
  });

  it('NM132: a database that is down has one badge in red, with the text of every alert on a line of its own', () => {
    const down = (text: string) => ({ alerts: { dumps: null, test: null, down: { text, since: T0, dm: 'sent' } } });
    expect(fleetBackupBadges({ main: fam(down('The main is down.')), copy: fam({ family: 'copy', ...down('The copy is down.') }) }))
      .toEqual([{ text: 'Database down', title: 'The main is down.\nThe copy is down.', danger: true }]);
  });

  it('NM132: a database that is down and was not tried yet says when the manager starts it, and not as an error', () => {
    expect(backupStatusLines(fam({ paused: true, down: { since: T0, error: null } }), when)[0])
      .toEqual({ text: 'The database has not run since 2026-11-14 10:00 UTC while the bot runs; the manager starts it within two minutes.' });
  });

  it('NM132: a database that is down takes no backup, and the line names the newest one or none', () => {
    const lines = (over: Record<string, unknown>) => texts(backupStatusLines(fam({ paused: true, test: null, down: { since: T0, error: null }, ...over }), when)).slice(1);
    const test = 'No test restore yet; the first runs after the daily backup at 04:00.';
    expect(lines({})).toEqual(['No backup is taken while the database is down. Newest backup: hourly-2026-11-14T09-00-00-000Z.dump.', test]);
    expect(lines({ lastFile: null, lastAt: null })).toEqual(['No backup is taken while the database is down. Newest backup: none.', test]);
  });

  it('NM132: a database container that is not running and has no backup says that the newest is none', () => {
    expect(texts(backupStatusLines(fam({ paused: true, lastFile: null, lastAt: null, test: null }), when))).toEqual([
      'The database container is not running, so no backup is taken; nothing can change in it while it is stopped. Newest backup: none.',
      'No test restore yet; the first runs after the daily backup at 04:00.',
    ]);
  });

  it.each([
    ['aside', "No backups. Backups wait until a dump is restored into the new database, which does not hold the bot's data yet."],
    ['notice', 'No backups. Backups wait while the notice of the last restore stands: restore a dump again, or dismiss the notice to keep the database as it is now.'],
  ])('NM132: an empty list of backups says why the schedule waits (%s)', (skip, text) => {
    expect(emptyBackupsText({ enabled: true, scoped: true, main: fam({ skip, lastFile: null, lastAt: null, test: null }) })).toBe(text);
  });
});

describe('m4 dbtext: the top lines, seed, replication and move', () => {
  it('state, memory and connection lines for each answer', () => {
    expect(stateLineText(null)).toBe('Reading the state.');
    expect(stateLineText({ ok: false, text: 'Bot not found' })).toBe('Bot not found');
    expect(memoryLineText(good({ memory: { running: true, room: null, error: 'docker reported no memory use' }, sent: { kind: 'no-hook' } }))).toBe(
      "Room to reshard beside the running shards: can't confirm: docker reported no memory use; this bot's build does not take the reading");
    expect(memoryLineText(good({ memory: { running: true, room: false, useMb: 900, freeMb: 100 }, sent: { kind: 'failed', unknown: true, error: 'timeout' } }))).toBe(
      "Room to reshard beside the running shards: no, 100 MB free for 900 MB; can't confirm the bot got it: timeout");
    expect(memoryLineText({ ok: false, text: '' })).toBe("Room to reshard beside the running shards: can't confirm: the manager refused the reading");
    expect(connectionLineText(good({ connections: { state: 'none' } }))).toBe('');
    expect(connectionLineText(good({ connections: { state: 'read', machines: 1, count: 10, allowed: 97 } }))).toBe('');
    expect(connectionLineText(good({ connections: { state: 'unread', error: 'psql failed' } }))).toBe(
      "Connections: can't confirm that this database accepts every connection the bot can open: psql failed");
  });

  it('NM180: Off names the database login only for a bot whose database this manager runs', () => {
    expect(stateLineFor('off', 'database')).toBe("The bot is stopped. The manager also tries to block the bot's login in its database, and to keep the database running for backups and copies.");
    for (const kind of ['json', 'copy', 'external', 'none', null]) expect(stateLineFor('off', kind)).toBe('The bot is stopped.');
  });

  it('the seed banner: parked, cancelling and the pins warning', () => {
    expect(texts(seedBannerLines(good({ replica: { pinsWarning: 'A compose still sets DATABASE_URL.', parkedSeed: { purpose: 'reseed-stale-primary', phase: 'restoring', lastError: 'pg_restore failed', safetyDump: 's.dump' } } })))).toEqual([
      'A compose still sets DATABASE_URL.', 'Re-seeding this database as a standby stopped during restoring: pg_restore failed',
      'A safety dump of this database, taken under a write fence, is kept with the backups as s.dump.',
    ]);
    expect(texts(seedBannerLines(good({ replica: { provisioning: { purpose: 'reseed-stale-primary', phase: 'seeding', forSeconds: 3, cancelRequested: true } } })))).toContain('Cancelling at the next step...');
    expect(seedBannerLines(good({ replica: { present: false } }))).toEqual([]);
  });

  it('replication: database states, reachability, every slot kind and the unfinished disable', () => {
    const r = (over: Record<string, unknown>, live: Record<string, unknown> | null = { sslOn: true, slotWalKeep: '4096MB', slots: [] }) =>
      texts(replicationLines(good({ replication: { enabled: true, publicHost: 'db.example.net', hostPort: 15432, ...(live ? { live } : {}), ...over } }), when));
    expect(r({}, { sslOn: false, slotWalKeep: '-1', slots: [] })[0]).toBe(
      'Replication endpoint db.example.net:15432 (TLS required off this machine) - ssl not active yet, restart the instance - WAL retention UNBOUNDED');
    expect(r({ probeError: 'psql: timeout' }, null)[0]).toBe('Replication endpoint db.example.net:15432 (TLS required off this machine) - could not read the database (psql: timeout)');
    expect(r({}, null)[0]).toBe('Replication endpoint db.example.net:15432 (TLS required off this machine) - database not running');
    expect(r({ disablingSince: '2026-11-14T09:00:00.000Z' })[1]).toContain('A Disable of replication started on 2026-11-14 09:00 UTC did not finish');
    expect(r({ reachability: { ok: false, unchecked: true, error: 'no password', ageSeconds: 0 } })).toContain('Endpoint not checked: no password');
    expect(r({ reachability: { ok: false, error: 'timeout', ageSeconds: 30 } })).toContain(
      'Endpoint NOT reachable from containers yet (restart pending, or blocked by a firewall / hairpin routing): timeout (checked 30s ago)');
    expect(r({})).toContain("No copy attached: this machine dying would take this bot's database with it. Paste the join code into another machine's manager to add one.");
    const slot = (s: Record<string, unknown>) => r({}, { sslOn: true, slotWalKeep: '1024MB', slots: [{ slot: 'smdb_copy_a', fleet: true, machine: null, clientAddr: '10.0.0.5', active: true, state: 'streaming', ...s }] })[1];
    expect(slot({ walStatus: 'lost' })).toContain('The copy on slot smdb_copy_a (10.0.0.5) was invalidated');
    expect(slot({ walStatus: 'unreserved' })).toContain('is past the WAL bound and about to be invalidated');
    expect(slot({ walStatus: 'reserved', active: false, retainedBytes: 3 * 1048576 })).toContain('is not connected: its copy, if it still exists, is falling behind, and the slot keeps 3 MB of WAL');
    expect(slot({ walStatus: 'reserved', state: 'catchup' })).toContain('is catchup, not streaming: the copy is going stale.');
    expect(slot({ walStatus: 'reserved', replayLagSeconds: 90, behindBytes: 5 * 1048576, retainedBytes: 600 * 1048576 })).toBe(
      'The copy on slot smdb_copy_a (10.0.0.5): streaming, 5 MB behind, replay lag 90.0s - a take-over by it now would lose that much - retains 600 MB of WAL (bound 1024 MB)');
    expect(r({}, { sslOn: true, slotWalKeep: '4096MB', slots: [{ slot: 'other_slot', fleet: false, walStatus: 'reserved', active: true }] })).toContain('Slot other_slot (not a fleet copy): reserved, active');
  });

  it('move: the generation line, its error, its absence under a switch record, and the copy layout', () => {
    const main: Bot = { id: 'b1', fleetDb: {} };
    expect(texts(switchLines(main, good({ lines: ['x'], generation: { error: 'docker did not answer' } })))).toEqual(["Can't confirm this database's generation: docker did not answer", 'x']);
    expect(texts(switchLines(main, good({ lines: [], generation: { machine: '', generation: 2, since: null } })))).toEqual(['This database is the main, generation 2.']);
    expect(texts(switchLines({ id: 'b1', fleetDb: { receive: { expiresAt: '2026-11-14T12:00:00.000Z' } } }, good({ lines: ['Waiting for a push.'], generation: { machine: 'a', generation: 1 } })))).toEqual(['Waiting for a push.']);
    expect(texts(switchLines({ id: 'b1' }, { ok: null, text: 'timeout' }))).toEqual(['No answer from the manager (timeout); the move controls are not shown. Retrying.']);
    expect(texts(switchLines(main, { ok: null, text: 'timeout' }))).toEqual(['No answer from the manager (timeout); the move controls other than Keep this machine as the main are not shown. Retrying.']);
    expect(texts(switchLines({ id: 'b1' }, good({ lines: ['Take over is open.'], generation: { machine: 'a', generation: 1 } })))).toEqual(['Take over is open.']);
  });

  it('NM53: a standing peer check failure is one error line after the generation line; none without it', () => {
    const main: Bot = { id: 'b1', fleetDb: {} };
    const text = 'This machine could not check whether another database replaced it as the main: copy-box did not answer. It keeps checking every 5 minutes.';
    expect(switchLines(main, good({ lines: ['x'], generation: { machine: 'a', generation: 3 }, peerCheck: { state: 'failed', text } }))).toEqual([
      { text: 'This database is the main: a, generation 3.' }, { text, error: true }, { text: 'x' }]);
    expect(texts(switchLines(main, good({ lines: ['x'], generation: { machine: 'a', generation: 3 } })))).toEqual(['This database is the main: a, generation 3.', 'x']);
  });
});

describe('NM113 dbtext: the question of the database image step', () => {
  const D = `postgres@sha256:${'d'.repeat(64)}`;
  const E = `postgres@sha256:${'e'.repeat(64)}`;
  const D12 = `postgres@sha256:${'d'.repeat(12)}`;
  const E12 = `postgres@sha256:${'e'.repeat(12)}`;
  const p = { container: 'smdb-db-b1', from: { image: D, version: '16.4' }, to: { image: E, version: '16.6' }, bots: ['mybot'], copiesFirst: false };

  it('names the container, both versions with short digests and the one bot it disconnects, and no copies', () => {
    expect(dbImageLines(p)).toEqual([
      'Update the database image?',
      `The database container smdb-db-b1 moves from PostgreSQL 16.4 (${D12}) to PostgreSQL 16.6 (${E12}). This restarts it: mybot loses the connection to the database until it answers again. Its data stays on its volume; if it does not answer within 30 seconds, it is started again on the image it ran before.`,
    ]);
  });

  it('advises updating the copies on other machines first when there are any', () => {
    expect(dbImageLines({ ...p, copiesFirst: true }).slice(2)).toEqual([
      'This database has copies on other machines: PostgreSQL advises updating the copies first. Each machine keeps its own image until this step runs there.',
    ]);
  });

  it('names every bot of a shared database, in the plural', () => {
    expect(dbImageLines({ ...p, bots: ['mybot', 'other'] })[1]).toContain('This restarts it: mybot, other lose the connection to the database until it answers again.');
  });

  it('says that a version could not be read', () => {
    expect(dbImageLines({ ...p, from: { image: D, version: null } })[1]).toContain(`moves from an unread PostgreSQL version (${D12}) to PostgreSQL 16.6 (${E12}).`);
  });

  it('says that the images could not be read when the answer holds none, and invents no container name', () => {
    expect(dbImageLines({ bots: ['mybot'] })[1]).toContain('The database container  moves from an unread image to an unread image. This restarts it: mybot loses');
  });

  it('NM183: says why it cannot name the other bots on the database', () => {
    expect(dbImageLines({ ...p, unlisted: 'the list of bots could not be read' }).slice(2)).toEqual([
      "The manager can't tell which other bots use this database (the list of bots could not be read); any that do lose the connection too.",
    ]);
  });

  it('NM183: so does the question of a migration to JSON files, which names the sharers when it knows them', () => {
    const ask = (view: Record<string, unknown>) => migrateConfirmText({ id: 'b1', displayName: 'B1' }, { to: 'file', ...view });
    expect(ask({ sharers: ['S2'] })).toContain(' S2 use the same database: they are stopped for the migration and stay stopped after it.');
    const unread = ask({ sharers: [], unlisted: 'the list of bots could not be read' });
    expect(unread).toContain(" The manager can't tell which other bots use the same database (the list of bots could not be read); each one it finds is stopped for the migration and stays stopped after it.");
    expect(unread).toContain('no other bot is stopped while that move runs');
    expect(ask({ sharers: [] })).not.toContain('other bot');
  });

  it('says "this bot" when the answer names no bot', () => {
    expect(dbImageLines({ ...p, bots: [] })[1]).toContain('This restarts it: this bot lose');
  });

  it('shows a reference that does not end in its digest whole', () => {
    expect(dbImageLines({ ...p, from: { image: `${D}-old`, version: '16.4' } })[1]).toContain(`moves from PostgreSQL 16.4 (${D}-old) to`);
  });
});

describe('NM113 dbtext: the outcome of the database image step', () => {
  it('no answer from the manager is told as can\'t confirm', () => {
    expect(dbImageOutcome({ ok: null, text: 'timeout' })).toEqual({
      ok: null, text: "No answer from the manager; can't confirm whether the database image was updated. Check the bot's log before trying again.",
    });
  });

  it('a refusal is told with its reason, and as not updated when it has none', () => {
    expect(dbImageOutcome({ ok: false, text: 'boom' })).toEqual({ ok: false, text: 'boom' });
    expect(dbImageOutcome(good({ success: false, error: 'The pull failed' }))).toEqual({ ok: false, text: 'The pull failed' });
    expect(dbImageOutcome(good({ success: false }))).toEqual({ ok: false, text: 'The database image was not updated' });
  });

  it('a success is told in the manager\'s words', () => {
    expect(dbImageOutcome(good({ success: true, message: 'The database container smdb-db-b1 runs PostgreSQL 16.6 and answers' }))).toEqual({
      ok: true, text: 'The database container smdb-db-b1 runs PostgreSQL 16.6 and answers.',
    });
  });

  it('a success with no message says that the step finished', () => {
    expect(dbImageOutcome(good({ success: true }))).toEqual({ ok: true, text: 'The database image step finished.' });
  });
});

describe('NM132 dbtext: the outcome of a backup asked for at once', () => {
  it('no answer from the manager is told as can\'t be confirmed', () => {
    expect(backUpNowOutcome({ ok: null, text: 'timeout' })).toEqual({
      ok: null, text: "No answer from the manager, so the backup can't be confirmed; it may still be running. Check the list of backups before trying again.",
    });
  });

  it('a refused call is a failure with its reason, and says that the backup failed when it has none', () => {
    expect(backUpNowOutcome({ ok: false, text: 'boom' })).toEqual({ ok: false, text: 'boom' });
    expect(backUpNowOutcome({ ok: false, text: '' })).toEqual({ ok: false, text: 'The backup failed' });
  });

  it('a backup that was made is a success and names its file', () => {
    expect(backUpNowOutcome(good({ success: true, file: 'hourly-x.dump' }))).toEqual({ ok: true, text: 'Backup made: hourly-x.dump.' });
  });

  it('a failure, or a success that names no file, is never told as a backup', () => {
    expect(backUpNowOutcome(good({ success: false, error: 'The disk is full' }))).toEqual({ ok: false, text: 'The disk is full' });
    expect(backUpNowOutcome(good({ success: false }))).toEqual({ ok: false, text: 'The backup failed' });
    expect(backUpNowOutcome(good({ success: true }))).toEqual({ ok: false, text: 'The backup failed' });
    expect(backUpNowOutcome(good({ success: false, file: 'hourly-x.dump', error: 'The disk is full' }))).toEqual({ ok: false, text: 'The disk is full' });
  });
});
