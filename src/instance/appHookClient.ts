/**
 * Typed client for an app's manager-facing lifecycle hooks (PLAN_REPLICATION
 * 20.16). The manager dials the app container by name over the shared network
 * and authenticates with the per-instance token it already mints and injects.
 *
 * The app's browser API is authenticated at the deployment boundary and is
 * deliberately open inside the container, so it is never what this drives: the
 * hook surface takes the token instead.
 */
import * as containerManager from '../docker/containerManager';
import { fleetAppContainerName } from '../templates/pcsProcessing';
import { findAppCapabilities, AppHookAction, AppHooksSpec } from '../config/appCapabilities';
import { InstanceConfig } from '../types';

export interface AppHookResult<T = any> {
  ok: boolean;
  body?: T;
  error?: string;
  /** The request went out and no answer came back in time: the app may have acted. */
  unknown?: boolean;
  /** The connection to the app was there and ended before the whole answer to a POST was read: the app may have acted. */
  cut?: boolean;
  /** The HTTP status, when an answer was read whole. */
  status?: number;
}

/** What a caller says of `cut`. */
export const CUT_REASON = 'the connection ended before the bot answered';

/** Long enough for a promote's own phases; past it the outcome is unknown, not failed. */
const HOOK_TIMEOUT_MS = 180_000;

interface ResolvedEndpoint {
  url: string;
  token: string;
}

/** The readable reason behind a fetch failure, parenthesised, or '' if there is none. */
function causeOf(err: Error): string {
  const cause = err.cause;
  if (!(cause instanceof Error)) return '';
  const aggregated = cause instanceof AggregateError && Array.isArray(cause.errors) ? cause.errors : [];
  const nested = aggregated
    .map((e: unknown) => (e instanceof Error ? e.message : ''))
    .filter(Boolean)
    .join('; ');
  const text = cause.message || nested;
  return text ? ` (${text})` : '';
}

// For errors that name no syscall.
const NOT_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

/** Whether this error says that no connection existed; a name with several addresses gives one error for each. */
function noConnection(err: unknown): boolean {
  if (err instanceof AggregateError && err.errors.length > 0) return err.errors.every(noConnection);
  const { code, syscall } = (err ?? {}) as { code?: unknown; syscall?: unknown };
  return typeof syscall === 'string' ? syscall === 'connect' || syscall === 'getaddrinfo' : NOT_CONNECTED.has(String(code));
}

/** The body as JSON, null when it is none; throws when it could not be read whole. */
async function readBody(res: Response): Promise<any> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Where this instance serves its hooks, or a named reason it cannot be reached.
 * Every failure here is an operator-facing string, never a thrown error.
 */
function resolveEndpoint(instance: InstanceConfig, action: AppHookAction): ResolvedEndpoint | { error: string } {
  const caps = findAppCapabilities(instance.sourceUrl);
  const hooks: AppHooksSpec | undefined = caps?.hooks;
  if (!hooks) return { error: 'this app declares no lifecycle hooks' };

  // '' is the registry's key-loss scrub marker (a minted token is never
  // empty); undefined means the token was never minted.
  if (instance.updateToken === '') {
    return { error: 'the stored manager token no longer decrypts (the manager encryption key changed or was lost); restore the key' };
  }
  const token = (instance.updateToken || '').trim();
  if (!token) return { error: 'this instance has no manager token yet (start it once)' };

  const compose = containerManager.readDeployedCompose(instance.id);
  if (!compose) return { error: 'this instance has no deployed compose' };
  const containerName = fleetAppContainerName(compose);
  if (!containerName) return { error: 'could not resolve the app container name' };

  const declared = hooks.portEnvKey ? (instance.envVars?.[hooks.portEnvKey] || '').trim() : '';
  const port = /^\d+$/.test(declared) ? Number(declared) : hooks.port;

  const base = hooks.basePath.startsWith('/') ? hooks.basePath : `/${hooks.basePath}`;
  return { url: `http://${containerName}:${port}${base}/${action}`, token };
}

/**
 * Call one lifecycle hook. Answers {ok:false, error} for every failure mode
 * including transport, so callers never need a try/catch.
 */
export async function callAppHook<T = any>(
  instance: InstanceConfig,
  action: AppHookAction,
  method: 'GET' | 'POST' = 'POST',
  body?: unknown,
  timeoutMs: number = HOOK_TIMEOUT_MS,
): Promise<AppHookResult<T>> {
  const resolved = resolveEndpoint(instance, action);
  if ('error' in resolved) return { ok: false, error: resolved.error };

  let answered: number | undefined;
  try {
    const res = await fetch(resolved.url, {
      method,
      headers: {
        'x-bot-token': resolved.token,
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
      // A direct container dial has no legitimate redirect; never replay the token.
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    answered = res.status;
    const parsed = await readBody(res);
    if (!res.ok) {
      // The bot's can't-confirm is a 502 whose body says unknown (contracts 3, 5 and 7).
      return { ok: false, status: res.status, body: parsed as T, error: String(parsed?.error || `${action} returned ${res.status}`), ...(parsed?.unknown === true ? { unknown: true } : {}) };
    }
    if (!parsed || parsed.success !== true) {
      // A refusal is a real answer, not a transport failure: the app's named
      // reason (and any needsConfirm) rides the body for the caller to surface.
      return { ok: false, status: res.status, body: parsed as T, error: String(parsed?.error || `${action} refused`) };
    }
    return { ok: true, status: res.status, body: parsed as T };
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      if (method !== 'POST') return { ok: false, error: `${action} did not answer within ${Math.round(timeoutMs / 1000)} s` };
      return { ok: false, unknown: true, error: `${action} sent, no answer within ${Math.round(timeoutMs / 1000)} s; check the app's Fleet view before retrying` };
    }
    // fetch reports its real reason (an unexpected redirect, a refused socket)
    // in `cause`; without it every transport failure reads the same. A name that
    // resolves to several addresses fails as an AggregateError whose own message
    // is empty and whose reasons are in `errors`, so read that before giving up.
    const detail = err instanceof Error ? `${err.message}${causeOf(err)}` : String(err);
    const error = answered === undefined ? `${action} unreachable: ${detail}` : `${action} answered ${answered}, but its answer could not be read whole: ${detail}`;
    const connected = answered !== undefined || !noConnection(err instanceof Error ? err.cause : undefined);
    return { ok: false, error, ...(method === 'POST' && connected ? { cut: true } : {}) };
  }
}

/** Whether this instance's app declares the lifecycle hook contract at all. */
export function hasAppHooks(instance: InstanceConfig): boolean {
  return !!findAppCapabilities(instance.sourceUrl)?.hooks;
}

export type AppFacts = Record<string, unknown>;

export interface ActionResult {
  success: boolean;
  error?: string;
  /** The app asked for an explicit confirmation before it will act. */
  needsConfirm?: boolean;
  /** The request went out and no answer came back in time: the app may have acted. */
  unknown?: boolean;
  restartRequired?: boolean;
  [key: string]: unknown;
}

/**
 * An instance hosting a companion database whose app declares no capability
 * record is a configuration hole, not a plain app: the manager would silently
 * treat it as having no companion and skip provisioning and retirement for a
 * database that really exists. Refuse loudly instead (PLAN_REPLICATION 20.16
 * carried-forward guard).
 */
export function capabilityRefusal(instance: InstanceConfig): string | null {
  const hasCompanion = !!instance.fleetDb || !!instance.fleetDbReplica;
  if (!hasCompanion) return null;
  if (findAppCapabilities(instance.sourceUrl)?.companionDb) return null;
  return 'This instance runs a managed database but its app declares no capability record, so the manager cannot tell how to provision or retire it. Add a record for this source before using the database lifecycle here.';
}

/** The app's recorded facts, or a named reason they could not be read. */
export async function getAppFacts(instance: InstanceConfig, timeoutMs?: number): Promise<{ success: boolean; facts?: AppFacts; error?: string }> {
  if (!hasAppHooks(instance)) return { success: false, error: 'this app declares no lifecycle hooks' };
  const result = await callAppHook<AppFacts & { success: boolean }>(instance, 'facts', 'GET', undefined, timeoutMs);
  if (!result.ok) return { success: false, error: result.error };
  return { success: true, facts: result.body as AppFacts };
}

/**
 * A container that just started serves its hooks only once its web server
 * listens; callers that start it and then need it wait here, bounded.
 */
export async function waitForAppHook(instance: InstanceConfig, deadlineMs: number): Promise<ActionResult> {
  const deadline = Date.now() + deadlineMs;
  let last = 'no answer yet';
  for (;;) {
    const facts = await getAppFacts(instance, 5_000);
    if (facts.success) return { success: true };
    last = facts.error || last;
    if (Date.now() >= deadline) {
      return { success: false, error: `the app did not answer its hooks within ${Math.round(deadlineMs / 1000)} s (${last})` };
    }
    await new Promise(resolve => setTimeout(resolve, 2_000));
  }
}
