import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '../../src/cli/client';
import { dispatch } from '../../src/cli/commands';
import { actionRows } from '../../src/cli/tui/actions';
import { DatabaseScreen } from '../../src/cli/tui/database';
import { backupStatusLines, keptOutcome, keptPutBackQuestion, keptSetLine } from '../../src/cli/tui/dbtext';
import { botList, fake, ok } from './m2-fake';
import { Session } from '../../src/cli/tui/session';
import { copyBot, family, hooksBot, mainBot, T0 } from './m4-fake';
import { TEST_WAIT_MS } from './wait';

const FILE = 'daily-2026-11-14T04-00-00-000Z.dump';
const B = '/api/bots/b1';
const PAGE = 400;

async function screen(replies: Array<Record<string, unknown>>, bot = mainBot()) {
  const f = fake().on('GET', '/api/bots', botList([bot]));
  const sent: unknown[] = [];
  const asked: string[] = [];
  const client = { ...f.client, request: async (method: string, path: string, opts: any) => {
    if (method === 'POST' && path.startsWith(`${B}/fleet-backups/`)) { sent.push(opts?.body); asked.push(path); return { status: 200, ok: true, body: replies.shift() }; }
    return f.client.request(method, path, opts);
  } } as unknown as Client;
  const session = new Session(f.client, () => T0);
  await session.refresh();
  const reports: unknown[] = [];
  const db = new DatabaseScreen(client, () => {}, 'b1', session as any, { limitMs: 500, timeZone: 'UTC' }, (r) => { reports.push(r); });
  (db as any).got.backups = { ok: true, value: { success: true, backups: [{ file: FILE, size: 1, mtime: T0 }] } };
  const text = () => db.view(100, PAGE).body.join(' ').replace(/\s+/g, ' ');
  const until = (what: string) => vi.waitFor(() => expect(text() + (db.notice ?? '')).toContain(what), { timeout: TEST_WAIT_MS, interval: 5 });
  return { db, sent, asked, text, until, reports, on: f.on, calls: f.calls, keys: () => db.view(100, PAGE).keys };
}
const press = (db: DatabaseScreen, input: string, key: Record<string, boolean> = {}) => { db.view(100, PAGE); (db as any).keyIn(input, key, false); };
const idle = (s: { db: DatabaseScreen }) => vi.waitFor(() => expect((s.db as any).busy).toBeNull(), { timeout: TEST_WAIT_MS, interval: 5 });

describe('NM89: the restore asks on the Database screen', () => {
  it('each question opens a dialog, and its Y sends the restore again with every yes so far', async () => {
    const q = (kind: string, text: string) => ({ success: false, error: 'stopped', confirm: { kind, text } });
    const s = await screen([q('set-aside', 'Its volume is set aside.'), q('other-store', 'It comes from another install.'), { success: false, error: 'the end' }]);
    press(s.db, '', { return: true });
    await s.until(`Restore "${FILE}"?`);
    press(s.db, 'y');
    await s.until('Its volume is set aside.');
    expect(s.keys()).toContain('Y Set aside and restore');
    press(s.db, 'y');
    await s.until('It comes from another install.');
    press(s.db, 'y');
    await s.until('the end');
    expect(s.sent).toEqual([{ file: FILE }, { file: FILE, setAside: true }, { file: FILE, setAside: true, otherStore: true }]);
  });

  it('NM151: the question about the machine that replaced this database is answered with its own text, and another text is asked again', async () => {
    const q = (text: string) => ({ success: false, error: 'stopped', confirm: { kind: 'replaced', text } });
    const s = await screen([q('It did not answer.'), q('It is a live copy now.'), { success: false, error: 'stopped', confirm: { kind: 'other-store', text: 'It comes from another install.' } }, q('It is a live copy now.')]);
    press(s.db, '', { return: true });
    await s.until(`Restore "${FILE}"?`);
    press(s.db, 'y');
    await s.until('It did not answer.');
    expect(s.keys()).toBe('Y Restore it  any other key Cancel');
    press(s.db, 'y');
    await s.until('It is a live copy now.');
    press(s.db, 'y');
    await s.until('It comes from another install.');
    press(s.db, 'y');
    // The same question after its yes is shown as the refusal, never asked in a loop.
    await vi.waitFor(() => expect(s.reports).toEqual([{ ok: false, text: 'stopped' }]), { timeout: TEST_WAIT_MS, interval: 5 });
    expect(s.db.confirm).toBeNull();
    expect(s.sent).toEqual([{ file: FILE }, { file: FILE, replaced: 'It did not answer.' }, { file: FILE, replaced: 'It is a live copy now.' }, { file: FILE, replaced: 'It is a live copy now.', otherStore: true }]);
  });

  it('NM151: a success says that the other machine is no longer recorded', async () => {
    const s = await screen([{ success: true, steps: { generation: 10, replacedEnded: 'new.example' } }]);
    press(s.db, '', { return: true });
    await s.until(`Restore "${FILE}"?`);
    press(s.db, 'y');
    await s.until('The database\'s main generation is 10 now, above the dump\'s and the one it had before the restore. new.example is no longer recorded as the main that replaced this database');
  });

  it('a cancel after the volume was set aside says so', async () => {
    const s = await screen([{ success: false, error: 'stopped', confirm: { kind: 'other-store', text: 'It comes from another install.', cancelled: 'Cancelled: the volume old-1 was set aside.' } }]);
    press(s.db, '', { return: true });
    await s.until(`Restore "${FILE}"?`);
    press(s.db, 'y');
    await s.until('It comes from another install.');
    press(s.db, 'n');
    await s.until('Cancelled: the volume old-1 was set aside.');
  });

  it('any other key sends nothing more', async () => {
    const s = await screen([{ success: false, error: 'stopped', confirm: { kind: 'other-store', text: 'It comes from another install.' } }]);
    press(s.db, '', { return: true });
    await s.until(`Restore "${FILE}"?`);
    press(s.db, 'y');
    await s.until('It comes from another install.');
    press(s.db, 'n');
    await s.until('Cancelled: nothing was restored.');
    expect(s.sent).toHaveLength(1);
  });

  const askRestore = async (s: Awaited<ReturnType<typeof screen>>) => {
    press(s.db, '', { return: true });
    await s.until(`Restore "${FILE}"?`);
    press(s.db, 'y');
  };
  const OTHER = { success: false, error: 'stopped', confirm: { kind: 'other-store', text: 'It comes from another install.' } };

  it('NM132: says which dump it restores while it waits', async () => {
    const s = await screen([{ success: false, error: 'the end' }]);
    await askRestore(s);
    expect(s.db.view(100, PAGE).notice).toBe(`Restoring ${FILE}; this takes minutes. Esc leaves this screen; the outcome then shows on the bot screen.`);
    await s.until('the end');
  });

  it('NM132: a success that also carries a question (a manager of another build) is reported, never asked', async () => {
    const s = await screen([{ ...OTHER, success: true, error: undefined, steps: {} }]);
    await askRestore(s);
    await idle(s);
    expect(s.db.confirm).toBeNull();
    expect(s.reports).toEqual([{ ok: true, text: 'Restore complete: no safety dump (the database was missing), no claim number raised (none was used before), the bot stays in maintenance, stopped 0, restarted 0' }]);
    expect(s.sent).toHaveLength(1);
  });

  it('NM132: a question of a kind this screen does not know is shown as the refusal, and nothing is asked', async () => {
    const s = await screen([{ success: false, error: 'stopped', confirm: { kind: 'something-new', text: 'Go on?' } }]);
    await askRestore(s);
    await idle(s);
    expect(s.db.confirm).toBeNull();
    expect(s.reports).toEqual([{ ok: false, text: 'stopped' }]);
  });

  it('NM132: the question about a dump of another install names its own key', async () => {
    const s = await screen([OTHER]);
    await askRestore(s);
    await s.until('It comes from another install.');
    expect(s.keys()).toBe('Y Restore it  any other key Cancel');
  });

  it('NM132: a screen closed before the question says that the restore needs an answer', async () => {
    const s = await screen([OTHER]);
    await askRestore(s);
    s.db.close();
    await idle(s);
    expect(s.reports).toEqual([{ ok: false, text: `stopped. The restore needs an answer: open the Database screen and restore ${FILE} again.` }]);
    expect(s.sent).toHaveLength(1);
  });
});

describe('NM89: B makes a backup now', () => {
  it.each([['main', mainBot()], ['copy', copyBot()]])('%s: the key, the call and the file', async (_n, bot) => {
    const s = await screen([{ success: true, file: 'hourly-x.dump' }], bot);
    expect(s.keys()).toContain('B Back up now');
    press(s.db, 'b');
    await s.until('Backup made: hourly-x.dump.');
    expect(s.asked).toEqual([`${B}/fleet-backups/now`]);
  });

  it('a refusal is shown as the manager says it', async () => {
    const s = await screen([{ success: false, error: 'The disk is full' }]);
    press(s.db, 'b');
    await s.until('The disk is full');
  });

  afterEach(() => { vi.restoreAllMocks(); });
  it('dbm bots backup calls the route and exits 1 when it failed', async () => {
    const calls: string[] = [];
    const run = async (body: unknown) => {
      vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      vi.spyOn(process, 'exit').mockImplementation(((c: number) => { throw new Error(`exit ${c}`); }) as any);
      const client = { request: async (m: string, p: string) => { calls.push(`${m} ${p}`); return { status: 200, ok: true, body }; } } as unknown as Client;
      return dispatch(client, ['bots', 'backup', 'b1'], {}).then(() => 'none', (e: Error) => e.message);
    };
    expect(await run({ success: true, file: 'hourly-x.dump' })).toBe('exit 0');
    expect(await run({ success: false, error: 'no' })).toBe('exit 1');
    expect(calls).toEqual([`POST ${B}/fleet-backups/now`, `POST ${B}/fleet-backups/now`]);
  });

  it('NM132: B does nothing for a bot with no main database and no copy', async () => {
    const s = await screen([], hooksBot() as any);
    press(s.db, 'b');
    expect((s.db as any).busy).toBeNull();
    expect(s.asked).toEqual([]);
  });

  it('NM132: says that it makes a backup while it waits, and Esc leaves', async () => {
    const s = await screen([{ success: true, file: 'hourly-x.dump' }]);
    press(s.db, 'b');
    const v = s.db.view(100, PAGE);
    expect(v.notice).toBe('Making a backup; this can take minutes. Esc leaves this screen; the outcome then shows on the bot screen.');
    expect(v.keys).toBe('Waiting for the manager  Esc Back');
    expect(s.db.key('', { escape: true })).toEqual({ leave: true });
    await s.until('Backup made: hourly-x.dump.');
  });

  const dbm = async (args: string[], body: unknown) => {
    const calls: string[] = [];
    let out = '';
    let err = '';
    const client = { request: async (m: string, p: string) => { calls.push(`${m} ${p}`); return { status: 200, ok: true, body }; } } as unknown as Client;
    const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    const spies = [
      vi.spyOn(process.stdout, 'write').mockImplementation(((t: string) => { out += t; return true; }) as never),
      vi.spyOn(process.stderr, 'write').mockImplementation(((t: string) => { err += t; return true; }) as never),
      vi.spyOn(process, 'exit').mockImplementation(((c: number) => { throw new Error(`exit ${c}`); }) as never),
    ];
    try {
      const end = await dispatch(client, args, {}).then(() => 'none', (e: Error) => e.message);
      return { end, out, err, calls };
    } finally {
      for (const s of spies) s.mockRestore();
      if (tty) Object.defineProperty(process.stdout, 'isTTY', tty); else delete (process.stdout as any).isTTY;
    }
  };

  it('NM132: dbm bots backup without a bot names the missing argument and sends nothing', async () => {
    expect(await dbm(['bots', 'backup'], {})).toEqual({ end: 'exit 2', out: '', err: 'dbm: missing argument: id\n', calls: [] });
  });

  it('NM132: dbm bots backup prints the file of the backup it made', async () => {
    expect(await dbm(['bots', 'backup', 'b1'], { success: true, file: 'hourly-x.dump' }))
      .toEqual({ end: 'exit 0', out: 'backup made: hourly-x.dump\n', err: '', calls: [`POST ${B}/fleet-backups/now`] });
  });

  it('NM132: dbm bots backup prints a refusal as it came and never that a backup was made', async () => {
    const body = { success: false, error: 'The disk is full' };
    expect(await dbm(['bots', 'backup', 'b1'], body))
      .toEqual({ end: 'exit 1', out: `${JSON.stringify(body, null, 2)}\n`, err: 'dbm: request failed: The disk is full\n', calls: [`POST ${B}/fleet-backups/now`] });
  });
});

describe('NM100: U on the Database screen', () => {
  const IMAGE = `${B}/database/image`;
  const KEY = 'U Update database image';
  const posts = (calls: Array<{ method: string; path: string; body: unknown }>) => calls.filter(c => c.method === 'POST' && c.path === IMAGE).map(c => c.body);

  it('does nothing and is not offered for a bot with no main database and no copy', async () => {
    const s = await screen([], hooksBot() as any);
    expect(s.keys()).not.toContain(KEY);
    press(s.db, 'u');
    expect((s.db as any).busy).toBeNull();
    expect(posts(s.calls)).toEqual([]);
  });

  it('NM110: the key bar of a bot with no main database and no copy names the keys that work there and nothing else', async () => {
    const s = await screen([], hooksBot() as any);
    expect(s.keys()).toBe('Up/Down Backup  T State  Esc Back  Q Quit');
  });

  it.each([['main', mainBot()], ['standby', copyBot()]])('is offered and asks for the newest image of the %s database', async (which, bot) => {
    const s = await screen([], bot);
    expect(s.keys()).toContain(KEY);
    press(s.db, 'u');
    await vi.waitFor(() => expect(posts(s.calls)).toEqual([{ which }]), { timeout: TEST_WAIT_MS, interval: 5 });
  });

  const PREVIEW = {
    success: true, container: 'smdb-db-b1', from: { image: `postgres@sha256:${'d'.repeat(64)}`, version: '16.4' },
    to: { image: `postgres@sha256:${'e'.repeat(64)}`, version: '16.6' }, same: false, bots: ['mybot'], copiesFirst: false,
  };
  const reported = (s: { reports: unknown[] }, ok: boolean, text: string) =>
    vi.waitFor(() => expect(s.reports).toEqual([{ ok, text }]), { timeout: TEST_WAIT_MS, interval: 5 });

  it('NM113: says that it reads the newest image while it waits, and Esc does not leave', async () => {
    const s = await screen([]);
    s.on('POST', IMAGE, ok(PREVIEW));
    press(s.db, 'u');
    const v = s.db.view(100, PAGE);
    expect(v.notice).toBe('Reading the newest database image on this machine.');
    expect(v.keys).toBe('Waiting for the manager');
    await s.until('Update the database image?');
  });

  it('NM113: a read refused with no reason says that the image could not be read', async () => {
    const s = await screen([]);
    s.on('POST', IMAGE, ok({ success: false }));
    press(s.db, 'u');
    await reported(s, false, 'The database image could not be read');
  });

  it.each([['names the container', 'smdb-db-b1'], ['invents no name for a container the answer leaves out', undefined]])(
    'NM113: a database on the newest image is told so with no question, and the text %s', async (_n, container) => {
      const s = await screen([]);
      s.on('POST', IMAGE, ok({ ...PREVIEW, container, same: true }));
      press(s.db, 'u');
      await reported(s, true, `The database container ${container ?? ''} already runs the newest postgres:16-alpine on this machine; nothing was restarted.`);
      expect(posts(s.calls)).toEqual([{ which: 'main' }]);
    });

  it('NM113: the question names the key that starts the update', async () => {
    const s = await screen([]);
    s.on('POST', IMAGE, ok(PREVIEW));
    press(s.db, 'u');
    await s.until('Update the database image?');
    expect(s.keys()).toBe('Y Update  any other key Cancel');
  });

  it('NM113: says that it updates the image while it waits, and Esc does not leave', async () => {
    const s = await screen([]);
    s.on('POST', IMAGE, (body) => ok((body as { confirm?: boolean }).confirm ? { success: true, message: 'done' } : PREVIEW));
    press(s.db, 'u');
    await s.until('Update the database image?');
    press(s.db, 'y');
    const v = s.db.view(100, PAGE);
    expect(v.notice).toBe('Updating the database image.');
    expect(v.keys).toBe('Waiting for the manager');
    await reported(s, true, 'done.');
  });

  it('NM113: a screen closed before the question says that nothing was restarted', async () => {
    const s = await screen([]);
    s.on('POST', IMAGE, ok(PREVIEW));
    press(s.db, 'u');
    s.db.close();
    await reported(s, true, 'The screen closed before the question; nothing was restarted.');
    expect(posts(s.calls)).toEqual([{ which: 'main' }]);
  });
});

it('NM89: a database that is down shows with backups off too, and a volume a restore set aside names its reason', () => {
  const lines = backupStatusLines(family({ enabled: false, down: { since: T0, error: 'port in use' } }) as any, String).map(l => l.text);
  expect(lines[0]).toContain('could not start it: port in use.');
  expect(lines.join(' ')).toContain('Backups are off for this bot');
  expect(keptSetLine({ id: '2026-11-14T10-00-00-000Z', by: 'restore', folder: null, db: { volume: 'v1' } } as any))
    .toBe('2026-11-14 10:00 UTC, a database that could not start when a restore set it aside: database volume v1');
});

it('NM89: Put back of a volume that could not start says so before it runs, from its row and from a reverse', async () => {
  const says = 'could not start when a restore set it aside';
  const set = (id: string, by: string) => ({ id, by, folder: null, db: { volume: id } });
  const ask = async (bot: any, label: string) => {
    const s = await screen([], bot);
    const row = actionRows('main', {}, bot).find(r => r.label.startsWith(label))!;
    expect((s.db as any).takeKept(row)).toBe(true);
    return s.text();
  };
  const sets = [set('2026-11-14T10-00-00-000Z', 'restore'), set('2026-11-15T10-00-00-000Z', 'put-back')];
  const bot = { ...mainBot(), keptSets: sets };
  expect(await ask(bot, 'Put back the kept data of 2026-11-14')).toContain(says);
  expect(await ask(bot, 'Put back the kept data of 2026-11-15')).not.toContain(says);
  const open = { ...bot, keptOp: { op: 'put-back', set: 'x', asideSet: sets[0].id, step: 'swapped', parts: ['db'], lastError: 'e' } };
  expect(await ask(open, 'Put back the kept data of 2026-11-14 10:00 UTC (reverses')).toContain(says);
  expect(keptPutBackQuestion('d')).toHaveLength(2);
});

it('NM89: an answer whose text already holds its warning shows it once', () => {
  const off = 'Off is not confirmed (the database did not start).';
  const doing = 'Put back of the kept data of d';
  const held = keptOutcome('Put back', doing, { ok: true, value: { success: true, text: `The kept data is in use again. ${off}`, warning: off } } as any);
  expect(held.text).toBe(`The kept data is in use again. ${off}`);
  const apart = keptOutcome('Put back', doing, { ok: true, value: { success: true, text: 'The kept data is in use again.', warning: off } } as any);
  expect(apart.text).toBe(`The kept data is in use again. ${off}`);
});

it('NM132: a kept set without a volume and a folder says that only its join record is left', () => {
  expect(keptSetLine({ id: '2026-11-14T10-00-00-000Z', by: 'new-start', folder: null }))
    .toBe('2026-11-14 10:00 UTC, set aside by Start on a new database: no volume or folder, only its join record');
});

it('NM132: the question of Put back warns of a database that could not start only when it is told so', () => {
  const plain = 'What is in use now is kept the same way, and the kept database and folder are used again. The bot stays Off.';
  expect(keptPutBackQuestion('d')).toEqual(['Put back the kept data of d?', plain]);
  expect(keptPutBackQuestion('d', false)).toEqual(['Put back the kept data of d?', plain]);
  expect(keptPutBackQuestion('d', true)).toEqual(['Put back the kept data of d?',
    `${plain} This database could not start when a restore set it aside. If it still does not start, the bot cannot run on it; Put back of the set that then holds what is in use now returns to that.`]);
});

it('NM132: a finished Put back is a success', () => {
  expect(keptOutcome('Put back', 'Put back of the kept data of d', { ok: true, value: { success: true, text: 'The kept data is in use again.' } }))
    .toEqual({ ok: true, text: 'The kept data is in use again.' });
});

const KEPT_ID = '2026-11-14T10-00-00-000Z';
const PUT_BACK: Array<[string, string, object, boolean]> = [
  ['a kept set', 'kept-putback', { keptSets: [{ id: KEPT_ID, by: 'new-start', folder: null, db: { volume: 'v1' } }] }, false],
  ['the reverse of an open Start on a new database', 'kept-reverse', { keptSets: [], keptOp: { op: 'new-start', set: KEPT_ID, step: 'swapped', parts: ['folder'] } }, true],
];
const askPutBack = async (kind: string, over: object) => {
  const bot = { ...mainBot(), ...over } as any;
  const s = await screen([], bot);
  expect((s.db as any).takeKept(actionRows('main', {}, bot).find(r => r.kind === kind))).toBe(true);
  return s;
};

it.each(PUT_BACK)('NM132: the Put back question of %s names its key', async (_n, kind, over) => {
  expect((await askPutBack(kind, over)).keys()).toBe('Y Put back  any other key Cancel');
});

it.each(PUT_BACK)('NM132: a Put back of %s refused with no reason says that Put back was refused', async (_n, kind, over, reverse) => {
  const s = await askPutBack(kind, over);
  const path = `${B}/fleet-db/kept/${KEPT_ID}/put-back`;
  s.on('POST', path, ok({ success: false }));
  press(s.db, 'y');
  await idle(s);
  expect(s.reports).toEqual([{ ok: false, text: 'Put back was refused' }]);
  expect(s.calls.filter(c => c.method === 'POST').map(c => [c.path, c.body])).toEqual([[path, { reverse }]]);
});
