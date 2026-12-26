import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import * as ink from 'ink';
import { render } from 'ink-testing-library';
import { dispatch } from '../../src/cli/commands';
import { Bot, endResult, installBot, InstallPlan, lifecycleAction, newInstall } from '../../src/cli/tui/api';
import { createApp } from '../../src/cli/tui/app';
import { Session } from '../../src/cli/tui/session';
import { bot, fakeClient, listBody, nextOpId, script } from './m1-fake';
import { botList, configHeld, configSaved, created, envSaved, fake, Fake, gitSource, NAME_PATH, nameOk, noAnswer, ok, refused, repoEnvs, sourceList } from './m2-fake';
import { pollUntil } from './wait';

vi.setConfig({ testTimeout: 20_000 });
const App = createApp(ink);
const UP = '\u001B[A';
const LEFT = '\u001B[D';
const ESC = '\u001B';
const ENTER = '\r';
const TAB = '\t';
const CTRL_R = '\x12';
const CONFIG = '/api/bots/b9/config';
const ENV = '/api/bots/b9/env';
const EIO = 'Error: EIO';
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const flat = (frame: string) => frame.split('\n').map((l) => l.slice(2, -2).trim()).join(' ').replace(/\s+/g, ' ');

const failing = (type: string, error?: unknown) => fakeClient(script({
  reply: () => ok({ success: true, opId: nextOpId() }),
  events: (_path, opId) => [{ type, data: { id: 'b1', opId, error } }],
}));

describe('NM180 dbm bots build and update with --wait', () => {
  class Exit extends Error {
    constructor(public code: number) { super(`exit ${code}`); }
  }
  afterEach(() => { vi.restoreAllMocks(); });

  for (const [verb, type] of [['build', 'bot:build-failed'], ['update', 'bot:pull-failed']] as const) {
    it(`${verb} that fails ends the wait with exit code 1 and names the failure`, async () => {
      let out = '';
      vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Exit(code ?? 0); }) as never);
      vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out += s; return true; }) as never);
      vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
      const code = await dispatch(failing(type, 'boom'), ['bots', verb, 'b1'], { json: true, wait: true, timeout: '1' }).then(() => null, (e) => (e as Exit).code);
      expect(code).toBe(1);
      expect(JSON.parse(out)).toMatchObject({ success: false, event: { type, data: { error: 'boom' } } });
    });
  }
});

describe('NM180 the result of an action', () => {
  it('says that the manager gave no reason when a failure names none', async () => {
    for (const error of [undefined, '', { code: 1 }]) {
      const r = await lifecycleAction(failing('bot:start-failed', error), bot() as unknown as Bot, 'start');
      expect(r).toEqual({ ok: false, text: 'Could not start mybot: the manager gave no reason' });
    }
  });

  it("is not taken from a frame that does not end the operation, also when the frame names the operation's id", () => {
    expect(endResult('start', 'mybot', 'op-1', { event: 'message', data: { type: 'status', op: 'start', opId: 'op-1' } })).toBeNull();
  });
});

describe('NM180 an install tried again', () => {
  const FILE = { path: '/app/config.json', body: '{}', enabled: true };
  const plan = (over: Partial<InstallPlan> = {}): InstallPlan => ({ sourceId: 's1', name: 'coolbot', vars: {}, configFiles: [], ...over });
  const routes = () => fake().on('POST', '/api/bots', created()).on('PUT', ENV, envSaved()).on('PUT', CONFIG, configSaved()).on('GET', CONFIG, configHeld());
  const NOT_READ = "can't read the files it holds:";

  /** A first try whose config save got no answer, then `second` with `held` as the answer to the read. */
  async function again(second: InstallPlan, held: ReturnType<typeof ok>) {
    const f = routes().on('PUT', CONFIG, noAnswer());
    const progress = newInstall();
    expect((await installBot(f.client, plan({ configFiles: [FILE] }), progress, () => {})).ok).toBeNull();
    f.calls.length = 0;
    f.on('PUT', CONFIG, configSaved()).on('GET', CONFIG, held);
    const result = await installBot(f.client, second, progress, () => {});
    return { result, puts: f.calls.filter((c) => c.method === 'PUT').map((c) => c.body) };
  }

  it('reads no config files when neither try has one, so a failed read cannot stop it', async () => {
    const f = routes().on('PUT', ENV, refused(500, { success: false, error: EIO })).on('GET', CONFIG, refused(500, { success: false, error: EIO }));
    const progress = newInstall();
    expect((await installBot(f.client, plan({ vars: { PREFIX: '!' } }), progress, () => {})).ok).toBe(false);
    f.on('PUT', ENV, envSaved());
    expect((await installBot(f.client, plan({ vars: { PREFIX: '!' } }), progress, () => {})).ok).toBe(true);
    expect(f.paths()).not.toContain(`GET ${CONFIG}`);
  });

  it('says why the config files of the bot could not be read: no list in the answer, or a failure beside a list', async () => {
    const none = await again(plan({ configFiles: [FILE] }), ok({ success: true }));
    expect(none.result.text).toBe(`The bot coolbot (b9) was created; its config files were not saved: ${NOT_READ} the answer held no file list.`);
    const failed = await again(plan({ configFiles: [FILE] }), configHeld([], { success: false, error: EIO }));
    expect(failed.result.text).toBe(`The bot coolbot (b9) was created; its config files were not saved: ${NOT_READ} ${EIO}.`);
    expect([...none.puts, ...failed.puts]).toEqual([]);
  });

  it('says that the files were not removed when the form has none left and the read fails', async () => {
    const { result } = await again(plan(), refused(500, { success: false, error: EIO }));
    expect(result.text).toBe(`The bot coolbot (b9) was created; its config files were not removed: ${NOT_READ} ${EIO}.`);
  });

  it("sends another one's file back as it is: on when it is on, and empty when the answer has no text for it", async () => {
    const { puts } = await again(plan({ configFiles: [FILE] }), configHeld([{ path: '/app/other.json', body: undefined }]));
    expect(puts).toEqual([{ files: [FILE, { path: '/app/other.json', body: '', enabled: true }] }]);
  });

  it('sends no list when the file taken out of the form never reached the bot', async () => {
    const { result, puts } = await again(plan(), configHeld([{ path: '/app/other.json' }]));
    expect(result.ok).toBe(true);
    expect(puts).toEqual([]);
  });
});

describe('NM180 the install form', () => {
  const END = Array(14).fill(TAB) as string[];
  const UPS = Array(14).fill(UP) as string[];

  async function openForm(f: Fake) {
    f.on('GET', '/api/bots', botList([])).on('GET', '/api/sources', sourceList([gitSource()])).on('GET', '/api/sources/s1/envs', repoEnvs())
      .on('GET', NAME_PATH('coolbot'), nameOk('coolbot')).on('GET', NAME_PATH('coolbotx'), nameOk('coolbotx')).on('GET', CONFIG, configHeld());
    const session = new Session(f.client, () => 0);
    await session.refresh();
    const view = render(createElement(App, { machine: 'box1', session, onHandOff: vi.fn(), now: () => 0 }));
    const press = async (...keys: string[]) => {
      for (const k of keys) {
        view.stdin.write(k);
        await tick();
      }
    };
    const until = async (text: string) => {
      await pollUntil(() => flat(view.lastFrame() ?? '').includes(text), 20);
    };
    await tick();
    await press('i');
    await until('coolbot');
    await press(ENTER);
    await until('Compose name: coolbot');
    const drawn = () => session.held.install!.view(100, 200);
    return { press, until, drawn, nameRow: () => drawn().body.find((l) => l.startsWith('Name '))!.trimEnd(), close: () => { view.unmount(); session.stop(); } };
  }

  it('Ctrl+R gives the name field its default back, and changes no name from another field', async () => {
    const v = await openForm(fake());
    expect(v.drawn().keys).toBe('Tab Next  Ctrl+R Default name  Esc Back');
    await v.press('x');
    expect(v.nameRow()).toMatch(/\[coolbotx /);
    await v.press(CTRL_R);
    expect(v.nameRow()).toMatch(/\[coolbot /);
    await v.press('x', TAB, CTRL_R);
    expect(v.nameRow()).toMatch(/\[coolbotx /);
    v.close();
  });

  it('once the bot is created, says so under the name, names no default key, and still moves the cursor in the name', async () => {
    const v = await openForm(fake().on('POST', '/api/bots', created()).on('PUT', CONFIG, refused(500, { success: false, error: EIO })));
    await v.press(...END, ENTER);
    await v.until('its config files were not saved');
    await v.press(...UPS);
    expect(v.drawn().keys).toBe('Tab Next  Esc Back');
    expect(v.drawn().body).toContain(`${' '.repeat(13)}The bot was created as coolbot. Its name can't be changed in this form.`);
    const { line, col } = v.drawn().cursor!;
    await v.press(LEFT);
    expect(v.drawn().cursor).toEqual({ line, col: col - 1 });
    v.close();
  });

  it('names the bot being installed: as typed until the manager answers, then as the manager named it', async () => {
    let answer = (_r: ReturnType<typeof ok>): void => undefined;
    let save = (_r: ReturnType<typeof ok>): void => undefined;
    const v = await openForm(fake()
      .on('POST', '/api/bots', () => new Promise((r) => { answer = r; }))
      .on('PUT', CONFIG, () => new Promise((r) => { save = r; })));
    await v.press(' ', ...END, ENTER);
    await v.until('Waiting for the manager');
    expect(v.drawn().body[0]).toBe('Installing coolbot from coolbot');
    answer(created('b9', 'coolbot 2'));
    await tick();
    expect(v.drawn().body[0]).toBe('Installing coolbot 2 from coolbot');
    save(configSaved());
    await v.until('Bot instance coolbot 2 (b9) created.');
    v.close();
  });

  it('Esc after a create the manager refused leaves no text of it on the Sources screen', async () => {
    const v = await openForm(fake().on('POST', '/api/bots', refused(500, { success: false, error: EIO })));
    await v.press(...END, ENTER);
    await v.until(`Could not create the bot: ${EIO}. Nothing was created.`);
    await v.press(ESC);
    await v.until('Enter Install A Add');
    expect(v.drawn().notice).toBeUndefined();
    expect(v.drawn().body.join(' ')).not.toContain('Could not create');
    v.close();
  });
});

describe('NM180 a result that leaves the log exactly three lines', () => {
  it('stays in place while the log scrolls above it', async () => {
    const session = new Session(fakeClient(script({ reply: () => ok(listBody([bot()])) })), () => 0);
    await session.refresh();
    const rows = Array.from({ length: 13 }, (_, i) => `row ${i + 1}`);
    session.runs.set('b1', {
      kind: 'start', botId: 'b1', name: 'mybot', result: { ok: false, text: rows.join('\n') },
      progress: { lines: Array.from({ length: 6 }, (_, i) => `line ${i + 1}`), end: null },
    });
    const view = render(createElement(App, { machine: 'box1', session, initial: { screen: 'action', index: 0, botId: 'b1' }, onHandOff: vi.fn(), now: () => 0 }));
    Object.defineProperty(view.stdout, 'columns', { value: 80, configurable: true });
    (view.stdout as unknown as { rows: number }).rows = 24;
    view.stdout.emit('resize');
    await tick();
    const body = () => (view.lastFrame() ?? '').split('\n').slice(1, -3).map((l) => l.slice(2, -2).trimEnd());
    expect(body()).toEqual(['Start mybot', '', 'line 4', 'line 5', 'line 6', '', ...rows]);
    view.stdin.write(UP);
    await tick();
    expect(body()).toEqual(['Start mybot', '', 'line 3', 'line 4', 'line 5', '', ...rows]);
    view.unmount();
    session.stop();
  });
});
