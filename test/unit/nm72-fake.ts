// NM72's docker: one fake behind child_process that keeps containers and images, answers compose up, rm, down and
// stop by their arguments as docker compose does, and records every docker call. dockerClient and casaos/api run real.
import * as nodeFs from 'fs';
import * as util from 'util';
import YAML from 'yaml';

export const DIGEST_D = 'd'.repeat(64);
export const DIGEST_E = 'e'.repeat(64);

type Container = { project: string; service: string; image: string; imageId: string; state: 'running' | 'exited'; created: number; def: string; anon?: number };
/** `named`: the digest references a pull by digest gave a name of their own (containerd keeps those across a tag move). */
type Image = { id: string; digests: string[]; named?: string[]; labels?: Record<string, string> };

export const fake = {
  calls: [] as string[],
  containers: {} as Record<string, Container>,
  images: {} as Record<string, Image>,
  versions: {} as Record<string, string>,
  pullTo: null as Image | null,
  unready: [] as string[],
  upFail: null as RegExp | null,
  seq: 0,
  /**
   * containerd's image store (Docker 29 on the fleet): a tag pull that moves the tag strips the old build's digest
   * names except those a pull by digest named; `run --pull never` and a compose up of a missing image fail.
   */
  containerd: false,
  /** What the registry serves for a pull by digest. */
  registry: {} as Record<string, Image>,
  /** No registry answers: every pull fails. */
  offline: false,
  /** Answers a call before the docker fake does (psql, openssl); undefined leaves it to the fake. */
  /**
   * Built images are kept: `docker build` stores its image under its name with its labels, and an up that creates a
   * container from an image that is neither here nor served is refused. Off for the tests that stub buildImage.
   */
  imageStore: false,
  /** Lines a failing `docker build` prints for this image name and argument list; null lets it succeed. */
  buildFail: null as null | ((name: string, args: string[]) => string | null),
  /** Called while a `docker build` runs. */
  onBuild: null as null | ((name: string) => void),
  /** The docker subcommands the daemon does not answer. */
  silent: [] as string[],
  extra: null as null | ((cmd: string, args: string[], stdin: string) => { code: number; out: string; err: string } | undefined),
};

export function resetFake(): void {
  Object.assign(fake, { calls: [], containers: {}, images: {}, versions: {}, pullTo: null, unready: [], upFail: null, seq: 0, extra: null, containerd: false, registry: {}, offline: false, imageStore: false, buildFail: null, onBuild: null, silent: [] });
}

const fail = (msg: string) => Object.assign(new Error(msg), { stderr: msg, code: 1 });

function imageOf(ref: string): Image | null {
  if (fake.images[ref]) return fake.images[ref];
  for (const img of Object.values(fake.images)) if (img.id === ref || img.digests.includes(ref)) return img;
  return null;
}

/** A pull by digest: the image is kept under that reference, and the name survives a later move of its tag. */
function nameByDigest(ref: string, img: Image): void {
  if (!fake.images[ref]) fake.images[ref] = img;
  for (const i of sameBuild(img)) {
    if (!i.digests.includes(ref)) i.digests.push(ref);
    i.named = [...new Set([...(i.named ?? []), ref])];
  }
}

/** Every entry of one build: the tests key one build under its tag and its id. */
function sameBuild(img: Image): Image[] {
  return [...new Set([img, ...Object.values(fake.images).filter(i => i.id === img.id)])];
}

function tokens(cmd: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cmd))) out.push(m[1] !== undefined ? m[1].replace(/\\"/g, '"') : m[2]);
  return out;
}

/** The service whose namespace this one joins; compose starts it first when both are in one up. */
function namespaceOf(svc: any): string | undefined {
  return ['network_mode', 'ipc', 'pid'].map(k => /^service:(.+)$/.exec(String(svc?.[k] ?? ''))?.[1]).find(Boolean);
}

function compose(args: string[]): string {
  let file = '';
  let project = '';
  let i = 1;
  for (; i < args.length; i++) {
    if (args[i] === '-f') file = args[++i];
    else if (args[i] === '-p') project = args[++i];
    else break;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  const flags = rest.filter(a => a.startsWith('-'));
  const named = rest.filter(a => !a.startsWith('-'));
  const doc = YAML.parse(nodeFs.readFileSync(file, 'utf-8')) ?? {};
  const services: Record<string, any> = doc.services ?? {};
  const nameOf = (s: string) => services[s]?.container_name ?? `${project}-${s}-1`;
  const mine = () => Object.entries(fake.containers).filter(([, c]) => c.project === project);
  if (sub === 'down') {
    for (const [n] of mine()) delete fake.containers[n];
    return '';
  }
  if (sub === 'rm') {
    for (const [n, c] of mine()) if (named.includes(c.service)) delete fake.containers[n];
    return '';
  }
  if (sub === 'stop') {
    for (const [, c] of mine()) if (named.includes(c.service)) c.state = 'exited';
    return '';
  }
  if (sub !== 'up') return '';
  if (fake.upFail && fake.upFail.test(args.join(' '))) throw fail('compose up failed');
  const noDeps = flags.includes('--no-deps');
  const list = named.length > 0 ? [...named] : Object.keys(services);
  if (!noDeps) {
    for (const s of [...list]) {
      const deps = services[s]?.depends_on;
      for (const dep of Array.isArray(deps) ? deps : Object.keys(deps ?? {})) if (!list.includes(dep)) list.unshift(dep);
      const joined = namespaceOf(services[s]);
      if (joined && !list.includes(joined)) list.unshift(joined);
    }
  }
  for (const s of [...list]) {
    const joined = namespaceOf(services[s]);
    if (joined && list.indexOf(joined) > list.indexOf(s)) {
      list.splice(list.indexOf(joined), 1);
      list.splice(list.indexOf(s), 0, joined);
    }
  }
  if (fake.imageStore) {
    for (const s of list) {
      const image = services[s]?.image ?? `${project}-${s}`;
      const kept = fake.containers[nameOf(s)];
      if (!imageOf(image) && !(kept && flags.includes('--no-recreate'))) throw fail(`Error response from daemon: No such image: ${image}`);
    }
  }
  for (const s of list) {
    const svc = services[s];
    if (!svc) throw fail(`no such service: ${s}`);
    const name = nameOf(s);
    const image = svc.image ?? `${project}-${s}`;
    const def = JSON.stringify(svc);
    const have = fake.containers[name];
    const joined = namespaceOf(svc);
    if (joined && !flags.includes('--no-start') && fake.containers[nameOf(joined)]?.state !== 'running') throw fail('Error response from daemon: cannot join network namespace of a non running container');
    const make = () => {
      let img = imageOf(image);
      if (!img && fake.containerd && /@sha256:/.test(image)) {
        const served = fake.offline ? undefined : fake.registry[image];
        if (!served) throw fail(`Error response from daemon: failed to resolve reference "${image}": No such image`);
        img = served;
        nameByDigest(image, served);
      }
      fake.containers[name] = { project, service: s, image, imageId: img?.id ?? `sha256:${image}`, state: flags.includes('--no-start') ? 'exited' : 'running', created: ++fake.seq, def, anon: have && !flags.includes('--renew-anon-volumes') ? have.anon : fake.seq };
    };
    if (!have) make();
    else if (flags.includes('--force-recreate')) make();
    else if (flags.includes('--no-recreate')) { if (!flags.includes('--no-start')) have.state = 'running'; }
    else if (have.def !== def || have.service !== s || have.imageId !== (imageOf(image)?.id ?? `sha256:${image}`)) make();
    else have.state = 'running';
  }
  if (flags.includes('--remove-orphans')) {
    for (const [n, c] of mine()) if (!services[c.service]) delete fake.containers[n];
  }
  return '';
}

/** HostConfig.PortBindings as docker prints it for a container compose created from these ports. */
function portBindings(ports: unknown): string {
  const out: Record<string, Array<{ HostIp: string; HostPort: string }>> = {};
  for (const p of Array.isArray(ports) ? ports : []) {
    const parts = String(p).split(':');
    const [target, proto = 'tcp'] = parts.pop()!.split('/');
    const host = parts.pop() ?? '';
    (out[`${target}/${proto}`] ??= []).push({ HostIp: parts.pop() ?? '', HostPort: host });
  }
  return JSON.stringify(out);
}

/** The answer of one docker call, by its arguments; throws docker's error text. */
export function answer(args: string[]): string {
  fake.calls.push(args.join(' '));
  const [a0, a1] = args;
  if (fake.silent.includes(a0)) throw fail('Cannot connect to the Docker daemon');
  if (a0 === 'compose') return compose(args);
  if (a0 === 'build' && fake.imageStore) {
    const name = args[args.indexOf('-t') + 1];
    fake.onBuild?.(name);
    const lines = fake.buildFail?.(name, args) ?? null;
    if (lines !== null) throw fail(lines);
    const labels = Object.fromEntries(args.flatMap((a, i) => (args[i - 1] === '--label' ? [[a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]] : [])));
    fake.images[name] = { id: `sha256:built-${++fake.seq}`, digests: [], labels };
    return '';
  }
  if (a0 === 'images') {
    const [, key, value] = /^label=([^=]+)=(.*)$/.exec(args[args.indexOf('--filter') + 1]) ?? [];
    return Object.entries(fake.images).filter(([, img]) => key !== undefined && img.labels?.[key] === value).map(([n]) => n).join('\n');
  }
  if (a0 === 'rmi') {
    const name = args[args.length - 1];
    const img = fake.images[name];
    if (!img) throw fail(`Error response from daemon: No such image: ${name}`);
    const user = Object.entries(fake.containers).find(([, c]) => c.imageId === img.id);
    const names = Object.values(fake.images).filter(i => i.id === img.id).length;
    if (user && names === 1) throw fail(`Error response from daemon: conflict: unable to remove repository reference "${name}" (must force) - container ${user[0]} is using its referenced image`);
    delete fake.images[name];
    return '';
  }
  if (a0 === 'ps') {
    const project = args.map(a => /com\.docker\.compose\.project=(.+)$/.exec(a)?.[1]).find(Boolean);
    const service = args.map(a => /com\.docker\.compose\.service=(.+)$/.exec(a)?.[1]).find(Boolean);
    const all = args.includes('-a');
    const rows = Object.entries(fake.containers).filter(([, c]) => (!project || c.project === project) && (!service || c.service === service) && (all || c.state === 'running'));
    if (args.includes('-q')) return rows.map(([n]) => `${n}-id`).join('\n');
    const format = args[args.indexOf('--format') + 1] ?? '';
    if (format.includes('\t')) return rows.map(([n, c]) => [n, c.state, 'Up', c.service].join('\t')).join('\n');
    if (format.includes('|')) return rows.map(([n, c]) => `${n}|${c.service}|${c.image}`).join('\n');
    return rows.map(([n]) => n).join('\n');
  }
  if (a0 === 'container' && a1 === 'inspect') {
    const name = args[args.length - 1];
    const c = fake.containers[name];
    if (!c) throw fail(`Error: No such container: ${name}`);
    const format = args[args.indexOf('-f') + 1];
    if (format === '{{.Image}}') return c.imageId;
    if (format === '{{.State.Status}}') return c.state;
    if (format.includes('com.docker.compose.service')) return c.service;
    const label = /^\{\{index \.Config\.Labels "([^"]+)"\}\}$/.exec(format)?.[1];
    if (label) return String({ ...imageOf(c.image)?.labels, ...JSON.parse(c.def).labels }[label] ?? '');
    if (format === '{{json .HostConfig.PortBindings}}') return portBindings(JSON.parse(c.def).ports);
    return '';
  }
  if (a0 === 'inspect' && args.includes('{{.State.Running}}')) {
    const c = fake.containers[args[args.length - 1]];
    if (!c) throw fail('Error: No such object');
    return c.state === 'running' ? 'true' : 'false';
  }
  if (a0 === 'inspect' && args.includes('{{.State.Running}} {{.State.Restarting}}')) {
    const c = fake.containers[args[args.length - 1]];
    if (!c) throw fail('Error: No such object');
    return c.state === 'running' ? 'true false' : 'false false';
  }
  if (a0 === 'image' && a1 === 'inspect') {
    const ref = args[args.length - 1];
    const img = imageOf(ref);
    if (!img) throw fail(`Error: No such image: ${ref}`);
    if (args.includes('{{json .RepoDigests}}')) return JSON.stringify(img.digests);
    return '[]';
  }
  if (a0 === 'volume' && a1 === 'inspect') throw fail(`Error: No such volume: ${args[args.length - 1]}`);
  if (a0 === 'pull') {
    const tag = args[args.length - 1];
    if (fake.offline) throw fail(`Error response from daemon: Get "https://registry-1.docker.io/v2/": dial tcp: lookup registry-1.docker.io: no such host`);
    if (/@sha256:/.test(tag)) {
      const img = imageOf(tag) ?? fake.registry[tag];
      if (!img) throw fail(`Error response from daemon: manifest for ${tag} not found: manifest unknown`);
      nameByDigest(tag, img);
      return args.includes('-q') ? tag : '';
    }
    if (fake.pullTo) {
      const old = fake.images[tag];
      fake.images[tag] = fake.pullTo;
      if (fake.containerd && old && old.id !== fake.pullTo.id) {
        const build = sameBuild(old);
        const kept = new Set(build.flatMap(i => i.named ?? []));
        for (const i of build) i.digests = i.digests.filter(d => kept.has(d));
      }
    } else if (!fake.images[tag]) throw fail(`Error: pull access denied for ${tag}`);
    return '';
  }
  if (a0 === 'run' && args.includes('--version')) {
    const ref = args[args.indexOf('--version') - 1];
    const img = imageOf(ref);
    if (!img && fake.containerd) throw Object.assign(fail(`docker: Error response from daemon: No such image: ${ref}`), { code: 125 });
    const entry = args[args.indexOf('--entrypoint') + 1];
    const v = (img && fake.versions[img.id]) || (entry === 'mongod' ? '7.0.0' : entry === 'mariadbd' ? '11.0.0' : '16.0');
    if (entry === 'mongod') return `db version v${v}\nBuild Info: {}`;
    if (entry === 'mariadbd') return `mariadbd  Ver ${v}-MariaDB-ubu2404 for debian-linux-gnu on x86_64`;
    return `postgres (PostgreSQL) ${v}`;
  }
  if (a0 === 'exec' && (args.includes('pg_isready') || args.includes('mongosh') || args.includes('mariadb-admin'))) {
    const name = args[1];
    const c = fake.containers[name];
    if (c?.state !== 'running' || fake.unready.includes(name) || fake.unready.includes(c.imageId)) throw fail('no response');
    return '';
  }
  return '';
}

function argvOf(file: string, args: string[]): string[] | null {
  return file === 'docker' ? args : null;
}

function fromShell(cmd: string): string[] | null {
  const t = tokens(cmd);
  return t[0] === 'docker' ? t.slice(1) : null;
}

export function childProcessMock(real: typeof import('child_process')): Record<string, unknown> {
  const { EventEmitter } = require('events') as typeof import('events');
  const { PassThrough } = require('stream') as typeof import('stream');
  const run = (argv: string[] | null, cmd = 'docker', args: string[] = argv ?? [], stdin = ''): { out: string; err: Error | null } => {
    const hooked = fake.extra?.(cmd, args, stdin);
    if (hooked) return { out: hooked.out, err: hooked.code ? Object.assign(new Error(hooked.err), { stderr: hooked.err, code: hooked.code }) : null };
    if (!argv) return { out: '', err: null };
    try {
      return { out: answer(argv), err: null };
    } catch (e) {
      return { out: '', err: e as Error };
    }
  };
  const execFile: any = (file: string, args: string[], opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    const r = run(argvOf(file, args), file, args);
    setImmediate(() => done?.(r.err, r.out, r.err ? (r.err as any).stderr : ''));
    return new EventEmitter();
  };
  execFile[util.promisify.custom] = (file: string, args: string[]) => {
    const r = run(argvOf(file, args), file, args);
    return r.err ? Promise.reject(r.err) : Promise.resolve({ stdout: r.out, stderr: '' });
  };
  const exec: any = (cmd: string, opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    const r = run(fromShell(cmd));
    setImmediate(() => done?.(r.err, r.out, r.err ? (r.err as any).stderr : ''));
    return new EventEmitter();
  };
  exec[util.promisify.custom] = (cmd: string) => {
    const r = run(fromShell(cmd));
    return r.err ? Promise.reject(r.err) : Promise.resolve({ stdout: r.out, stderr: '' });
  };
  const execFileSync = (file: string, args: string[]) => {
    const r = run(argvOf(file, args), file, args);
    if (r.err) throw r.err;
    return r.out;
  };
  const execSync = (cmd: string) => {
    const r = run(fromShell(cmd));
    if (r.err) throw r.err;
    return r.out;
  };
  const spawn = (file: string, args: string[]) => {
    const child: any = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => true;
    child.killed = false;
    let stdin = '';
    child.stdin.on('data', (b: Buffer) => { stdin += String(b); });
    setTimeout(() => {
      const r = run(argvOf(file, args), file, args, stdin);
      child.stdout.end(r.out);
      child.stderr.end(r.err ? `${(r.err as any).stderr}\n` : '');
      setImmediate(() => child.emit('close', r.err ? 1 : 0));
    }, 2);
    return child;
  };
  const mod = { ...real, exec, execFile, execFileSync, execSync, spawn };
  return { ...mod, default: mod };
}

/** The docker calls of one kind made since `from`, with the compose file and project left out. */
export function composeCalls(from: number, sub: string): string[] {
  return fake.calls.slice(from).filter(c => c.startsWith('compose ')).map(c => c.replace(/^compose (-[fp] \S+ )*/, '')).filter(c => c.startsWith(`${sub} `) || c === sub);
}
