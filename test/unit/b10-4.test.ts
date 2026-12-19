import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pollUntil } from './wait';

const h = vi.hoisted(() => ({
  calls: [] as string[][],
  labelFails: false,
  bot: { id: 'b1', sanitizedName: 'app' } as any,
  containers: [{ name: 'app-bot-1', state: 'running', status: 'Up' }] as any[] | null,
  piped: [] as string[],
}));

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const execFile = (_cmd: string, args: any, opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    h.calls.push(args);
    if (h.labelFails && String(args.join(' ')).includes('label=')) done(Object.assign(new Error('docker: not answering'), { stderr: 'x' }), '', '');
    else done(null, { stdout: 'other-app-bot-1\trunning\tUp\n', stderr: '' });
  };
  return { ...real, execFile, default: { ...real, execFile } };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

beforeEach(() => {
  h.calls.length = 0;
  h.labelFails = false;
  h.bot = { id: 'b1', sanitizedName: 'app' };
  h.containers = [{ name: 'app-bot-1', state: 'running', status: 'Up' }];
  h.piped.length = 0;
});

describe('B10-4 listProjectContainers lists by project label only', () => {
  it('answers null and runs no name query when the label query fails', async () => {
    h.labelFails = true;
    const dc = await import('../../src/docker/dockerClient');
    expect(await dc.listProjectContainers('app')).toBeNull();
    expect(h.calls.some((a) => a.some((x) => String(x).startsWith('name=')))).toBe(false);
  });
});

describe('B10-4 the log stream refuses a container the bot does not own', () => {
  const load = async () => {
    vi.resetModules();
    vi.doMock('../../src/docker/containerManager', async (orig) => ({
      ...(await orig<any>()),
      getBot: () => h.bot,
    }));
    vi.doMock('../../src/docker/dockerClient', async (orig) => ({
      ...(await orig<any>()),
      listProjectContainers: async () => h.containers,
    }));
    vi.doMock('../../src/webui/logStream', () => ({ pipeContainerLogs: (_q: any, _r: any, name: string) => { h.piped.push(name); } }));
    const { createBotRoutes } = await import('../../src/webui/routes/bots');
    return createBotRoutes({ clients: new Set() } as any);
  };
  const call = async (router: any, container: string) => {
    const layer = router.stack.find((l: any) => l.route?.path === '/:id/containers/:container/logs/stream');
    const out: any = { status: 200, body: undefined, headers: {} as any, written: '' };
    const res: any = {
      status(c: number) { out.status = c; return res; },
      json(b: any) { out.body = b; return res; },
      setHeader(k: string, v: string) { out.headers[k] = v; },
      write(c: string) { out.written += c; return true; },
    };
    await layer.route.stack[layer.route.stack.length - 1].handle({ params: { id: 'b1', container }, query: {} }, res);
    return out;
  };

  it('streams a container of the bot', async () => {
    const r = await call(await load(), 'app-bot-1');
    expect(h.piped).toEqual(['app-bot-1']);
    expect(r.written).toMatch(/connected/);
  });

  it('refuses another project container with 403 and streams nothing', async () => {
    const r = await call(await load(), 'other-bot-1');
    expect(r.status).toBe(403);
    expect(r.body.success).toBe(false);
    expect(h.piped).toEqual([]);
  });

  it('answers 503 when docker does not answer', async () => {
    h.containers = null;
    const r = await call(await load(), 'app-bot-1');
    expect(r.status).toBe(503);
    expect(h.piped).toEqual([]);
  });

  it('answers 404 for an unknown bot', async () => {
    h.bot = null;
    const r = await call(await load(), 'app-bot-1');
    expect(r.status).toBe(404);
    expect(h.piped).toEqual([]);
  });
});

describe('B10-4 Files and Console say docker did not answer when the container list fails', () => {
  const NO_ANSWER = 'Docker did not answer, so the containers of this bot could not be listed';
  const load = async (psScript: string) => {
    vi.resetModules();
    vi.doMock('child_process', async (orig) => {
      const real = await orig<typeof import('child_process')>();
      const spawn = (_cmd: string, _args: string[], opts: any) => real.spawn('sh', ['-c', psScript], opts);
      return { ...real, spawn, default: { ...real, spawn } };
    });
    vi.doMock('../../src/docker/containerManager', async (orig) => ({ ...(await orig<any>()), getBot: () => h.bot }));
    return import('../../src/webui/terminal');
  };
  const consoleError = async (t: any): Promise<string> => {
    const sent: string[] = [];
    const ws: any = { readyState: 1, send: (s: string) => sent.push(s) };
    t.handleTerminalMessage(ws, JSON.stringify({ type: 'terminal:start', botId: 'b1', container: 'app-bot-1' }));
    await pollUntil(() => sent.length > 0, 20);
    return JSON.parse(sent[0]).message;
  };

  it('Files answers the could-not-list text when docker exits 1', async () => {
    const t = await load('echo boom >&2; exit 1');
    expect(await t.fsList('b1', 'app-bot-1', '/')).toEqual({ success: false, error: NO_ANSWER });
  });
  it('Console answers the could-not-list text when docker exits 1', async () => {
    const t = await load('echo boom >&2; exit 1');
    expect(await consoleError(t)).toBe(NO_ANSWER);
  });
  it('a real miss still says the container does not belong to this bot', async () => {
    const t = await load("printf 'other-1\trunning\n'");
    expect(await t.fsList('b1', 'app-bot-1', '/')).toEqual({ success: false, error: 'Container does not belong to this bot' });
    expect(await consoleError(t)).toBe('Container does not belong to this bot');
  });
});

describe('NM77 the containers route marks the bot app container', () => {
  const load = async (service: string | null) => {
    vi.resetModules();
    vi.doMock('../../src/docker/containerManager', async (orig) => ({
      ...(await orig<any>()),
      getBot: () => h.bot,
      appServiceName: () => service,
    }));
    vi.doMock('../../src/docker/dockerClient', async (orig) => ({
      ...(await orig<any>()),
      listProjectContainers: async () => h.containers,
    }));
    const { createBotRoutes } = await import('../../src/webui/routes/bots');
    return createBotRoutes({ clients: new Set() } as any);
  };
  const call = async (router: any) => {
    const layer = router.stack.find((l: any) => l.route?.path === '/:id/containers');
    const out: any = { status: 200, body: undefined };
    const res: any = {
      status(c: number) { out.status = c; return res; },
      json(b: any) { out.body = b; return res; },
    };
    await layer.route.stack[layer.route.stack.length - 1].handle({ params: { id: 'b1' }, query: {} }, res);
    return out;
  };
  const rows = () => [
    { name: 'app', state: 'running', status: 'Up', service: 'app' },
    { name: 'appapp', state: 'running', status: 'Up', service: 'appapp' },
    { name: 'app-db', state: 'running', status: 'Up', service: '' },
  ];

  it('marks only the container of the app service', async () => {
    h.containers = rows();
    const r = await call(await load('appapp'));
    expect(r.body.containers.map((c: any) => [c.name, c.app === true])).toEqual([['app', false], ['appapp', true], ['app-db', false]]);
  });

  it('marks none when the compose cannot be read', async () => {
    h.containers = rows();
    const r = await call(await load(null));
    expect(r.body.containers.some((c: any) => c.app === true)).toBe(false);
  });
});
