/**
 * The server certificate and private key of this machine's database, kept on the instance so that a rebuild or a move
 * installs the pair the other machines already trust. The key is encrypted in the registry and leaves this manager only
 * for the database's own files.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as containerManager from '../docker/containerManager';
import { certFingerprint } from '../config/joinCode';

export interface ServerPair { cert: string; key: string }

/** Prints the pair in place in a database's data folder; fails when it is incomplete or its install stopped half way. */
export const PAIR_READ_SCRIPT = 'cd /var/lib/postgresql/data && test ! -e server.crt.new && test ! -e server.key.new && cat server.crt server.key';

const CERT_RE = /-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/;
const KEY_RE = /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[\s\S]+?-----END (?:[A-Z]+ )*PRIVATE KEY-----/;

export function parsePair(text: string): ServerPair | null {
  const cert = CERT_RE.exec(text)?.[0];
  const key = KEY_RE.exec(text)?.[0];
  return cert && key ? { cert: `${cert}\n`, key: `${key}\n` } : null;
}

/** Why a pair cannot serve at this host; null when it can. */
export function pairFault(pair: ServerPair, host: string, now = Date.now()): string | null {
  if (pair.key === '') return 'its private key no longer decrypts';
  let cert: crypto.X509Certificate;
  try {
    cert = new crypto.X509Certificate(pair.cert);
  } catch {
    return 'it does not read as a certificate';
  }
  if (!(Date.parse(cert.validTo) > now)) return `it expired on ${cert.validTo}`;
  if ((net.isIP(host) ? cert.checkIP(host) : cert.checkHost(host)) === undefined) return `it does not name ${host}`;
  try {
    return cert.checkPrivateKey(crypto.createPrivateKey(pair.key)) ? null : 'its private key does not match it';
  } catch {
    return 'its private key does not read';
  }
}

/** The kept pair when it can serve at this host; `fault` says why a kept one cannot (null when none is kept). */
export function keptPair(botId: string, host: string): { pair: ServerPair; fault: null } | { pair: null; fault: string | null } {
  const kept = containerManager.getBot(botId)?.fleetServerCert;
  if (!kept) return { pair: null, fault: null };
  const fault = pairFault(kept, host);
  return fault === null ? { pair: kept, fault } : { pair: null, fault };
}

/** Keeps the pair. A registry that refuses the write is logged and stops no lane: the pair in use is read again by the next one. */
export function keepPair(botId: string, pair: ServerPair): void {
  const bot = containerManager.getBot(botId);
  if (!bot || (bot.fleetServerCert?.cert === pair.cert && bot.fleetServerCert.key === pair.key)) return;
  try {
    containerManager.updateInstanceFleetServerCert(botId, pair);
  } catch (err) {
    console.warn(`[FleetCert] ${bot.displayName}: the database's server certificate could not be kept (${err instanceof Error ? err.message : String(err)})`);
  }
}

/** Keeps the pair a database's files hold when it can serve at this host and is not the main's own (`mainFp`), which a half-made copy holds. */
export function keepFound(botId: string, text: string, host: string, mainFp?: string): boolean {
  const pair = parsePair(text);
  if (!pair || pairFault(pair, host) !== null || certFingerprint(pair.cert) === mainFp) return false;
  keepPair(botId, pair);
  return true;
}

export function logNewPair(botId: string, host: string, keptFault: string | null, inPlaceFault: string | null = null): void {
  const fault = keptFault ?? inPlaceFault;
  if (fault) console.warn(`[FleetCert] ${containerManager.getBot(botId)?.displayName ?? botId}: a new server certificate was made for ${host}, because ${keptFault ? 'the kept one' : 'the one in place'} cannot be used: ${fault}`);
}

type Generate = (dir: string, host: string) => Promise<{ ok: boolean; error?: string }>;

export async function newPair(host: string, generate: Generate): Promise<{ ok: true; pair: ServerPair } | { ok: false; error: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-cert-'));
  try {
    const gen = await generate(dir, host);
    if (!gen.ok) return { ok: false, error: gen.error ?? 'no reason given' };
    const key = fs.readFileSync(path.join(dir, 'server.key'), 'utf-8');
    return { ok: true, pair: { cert: fs.readFileSync(path.join(dir, 'server.crt'), 'utf-8'), key } };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The pair a copy's seed installs: the kept one when it serves at this host, else a new one, kept before it is installed. */
export async function seedPair(botId: string, host: string, generate: Generate): Promise<{ ok: true; pair: ServerPair } | { ok: false; error: string }> {
  const kept = keptPair(botId, host);
  if (kept.pair) return { ok: true, pair: kept.pair };
  const made = await newPair(host, generate);
  if (!made.ok) return made;
  logNewPair(botId, host, kept.fault);
  if (pairFault(made.pair, host) === null) keepPair(botId, made.pair);
  return made;
}
