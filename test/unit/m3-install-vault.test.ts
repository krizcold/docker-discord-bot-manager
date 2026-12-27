import { describe, expect, it, vi } from 'vitest';
import { pollUntil } from './wait';
import { createElement } from 'react';
import * as ink from 'ink';
import { render } from 'ink-testing-library';
import { createApp } from '../../src/cli/tui/app';
import { Session } from '../../src/cli/tui/session';
import {
  botList, configSaved, created, envSaved, envVar, fake, Fake, freshSource, gitSource, imageSource, NAME_PATH, nameOk, repoEnvs, sourceList,
} from './m2-fake';
import { VAULT_TOKEN, vaultValues } from './m3-fake';

const App = createApp(ink);
vi.setConfig({ testTimeout: 20_000 });
const ESC = '\u001B';
const ENTER = '\r';
const TAB = '\t';
const UP = '\u001B[A';
const DOWN = '\u001B[B';
const BACKSPACE = '\u007F';
const CTRL = (c: string) => String.fromCharCode(c.charCodeAt(0) - 96);

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const flat = (frame: string) => frame.split('\n').map((l) => l.replace(/^\| /, '').replace(/\s*\|$/, '').trim()).join(' ').replace(/\s+/g, ' ');
const keyBar = (frame: string) => frame.split('\n').at(-2) ?? '';

function base(): Fake {
  return fake()
    .on('GET', '/api/bots', botList([]))
    .on('GET', '/api/sources', sourceList([gitSource(), freshSource(), imageSource()]))
    .on('GET', '/api/sources/s1/envs', repoEnvs())
    .on('GET', NAME_PATH('coolbot'), nameOk('coolbot'))
    .on('GET', '/api/vault/all-values', vaultValues())
    .on('POST', '/api/bots', created())
    .on('PUT', '/api/bots/b9/env', envSaved())
    .on('PUT', '/api/bots/b9/config', configSaved());
}

async function openForm(f: Fake) {
  const session = new Session(f.client, () => 0);
  await session.refresh();
  const view = render(createElement(App, { machine: 'box1', session, onHandOff: vi.fn(), now: () => 0, wizardOptions: { now: () => 0 } }));
  await tick();
  const frame = () => view.lastFrame() ?? '';
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      view.stdin.write(k);
      await tick();
    }
  };
  const until = async (text: string) => {
    await pollUntil(() => flat(frame()).includes(text), 20);
    expect(flat(frame())).toContain(text);
  };
  await press('i');
  await until('coolbot');
  await press(ENTER);
  await until('Install from Source: coolbot');
  await until('Compose name: coolbot');
  return { ...view, frame, press, until };
}

const envPut = (f: Fake) => f.calls.find((c) => c.method === 'PUT' && c.path === '/api/bots/b9/env')?.body as { vars: Record<string, string> } | undefined;

describe('m3 vault picker in the install form', () => {
  it('Ctrl+P on the token value lists the matching entry, and the pick is installed, never shown', async () => {
    const f = base();
    const v = await openForm(f);
    await v.press(TAB);
    expect(keyBar(v.frame())).toContain('Ctrl+P Vault');
    await v.press(CTRL('p'));
    await v.until('Pick from the vault for DISCORD_TOKEN');
    expect(flat(v.frame())).toContain('DISCORD_TOKEN Standalone');
    expect(flat(v.frame())).not.toContain('OTHER_KEY');
    await v.press(ENTER);
    await v.until('*'.repeat(VAULT_TOKEN.length));
    await v.press(...Array(8).fill(TAB), ENTER);
    await v.until('Bot instance coolbot (b9) created');
    expect(envPut(f)?.vars.DISCORD_TOKEN).toBe(VAULT_TOKEN);
    expect(v.frames.join('\n')).not.toContain(VAULT_TOKEN);
    v.unmount();
  });

  it('a row with no matching key lists every entry with a value; Esc keeps the row as it was', async () => {
    const f = base();
    const v = await openForm(f);
    await v.press(TAB, TAB, CTRL('p'));
    await v.until('Pick from the vault for CLIENT_ID');
    expect(flat(v.frame())).toContain('OTHER_KEY Standalone');
    expect(flat(v.frame())).not.toContain('EMPTY_KEY');
    await v.press(DOWN, ESC);
    await v.until('Install from Source: coolbot');
    await v.press(...Array(8).fill(DOWN), ENTER);
    await v.until('Bot instance coolbot (b9) created');
    expect(envPut(f)).toBeUndefined();
    expect(v.frames.join('\n')).not.toContain('Other.Secret');
    v.unmount();
  });

  it('NM193 Ctrl+R renames the generic token row, which stays masked and keeps the vault key', async () => {
    const f = base().on('GET', '/api/sources/s1/envs', repoEnvs({ vars: [], configFiles: [] }));
    const v = await openForm(f);
    await v.press(TAB);
    expect(keyBar(v.frame())).toContain('Tab Next  Ctrl+P Vault  Ctrl+R Name  Ctrl+N Add');
    await v.press(CTRL('r'));
    expect(keyBar(v.frame())).not.toContain('Ctrl+R');
    await v.press(...Array('DISCORD_TOKEN'.length).fill(BACKSPACE), 'TOKEN', TAB, 'Pasted.Secret');
    expect(v.frame()).toMatch(/\[TOKEN\s*\] \[\*{13} /);
    await v.press(UP);
    expect(keyBar(v.frame())).toContain('Ctrl+R Default name');
    await v.press(TAB, CTRL('p'));
    await v.until('Pick from the vault for DISCORD_TOKEN');
    expect(flat(v.frame())).not.toContain('OTHER_KEY');
    await v.press(ENTER);
    await v.until('*'.repeat(VAULT_TOKEN.length));
    await v.press(TAB, TAB, ENTER);
    await v.until('Bot instance coolbot (b9) created');
    expect(envPut(f)?.vars).toEqual({ TOKEN: VAULT_TOKEN });
    expect(v.frames.join('\n')).not.toMatch(/Pasted|Vault\.Token/);
    v.unmount();
  });

  it('NM193 Ctrl+D in the name of the generic token row removes it and goes to the next stop', async () => {
    const v = await openForm(base().on('GET', '/api/sources/s1/envs', repoEnvs({ vars: [], configFiles: [] })));
    await v.press(TAB, CTRL('r'), CTRL('d'));
    expect(v.frame()).not.toContain('DISCORD_TOKEN');
    expect(keyBar(v.frame())).toContain('Enter Add config file');
    v.unmount();
  });

  it('NM193 Ctrl+R is not offered on a detected or an added variable and does nothing there', async () => {
    const v = await openForm(base());
    await v.press(TAB);
    expect(keyBar(v.frame())).not.toContain('Ctrl+R');
    await v.press(CTRL('r'), 'typed');
    expect(v.frame()).toMatch(/\[DISCORD_TOKEN\s*\] \[\*{5} /);
    await v.press(CTRL('n'), 'EXTRA', TAB);
    expect(keyBar(v.frame())).not.toContain('Ctrl+R');
    await v.press(CTRL('r'), 'v1');
    expect(v.frame()).toMatch(/\[EXTRA\s*\] \[v1 /);
    v.unmount();
  });

  it('offers no picker on a select, or on the name and the value of an added row', async () => {
    const f = base().on('GET', '/api/sources/s1/envs', repoEnvs({ vars: [envVar({ key: 'MODE', options: [{ value: 'a' }, { value: 'b' }] })] }));
    const v = await openForm(f);
    await v.press(TAB);
    expect(keyBar(v.frame())).toContain('Left/Right Choose');
    expect(keyBar(v.frame())).not.toContain('Ctrl+P');
    await v.press(CTRL('n'));
    expect(keyBar(v.frame())).not.toContain('Ctrl+P');
    await v.press(TAB);
    expect(keyBar(v.frame())).not.toContain('Ctrl+P');
    await v.press(CTRL('p'));
    expect(f.paths()).not.toContain('GET /api/vault/all-values');
    v.unmount();
  });
});
