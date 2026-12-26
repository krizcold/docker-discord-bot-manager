import { afterEach, describe, expect, it, vi } from 'vitest';
import * as http from 'http';

vi.mock('../../src/templates/pcsProcessing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/templates/pcsProcessing')>()),
  fleetAppContainerName: () => 'app-1',
}));
vi.mock('../../src/config/appCapabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/config/appCapabilities')>()),
  findAppCapabilities: () => ({ hooks: { port: 3000, basePath: '/hooks' }, companionDb: { env: { url: 'DATABASE_URL' } } }),
}));

vi.mock('../../src/docker/containerManager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/docker/containerManager')>()),
  readDeployedCompose: () => 'compose',
}));

import { callAppHook } from '../../src/instance/appHookClient';

const instance = { id: 'b1', sourceUrl: 'x', updateToken: 'tok', envVars: {} } as any;
const answer = (body: string, status: number) => vi.stubGlobal('fetch', async () => new Response(body, { status }));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('NM1 L5: what callAppHook reports for each answer', () => {
  it("an HTTP error carries the app's named error", async () => {
    answer(JSON.stringify({ error: 'the guild is held elsewhere' }), 409);
    expect(await callAppHook(instance, 'confirm-fresh')).toEqual({ ok: false, status: 409, body: { error: 'the guild is held elsewhere' }, error: 'the guild is held elsewhere' });
  });

  it('an HTTP error with no body names the action and the status', async () => {
    answer('not json', 500);
    expect(await callAppHook(instance, 'confirm-fresh')).toEqual({ ok: false, status: 500, body: null, error: 'confirm-fresh returned 500' });
  });

  it("a refusal carries the app's named reason and its body", async () => {
    answer(JSON.stringify({ success: false, error: 'confirm first', needsConfirm: true }), 200);
    expect(await callAppHook(instance, 'confirm-fresh')).toEqual({
      ok: false, status: 200, body: { success: false, error: 'confirm first', needsConfirm: true }, error: 'confirm first',
    });
  });

  it('an answer with no body is a refusal named after the action', async () => {
    answer('not json', 200);
    expect(await callAppHook(instance, 'confirm-fresh')).toEqual({ ok: false, status: 200, body: null, error: 'confirm-fresh refused' });
  });

  const failing = (cause: unknown) => vi.stubGlobal('fetch', async () => { throw new TypeError('fetch failed', { cause }); });
  const coded = (message: string, code: string, syscall?: string) => Object.assign(new Error(message), { code, ...(syscall ? { syscall } : {}) });
  it.each([
    ['refused', coded('connect ECONNREFUSED', 'ECONNREFUSED')],
    ['no such name', coded('getaddrinfo ENOTFOUND app-1', 'ENOTFOUND')],
    ['refused at each address of the name', new AggregateError([coded('a', 'ECONNREFUSED'), coded('b', 'EHOSTUNREACH')])],
    ['NM179: one address timed out while connecting, the other refused', Object.assign(new AggregateError([coded('a', 'ETIMEDOUT', 'connect'), coded('b', 'ECONNREFUSED', 'connect')]), { code: 'ETIMEDOUT' })],
    ['NM179: a name lookup that failed with a code of its own', coded('getaddrinfo ESERVFAIL app-1', 'ESERVFAIL', 'getaddrinfo')],
    ["NM179: undici's own time limit for connecting", coded('Connect Timeout Error', 'UND_ERR_CONNECT_TIMEOUT')],
  ])('NM157: no connection (%s): nothing reached the app', async (_n, cause) => {
    failing(cause);
    const r = await callAppHook(instance, 'switch-notice');
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/^switch-notice unreachable: fetch failed/) });
  });
  it.each([
    ['the other side closed', coded('other side closed', 'UND_ERR_SOCKET')],
    ['reset', coded('read ECONNRESET', 'ECONNRESET')],
    ['one address refused, the other reset', new AggregateError([coded('a', 'ECONNREFUSED'), coded('b', 'ECONNRESET')])],
    ['no cause', undefined],
    ['NM179: an error with no code', new Error('something broke')],
    ['NM179: a time-out that names no step', coded('ETIMEDOUT', 'ETIMEDOUT')],
    ['NM179: an unreachable host while reading', coded('read EHOSTUNREACH', 'EHOSTUNREACH', 'read')],
    ['NM179: one address refused, the other unknown', new AggregateError([coded('a', 'ECONNREFUSED', 'connect'), new Error('b')])],
    ['NM179: an aggregate of nothing', new AggregateError([])],
  ])('NM157: a connection that ended without an answer (%s): the app may have acted on a POST, never on a GET', async (_n, cause) => {
    failing(cause);
    expect(await callAppHook(instance, 'switch-notice')).toMatchObject({ ok: false, cut: true });
    expect((await callAppHook(instance, 'switch-notice', 'GET')).cut).toBeUndefined();
  });

  describe('NM179: the answer breaks off after its status line', () => {
    /** A server of this test that sends the status line and part of the body, then cuts the connection or sends nothing more. */
    const partly = async (status: number, end: 'cut' | 'silent', run: () => Promise<void>) => {
      const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          res.writeHead(status, { 'content-type': 'application/json', 'content-length': '500' });
          res.write('{"success": true, "unknown": true', () => { if (end === 'cut') setTimeout(() => res.destroy(), 20); });
        });
      });
      await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
      const real = globalThis.fetch;
      vi.stubGlobal('fetch', (_url: string, init: RequestInit) => real(`http://127.0.0.1:${(server.address() as { port: number }).port}/`, init));
      try {
        await run();
      } finally {
        server.closeAllConnections();
        await new Promise<void>(r => server.close(() => r()));
      }
    };
    it.each([200, 409, 502])('%i, then the connection ends: the app may have acted on a POST, and no whole answer is claimed', async (status) => {
      await partly(status, 'cut', async () => {
        const r = await callAppHook(instance, 'switch-notice');
        expect(r).toEqual({ ok: false, cut: true, error: expect.stringMatching(new RegExp(`^switch-notice answered ${status}, but its answer could not be read whole: `)) });
        const get = await callAppHook(instance, 'switch-notice', 'GET');
        expect(get).toEqual({ ok: false, error: expect.stringMatching(new RegExp(`^switch-notice answered ${status}, but`)) });
      });
    });
    it.each([200, 502])('%i, then nothing until the time limit: unknown, as with no status line', async (status) => {
      await partly(status, 'silent', async () => {
        expect(await callAppHook(instance, 'switch-notice', 'POST', {}, 1000)).toEqual({ ok: false, unknown: true, error: "switch-notice sent, no answer within 1 s; check the app's Fleet view before retrying" });
        expect(await callAppHook(instance, 'switch-notice', 'GET', undefined, 1000)).toEqual({ ok: false, error: 'switch-notice did not answer within 1 s' });
      });
    });
  });

  it('success: true is ok', async () => {
    answer(JSON.stringify({ success: true }), 200);
    expect(await callAppHook(instance, 'confirm-fresh')).toEqual({ ok: true, status: 200, body: { success: true } });
  });
});
