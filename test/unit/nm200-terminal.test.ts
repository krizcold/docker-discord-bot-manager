import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ throws: true, calls: [] as unknown[][] }));

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const { EventEmitter } = await import('events');
  const spawn = (...args: unknown[]) => {
    h.calls.push(args);
    if (h.throws) throw Object.assign(new Error('spawn ENOMEM'), { code: 'ENOMEM' });
    const child = new EventEmitter();
    process.nextTick(() => child.emit('exit', 0, null));
    return child;
  };
  return { ...real, spawn, default: { ...real, spawn } };
});

import fs from 'fs';
import os from 'os';
import path from 'path';
import type { FrameState, InkApi } from '../../src/cli/tui/app';
import { editBody } from '../../src/cli/tui/editbody';
import { runTui } from '../../src/cli/tui/run';
import { runShell, SHELL_WRAP } from '../../src/cli/tui/shell';
import { botList, fake } from './m2-fake';

/** runTui with a frame that asks for the hand-off once and then ends; the answer is the notice its second draw got. */
async function handOffNotice(): Promise<string | undefined> {
  const drawn: FrameState[] = [];
  const fakeInk = {
    render: (node: { props: { initial: FrameState; onHandOff: (s: FrameState) => void } }) => {
      drawn.push(node.props.initial);
      if (drawn.length === 1) node.props.onHandOff({ screen: 'list', index: 0 });
      return { waitUntilExit: () => Promise.resolve(), cleanup: () => {}, unmount: () => {}, rerender: () => {}, clear: () => {} };
    },
  } as unknown as InkApi;
  await runTui(fake().on('GET', '/api/bots', botList([])).client, { ink: fakeInk });
  expect(drawn).toHaveLength(2);
  return drawn[1].notice;
}

describe('NM200: a program the terminal cannot start because the start throws', () => {
  beforeEach(() => {
    h.throws = true;
    h.calls.length = 0;
    vi.stubEnv('DBM_TUI_CHECK_HANDOFF', 'sh');
    vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as typeof process.stdout.write);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('the editor: the line for an editor that did not start, and the folder with the body is gone', async () => {
    const r = await editBody('/app/config.json', 'body\n', { program: '/usr/bin/nano', args: ['-R'] });
    expect(r).toEqual({ ok: false, text: 'Could not start nano (spawn ENOMEM); the body was not changed.' });
    expect(h.calls).toHaveLength(1);
    expect(fs.existsSync(path.dirname((h.calls[0][1] as string[])[1]))).toBe(false);
  });

  it('the hand-off command: its line is the notice of the next frame, and the frame goes on', async () => {
    expect(await handOffNotice()).toBe('Could not start sh: spawn ENOMEM');
  });

  it('the shell: its line is the notice, with no wait for Enter', async () => {
    const out: string[] = [];
    expect(await runShell('mybot-bot-1', { env: {}, write: (t) => out.push(t) })).toBe('Could not start docker: spawn ENOMEM');
    expect(out).toEqual([]);
  });

  it('a start that works gets the same program, arguments and stdio as before', async () => {
    h.throws = false;
    expect(await editBody('/app/config.json', 'body\n', { program: 'nano', args: ['-R'] })).toEqual({ ok: true, changed: false, body: 'body\n' });
    expect(await handOffNotice()).toBeUndefined();
    expect(await runShell('mybot-bot-1', { env: {} })).toBeUndefined();
    expect(h.calls).toEqual([
      ['nano', ['-R', expect.stringMatching(/config\.json$/)], { stdio: 'inherit' }],
      ['sh', [], { stdio: 'inherit' }],
      ['docker', ['exec', '-it', 'mybot-bot-1', '/bin/sh', '-c', SHELL_WRAP], { stdio: 'inherit' }],
    ]);
    expect((h.calls[0][1] as string[])[1].startsWith(os.tmpdir())).toBe(true);
  });
});
