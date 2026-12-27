// provisionRoles' reads as a set-up cluster answers them (NM20 part 3: Enable, the join code, the start and the
// maintenance check now provision first), and the join code's COPY_ROLES_READ_SQL after an Enable (NM22), for the docker fakes of rows that drive those callers. routed() also sends
// psql calls that execFile now makes (fleetReplication's statements go through dbLogin.runCall) to the file's spawn
// fake, which answered them when they went through spawn.
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { scramSha256Verifier } from '../../src/config/secretText';

export const SET_UP_ROLES_READ = 'false|false|false|true|false|true|ok|ok|ok|ok|ok|ok|4';

/** The verifier the fake database keeps for smdb_join; `''` is a role with no password, null a role that does not exist. */
export const joinRole: { verifier: string | null } = { verifier: scramSha256Verifier('Join-Secret-0123456789') };

/** The fake database holds this join password; getJoinCode makes a code only for a record that carries the same one. */
export function holdJoinPassword(password = 'Join-Secret-0123456789'): void {
  joinRole.verifier = scramSha256Verifier(password);
}

/** A role step that ran: the fake database keeps the verifier it wrote for smdb_join. */
export function noteJoinWrite(sql: string): void {
  const m = /(?:CREATE|ALTER) ROLE smdb_join LOGIN[A-Z ]* PASSWORD '(SCRAM-SHA-256\$[^']+)'/.exec(sql);
  if (m) joinRole.verifier = m[1];
}

/** The answer of a set-up cluster to a provisioning or drift read, or to the read of smdb_join's verifier; null for any other SQL. */
export function rolesReadAnswer(text: string): string | null {
  if (text.includes("'v|'") && text.includes("rolname = 'smdb_join'")) return joinRole.verifier === null ? 'missing\n' : `v|${joinRole.verifier}\n`;
  if (text.includes('pg_catalog.pg_is_in_recovery()::text,')) return `${SET_UP_ROLES_READ}\n`;
  if (text.includes("'owner|'")) return 'owner|dbm_meta|ok\n';
  if (text.includes("'drift|'")) return 'drift|0|0|0\n';
  if (text.includes("'copyroles|'")) return 'copyroles|ok\n';
  return null;
}

type ExecFile = (cmd: string, args: string[], opts: any, cb?: any) => any;
type Spawn = (cmd: string, args: string[], opts?: any) => any;

function answeredChild(out: string): any {
  const child: any = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.stdin.resume();
  child.kill = () => true;
  setTimeout(() => {
    child.stdout.end(out);
    child.stderr.end('');
    setTimeout(() => child.emit('close', 0), 1);
  }, 1);
  return child;
}

/** spawn that answers the reads itself. */
export function rolesSpawn(spawn: Spawn): Spawn {
  return (cmd, args, opts) => {
    const read = args.includes('psql') ? rolesReadAnswer(args.join(' ')) : null;
    return read !== null ? answeredChild(read) : spawn(cmd, args, opts);
  };
}

/** execFile that answers the reads itself and, with `psqlTo`, runs every other docker exec psql call not matching `keep` through that spawn fake. */
export function rolesExecFile(execFile: ExecFile, psqlTo?: Spawn, keep?: RegExp): ExecFile {
  return (cmd, args, opts, cb) => {
    const done = typeof opts === 'function' ? opts : cb;
    const read = args.includes('psql') ? rolesReadAnswer(args.join(' ')) : null;
    if (read !== null) {
      setImmediate(() => done(null, read, ''));
      return new EventEmitter();
    }
    if (!psqlTo || args[0] !== 'exec' || !args.includes('psql') || keep?.test(args.join(' '))) return execFile(cmd, args, opts, cb);
    const child = psqlTo(cmd, args);
    let out = '';
    let err = '';
    child.stdout?.on('data', (d: unknown) => { out += String(d); });
    child.stderr?.on('data', (d: unknown) => { err += String(d); });
    child.on('close', (code: number) => done(code ? Object.assign(new Error(err || 'exit 1'), { code }) : null, out, err));
    child.stdin?.end?.();
    return new EventEmitter();
  };
}
