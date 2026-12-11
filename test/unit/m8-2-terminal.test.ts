import { describe, expect, it, vi } from 'vitest';
import { TEST_WAIT_MS } from './wait';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';

// M8 lane 2 row 12: terminal:start without a tty field opens the shell under the daemon's pseudo-terminal; no
// docker exec child runs.

const h = vi.hoisted(() => ({ spawns: [] as string[][], opened: [] as any[] }));

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const spawn = (_cmd: string, args: string[]) => {
    h.spawns.push(args);
    const child: any = new EventEmitter();
    child.kill = () => true;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    if (args[0] === 'ps') {
      setImmediate(() => {
        child.stdout.write('app-bot-1\trunning\n');
        child.stdout.end();
        child.emit('close', 0);
      });
    }
    return child;
  };
  return { ...real, spawn, default: { ...real, spawn } };
});
vi.mock('../../src/docker/containerManager', async (orig) => ({
  ...(await orig<any>()),
  getBot: (id: string) => (id === 'b1' ? { id: 'b1', sanitizedName: 'app' } : undefined),
}));
vi.mock('../../src/webui/execTty', async (orig) => ({
  ...(await orig<any>()),
  dockerSocketPath: () => '/var/run/docker.sock',
  openExecTty: async (o: any) => {
    h.opened.push(o);
    return { write: () => {}, resize: () => {}, pause: () => {}, resume: () => {}, close: () => {} };
  },
}));

import { closeTerminal, handleTerminalMessage } from '../../src/webui/terminal';

describe('M8 lane 2: the console route', () => {
  it('12. terminal:start without tty opens the pseudo-terminal path and spawns no docker exec', async () => {
    const sent: any[] = [];
    const ws: any = { readyState: 1, bufferedAmount: 0, send: (s: string) => sent.push(JSON.parse(s)) };
    handleTerminalMessage(ws, JSON.stringify({ type: 'terminal:start', botId: 'b1', container: 'app-bot-1', cols: 100, rows: 30 }));
    await vi.waitFor(() => { if (sent.length === 0) throw new Error('no answer'); }, { timeout: TEST_WAIT_MS, interval: 10 });
    closeTerminal(ws);
    expect(sent).toEqual([{ type: 'terminal:ready', container: 'app-bot-1' }]);
    expect(h.opened).toHaveLength(1);
    expect(h.opened[0]).toMatchObject({ socketPath: '/var/run/docker.sock', container: 'app-bot-1', cols: 100, rows: 30 });
    expect(h.spawns.filter((a) => a[0] === 'exec')).toEqual([]);
  });
});
