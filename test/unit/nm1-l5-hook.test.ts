import { afterEach, describe, expect, it, vi } from 'vitest';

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
  const coded = (message: string, code: string) => Object.assign(new Error(message), { code });
  it.each([
    ['refused', coded('connect ECONNREFUSED', 'ECONNREFUSED')],
    ['no such name', coded('getaddrinfo ENOTFOUND app-1', 'ENOTFOUND')],
    ['refused at each address of the name', new AggregateError([coded('a', 'ECONNREFUSED'), coded('b', 'EHOSTUNREACH')])],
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
  ])('NM157: a connection that ended without an answer (%s): the app may have acted on a POST, never on a GET', async (_n, cause) => {
    failing(cause);
    expect(await callAppHook(instance, 'switch-notice')).toMatchObject({ ok: false, cut: true });
    expect((await callAppHook(instance, 'switch-notice', 'GET')).cut).toBeUndefined();
  });

  it('success: true is ok', async () => {
    answer(JSON.stringify({ success: true }), 200);
    expect(await callAppHook(instance, 'confirm-fresh')).toEqual({ ok: true, status: 200, body: { success: true } });
  });
});
