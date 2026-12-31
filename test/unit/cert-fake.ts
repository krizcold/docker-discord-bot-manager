/**
 * NM47: self-signed certificates for any host, made without openssl, and a fake of the certificate files in each docker
 * volume: what a seed, a wipe, pg_basebackup and Enable write there, and what the manager reads back.
 */
import * as crypto from 'crypto';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as net from 'net';
import { PassThrough } from 'stream';
import type { ServerPair } from '../../src/instance/serverCert';

const tlv = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  const len = body.length < 128 ? Buffer.from([body.length])
    : body.length < 256 ? Buffer.from([0x81, body.length]) : Buffer.from([0x82, body.length >> 8, body.length & 255]);
  return Buffer.concat([Buffer.from([tag]), len, body]);
};
const seq = (...parts: Buffer[]) => tlv(0x30, ...parts);
const oid = (hex: string) => tlv(0x06, Buffer.from(hex, 'hex'));
const utc = (ms: number) => tlv(0x17, Buffer.from(`${new Date(ms).toISOString().slice(2, 19).replace(/[-:T]/g, '')}Z`));

/** A self-signed pair whose only name is the host; `days` negative makes an expired one. */
export function selfSigned(host: string, days = 3650): ServerPair {
  return issue(host, days);
}

export type Authority = ServerPair & { name: string };
export const authority = (name: string): Authority => ({ ...issue(name, 3650, undefined, true), name });

/** A pair for the host, signed by the authority; by itself without one. */
export function issue(host: string, days: number, by?: Authority, isAuthority = false): ServerPair {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const algo = seq(oid('2a8648ce3d040302'));
  const nameOf = (cn: string) => seq(tlv(0x31, seq(oid('550403'), tlv(0x0c, Buffer.from(cn)))));
  const name = nameOf(host);
  const basic = isAuthority ? [seq(oid('551d13'), tlv(0x01, Buffer.from([255])), tlv(0x04, seq(tlv(0x01, Buffer.from([255])))))] : [];
  const alt = net.isIPv4(host) ? tlv(0x87, Buffer.from(host.split('.').map(Number))) : tlv(0x82, Buffer.from(host));
  const day = 24 * 3600_000;
  const end = Date.now() + days * day;
  const tbs = seq(tlv(0xa0, tlv(0x02, Buffer.from([2]))), tlv(0x02, Buffer.concat([Buffer.from([1]), crypto.randomBytes(8)])), algo, by ? nameOf(by.name) : name,
    seq(utc(Math.min(Date.now(), end) - day), utc(end)), name, publicKey.export({ type: 'spki', format: 'der' }) as Buffer,
    tlv(0xa3, seq(...basic, seq(oid('551d11'), tlv(0x04, seq(alt))))));
  const der = seq(tbs, algo, tlv(0x03, Buffer.from([0]), crypto.sign('sha256', tbs, by ? by.key : privateKey)));
  const cert = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').replace(/(.{64})/g, '$1\n').trim()}\n-----END CERTIFICATE-----\n`;
  return { cert, key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string };
}

export const fpOf = (pem: string): string => new crypto.X509Certificate(pem).fingerprint256.replace(/:/g, '').toLowerCase();

/** Files of each volume (server.crt, server.key), which volume a container runs on, and the pairs openssl made. */
export const disk = {
  vols: {} as Record<string, Record<string, string>>,
  of: {} as Record<string, string>,
  made: [] as Array<ServerPair & { host: string }>,
  /** What pg_basebackup copies: the main's own pair. */
  mainPair: null as ServerPair | null,
  /** Volumes whose pair read fails. */
  unread: false,
  reads: [] as string[],
  /** openssl's error, when it fails. */
  opensslFail: '',
  /** Every docker call answered for a known volume, as its arguments. */
  args: [] as string[][],
  /** A pair read prints both files and then fails. */
  failAfterPrint: false,
  /** The file whose write fails, by name. */
  putFail: '',
};
export function resetDisk(): void {
  Object.assign(disk, { vols: {}, of: {}, made: [], mainPair: null, unread: false, reads: [], opensslFail: '', args: [], failAfterPrint: false, putFail: '' });
}
export const put = (volume: string, pair: ServerPair): void => { disk.vols[volume] = { 'server.crt': pair.cert, 'server.key': pair.key }; };

type Answer = { code: number; out: string; err: string };
const ok = (out = ''): Answer => ({ code: 0, out, err: '' });
const no = (err = ''): Answer => ({ code: 1, out: '', err });

function where(args: string[]): { volume: string; by: string } | null {
  if (args[0] === 'exec') {
    const c = args.slice(1).find(a => disk.of[a] !== undefined);
    return c ? { volume: disk.of[c], by: `exec ${c}` } : null;
  }
  const mount = args.find(a => a.endsWith(':/var/lib/postgresql/data'));
  return args[0] === 'run' && mount ? { volume: mount.split(':')[0], by: `run ${mount.split(':')[0]}` } : null;
}

/** Answers a docker call that touches the certificate files; null leaves it to the other fake. */
export function diskAnswer(args: string[], stdin: string): Answer | null {
  const at = where(args);
  if (!at) return null;
  disk.args.push([...args]);
  const text = args.join(' ');
  const files = disk.vols[at.volume];
  if (args[0] === 'run' && text.includes('-mindepth 1 -maxdepth 1 -exec rm -rf')) { if (files) disk.vols[at.volume] = {}; return null; }
  if (args.includes('pg_basebackup')) {
    disk.vols[at.volume] = disk.mainPair ? { 'server.crt': disk.mainPair.cert, 'server.key': disk.mainPair.key } : {};
    return null;
  }
  if (text.includes('cat server.crt server.key')) {
    disk.reads.push(at.by);
    if (disk.unread || !files || !files['server.crt'] || !files['server.key'] || files['server.crt.new'] || files['server.key.new']) return no('cat: no such file');
    const both = files['server.crt'] + files['server.key'];
    return disk.failAfterPrint ? { code: 1, out: both, err: 'read error' } : ok(both);
  }
  const write = /cat > \S*\/(server\.(?:key|crt)(?:\.new)?) &&/.exec(text);
  if (write && write[1] === disk.putFail) return no(`sh: can't create /var/lib/postgresql/data/${write[1]}: No space left on device\n`);
  if (write) { (disk.vols[at.volume] ??= {})[write[1]] = stdin; return ok(); }
  if (text.includes('mv -f') && text.includes('server.key.new')) {
    for (const f of ['server.key', 'server.crt']) { files[f] = files[`${f}.new`]; delete files[`${f}.new`]; }
    return ok();
  }
  if (text.includes('test -f') && text.includes('server.key') && text.includes('test ! -e')) {
    return files?.['server.crt'] && files['server.key'] && !files['server.crt.new'] && !files['server.key.new'] ? ok() : no();
  }
  if (text.includes('test -f') && text.includes('server.crt')) return files?.['server.crt'] ? ok() : no();
  if (text.includes('cat /var/lib/postgresql/data/server.crt')) return files?.['server.crt'] ? ok(files['server.crt']) : no('cat: no such file');
  return null;
}

/** A child_process module that answers openssl and the certificate files, and passes the rest to `base`. */
export function diskChildProcess(base: any): any {
  const execFile = (cmd: string, args: string[], optsOrCb: unknown, maybeCb?: unknown) => {
    const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as (e: Error | null, out: string, err: string) => void;
    if (cmd === 'openssl' && disk.opensslFail) {
      setTimeout(() => cb(new Error('x'), '', disk.opensslFail), 1);
      return new EventEmitter();
    }
    if (cmd === 'openssl') {
      const host = args[args.indexOf('-subj') + 1].replace('/CN=', '');
      const pair = { ...selfSigned(host), host };
      disk.made.push(pair);
      fs.writeFileSync(args[args.indexOf('-keyout') + 1], pair.key);
      fs.writeFileSync(args[args.indexOf('-out') + 1], pair.cert);
      setTimeout(() => cb(null, '', ''), 1);
      return new EventEmitter();
    }
    if (cmd === 'docker' && args[0] === 'volume' && args[1] === 'inspect') {
      const there = disk.vols[args[args.length - 1]] !== undefined;
      setTimeout(() => (there ? cb(null, args.includes('--format') ? '2020-01-01T00:00:00Z' : '[]', '') : cb(new Error('x'), '', 'Error: No such volume')), 1);
      return new EventEmitter();
    }
    const a = cmd === 'docker' ? diskAnswer(args, '') : null;
    if (!a) return base.execFile(cmd, args, optsOrCb, maybeCb);
    setTimeout(() => cb(a.code ? Object.assign(new Error(a.err || 'exit 1'), { code: a.code }) : null, a.out, a.err), 1);
    return new EventEmitter();
  };
  const spawn = (cmd: string, args: string[], opts?: unknown) => {
    const text = args.join(' ');
    const mine = where(args) && (/cat > \S*server\.|cat server\.crt|server\.key\.new|test -f|cat \S*\/server\.crt/.test(text));
    if (!mine) {
      diskAnswer(args, '');
      return base.spawn(cmd, args, opts);
    }
    const c: any = new EventEmitter();
    c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.stdin = new PassThrough(); c.kill = () => true;
    let stdin = '';
    c.stdin.on('data', (d: Buffer) => { stdin += d; });
    setTimeout(() => {
      const a = diskAnswer(args, stdin) ?? ok();
      c.stdout.end(a.out);
      c.stderr.end(a.err);
      setTimeout(() => c.emit('close', a.code), 2);
    }, 3);
    return c;
  };
  return { ...base, execFile, spawn, default: { ...base.default, execFile, spawn } };
}
