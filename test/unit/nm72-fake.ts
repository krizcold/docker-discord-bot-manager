// NM72's docker: one fake behind child_process that keeps containers and images, answers compose up, rm, down and
// stop by their arguments as docker compose does, and records every docker call. dockerClient and casaos/api run real.
import * as nodeFs from 'fs';
import * as util from 'util';
import YAML from 'yaml';

export const DIGEST_D = 'd'.repeat(64);
export const DIGEST_E = 'e'.repeat(64);

type Container = { project: string; service: string; image: string; imageId: string; state: 'running' | 'exited' | 'restarting'; created: number; def: string; anon?: number; healthy?: boolean; exitCode?: number; /** Restarts by docker's restart policy since the last start by hand. */ restarts?: number; /** The `starts` of its last start. */ startedAt?: number };
/** `named`: the digest references a pull by digest gave a name of their own (containerd keeps those across a tag move). */
type Image = { id: string; digests: string[]; named?: string[]; labels?: Record<string, string> };

export const fake = {
  calls: [] as string[],
  /** The time limit given to each execFile with a callback and to each promisified exec, in order. */
  limits: [] as Array<{ call: string; timeout?: number }>,
  containers: {} as Record<string, Container>,
  images: {} as Record<string, Image>,
  versions: {} as Record<string, string>,
  pullTo: null as Image | null,
  unready: [] as string[],
  upFail: null as RegExp | null,
  seq: 0,
  /** Counts the starts of containers, which docker's StartedAt tells apart. */
  starts: 0,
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
  /** Called when a `compose up` arrives, before it does or refuses anything. */
  onUp: null as null | (() => void),
  /** The docker subcommands the daemon does not answer. */
  silent: [] as string[],
  /** Services with a healthcheck: a container that starts is healthy only once compose waited for it, or never. */
  health: {} as Record<string, 'late' | 'never'>,
  /** Services whose container ends by itself with this exit code; it still runs until compose waits for its end. */
  oneShot: {} as Record<string, number>,
  /** Every container start, in order. */
  started: [] as string[],
  /** Starts that came before a depends_on condition was met; such a container exits at once. */
  early: [] as string[],
  extra: null as null | ((cmd: string, args: string[], stdin: string) => { code: number; out: string; err: string } | undefined),
};

export function resetFake(): void {
  Object.assign(fake, { calls: [], limits: [], containers: {}, images: {}, versions: {}, pullTo: null, unready: [], upFail: null, seq: 0, starts: 0, extra: null, containerd: false, registry: {}, offline: false, imageStore: false, buildFail: null, onBuild: null, onUp: null, silent: [], health: {}, oneShot: {}, started: [], early: [] });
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

/** The service whose namespace this one joins. */
function namespaceOf(svc: any): string | undefined {
  return ['network_mode', 'ipc', 'pid'].map(k => /^service:(.+)$/.exec(String(svc?.[k] ?? ''))?.[1]).find(Boolean);
}

/** What compose starts before this service, with the condition each has to meet; an implied dependency only has to run. */
function dependenciesOf(svc: any): Record<string, { condition: string; required: boolean }> {
  const out: Record<string, { condition: string; required: boolean }> = {};
  const add = (name: string, condition = 'service_started', required = true) => { out[name] ??= { condition, required }; };
  const deps = svc?.depends_on;
  if (Array.isArray(deps)) for (const d of deps) add(d);
  else for (const [d, v] of Object.entries<any>(deps ?? {})) add(d, v?.condition, v?.required !== false);
  const joined = namespaceOf(svc);
  if (joined) add(joined);
  for (const l of [...(svc?.links ?? []), ...(svc?.volumes_from ?? [])]) add(String(l).split(':')[0]);
  return out;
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
  const doc = YAML.parse(nodeFs.readFileSync(file, 'utf-8').replace(/\$\{\w+:-([^{}]*)\}/g, '$1')) ?? {};
  const services: Record<string, any> = doc.services ?? {};
  const nameOf = (s: string) => services[s]?.container_name ?? `${project}-${s}-1`;
  const mine = () => Object.entries(fake.containers).filter(([, c]) => c.project === project);
  const list: string[] = [];
  /** Compose's wait for one condition; a service the call leaves out (--no-deps) is not waited for. */
  const waitFor = (dep: string, condition: string) => {
    const c = fake.containers[nameOf(dep)];
    if (condition === 'service_healthy') {
      if (c.state !== 'running') throw fail(`dependency failed to start: container ${nameOf(dep)} exited (${c.exitCode ?? 0})`);
      if (!(dep in fake.health)) throw fail(`dependency failed to start: container ${nameOf(dep)} has no healthcheck configured`);
      if (fake.health[dep] === 'never') throw fail(`dependency failed to start: container ${nameOf(dep)} is unhealthy`);
      c.healthy = true;
    } else if (condition === 'service_completed_successfully') {
      if (!(dep in fake.oneShot)) throw fail(`the wait for ${dep} to complete never ends`);
      Object.assign(c, { state: 'exited', exitCode: fake.oneShot[dep] });
      if (c.exitCode !== 0) throw fail(`service "${dep}" didn't complete successfully: exit ${c.exitCode}`);
    }
  };
  const met = (dep: string, condition: string) => {
    const c = fake.containers[nameOf(dep)];
    if (condition === 'service_healthy') return c?.state === 'running' && c.healthy === true;
    if (condition === 'service_completed_successfully') return c?.state === 'exited' && c.exitCode === 0;
    return c?.state === 'running' || c?.exitCode !== undefined;
  };
  const start = (s: string) => {
    const c = fake.containers[nameOf(s)];
    const deps = Object.entries(dependenciesOf(services[s]));
    for (const [dep, { condition, required }] of deps) {
      if (!list.includes(dep)) continue;
      try { waitFor(dep, condition); } catch (e) { if (required) throw e; }
    }
    if (c.state === 'running') return;
    const joined = namespaceOf(services[s]);
    if (joined && fake.containers[nameOf(joined)]?.state !== 'running') throw fail('Error response from daemon: cannot join network namespace of a non running container');
    const unmet = deps.filter(([dep, d]) => d.required && !met(dep, d.condition)).map(([dep, d]) => `${s} before ${dep}: ${d.condition}`);
    fake.started.push(s);
    fake.early.push(...unmet);
    // Docker does not start one that its policy restarts right now, so that one keeps its count.
    if (c.state === 'exited') c.restarts = 0;
    Object.assign(c, { startedAt: ++fake.starts, state: unmet.length > 0 ? 'exited' : 'running', healthy: undefined, exitCode: unmet.length > 0 ? 1 : undefined });
  };
  if (sub === 'config') return JSON.stringify(doc);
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
  if (sub === 'pull') {
    const policy = flags.includes('--policy') ? rest[rest.indexOf('--policy') + 1] : undefined;
    for (const s of named.filter(n => n !== policy || services[n])) {
      const image = services[s]?.image;
      const own = policy ?? services[s]?.pull_policy;
      if (!image || own === 'never' || own === 'build') continue;
      // Compose's exception: a latest tag, named or implied, is pulled under this policy though the image is here.
      const latest = /:latest$/.test(image) || !/[:@]/.test(image.slice(image.lastIndexOf('/') + 1));
      if ((own === 'missing' || own === 'if_not_present') && imageOf(image) && !latest) continue;
      const served = fake.offline ? undefined : fake.registry[image];
      if (!served && !fake.imageStore) continue;
      if (!served) throw fail(`Error response from daemon: failed to resolve reference "${image}": not found`);
      fake.images[image] = served;
    }
    return '';
  }
  if (sub !== 'up') return '';
  fake.onUp?.();
  if (fake.upFail && fake.upFail.test(args.join(' '))) throw fail('compose up failed');
  const noDeps = flags.includes('--no-deps');
  const renew = flags.includes('--renew-anon-volumes');
  if (flags.includes('--no-recreate') && (renew || flags.includes('--force-recreate'))) throw fail(`--no-recreate and ${renew ? '--renew-anon-volumes' : '--force-recreate'} are incompatible`);
  const targeted = named.length > 0 ? named : Object.keys(services);
  const visited = new Set<string>();
  const visit = (s: string) => {
    if (visited.has(s)) return;
    visited.add(s);
    for (const dep of Object.keys(dependenciesOf(services[s]))) if (!noDeps || targeted.includes(dep)) visit(dep);
    list.push(s);
  };
  targeted.forEach(visit);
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
    if (joined && !fake.containers[nameOf(joined)]) throw fail(`cannot share network namespace with service ${joined}: container missing`);
    const make = () => {
      let img = imageOf(image);
      if (!img && fake.containerd && /@sha256:/.test(image)) {
        const served = fake.offline ? undefined : fake.registry[image];
        if (!served) throw fail(`Error response from daemon: failed to resolve reference "${image}": No such image`);
        img = served;
        nameByDigest(image, served);
      }
      fake.containers[name] = { project, service: s, image, imageId: img?.id ?? `sha256:${image}`, state: 'exited', created: ++fake.seq, def, anon: have && !renew ? have.anon : fake.seq };
    };
    if (!have) make();
    else if (flags.includes('--no-recreate')) continue;
    // The flag recreates the services the call names even when nothing changed; a dependency only when it changed.
    else if ((flags.includes('--force-recreate') || renew) && targeted.includes(s)) make();
    else if (have.def !== def || have.service !== s || have.imageId !== (imageOf(image)?.id ?? `sha256:${image}`)) make();
  }
  if (!flags.includes('--no-start')) for (const s of list) start(s);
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
    const rows = Object.entries(fake.containers).filter(([, c]) => (!project || c.project === project) && (!service || c.service === service) && (all || c.state !== 'exited'));
    if (args.includes('-q')) return rows.map(([n, c]) => `${n}-id${c.created}`).join('\n');
    const format = args[args.indexOf('--format') + 1] ?? '';
    if (format.includes('\t')) return rows.map(([n, c]) => [n, c.state, 'Up', c.service].join('\t')).join('\n');
    if (format.startsWith('{{.Names}}|{{.State}}|{{.Status}}')) return rows.map(([n, c]) => [n, c.state, c.state === 'running' ? 'Up 2 seconds' : `${c.state === 'restarting' ? 'Restarting' : 'Exited'} (${c.exitCode ?? 0}) 2 seconds ago`, ...(format.includes('com.docker.compose.service') ? [c.service] : [])].join('|')).join('\n');
    if (format === '{{.ID}}|{{.Names}}') return rows.map(([n, c]) => `${n}-id${c.created}|${n}`).join('\n');
    if (format.includes('|')) return rows.map(([n, c]) => `${n}|${c.service}|${c.image}`).join('\n');
    return rows.map(([n]) => n).join('\n');
  }
  if (a0 === 'container' && a1 === 'inspect') {
    const given = args[args.length - 1];
    const name = fake.containers[given] ? given : given.replace(/-id\d*$/, '');
    const c = fake.containers[name];
    if (!c) throw fail(`Error: No such container: ${name}`);
    const format = args[args.indexOf('-f') + 1];
    if (format === '{{.Image}}') return c.imageId;
    if (format === '{{.State.Status}}') return c.state;
    if (format.includes('com.docker.compose.service')) return c.service;
    if (format === '{{.State.Restarting}} {{.State.Running}} {{.RestartCount}} {{.State.StartedAt}}') return `${c.state === 'restarting'} ${c.state !== 'exited'} ${c.restarts ?? 0} ${new Date(Date.UTC(2026, 0, 1) + (c.startedAt ?? 0) * 1000).toISOString()}`;
    const label = /^\{\{index \.Config\.Labels "([^"]+)"\}\}$/.exec(format)?.[1];
    if (label) return String({ ...imageOf(c.image)?.labels, ...JSON.parse(c.def).labels }[label] ?? '');
    if (format === '{{json .HostConfig.PortBindings}}') return portBindings(JSON.parse(c.def).ports);
    return '';
  }
  if (a0 === 'inspect' && args.includes('{{.Name}}|{{.RestartCount}}|{{.State.StartedAt}}')) return args.slice(3).map(n => `/${n}|0|${fake.containers[n]?.created}`).join('\n');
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
    const label = args.map(a => /^\{\{index \.Config\.Labels "([^"]+)"\}\}$/.exec(a)?.[1]).find(Boolean);
    if (label) return img.labels?.[label] ?? '';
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
    fake.limits.push({ call: args.join(' '), timeout: typeof opts === 'function' ? undefined : opts?.timeout });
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
  exec[util.promisify.custom] = (cmd: string, opts?: { timeout?: number }) => {
    const argv = fromShell(cmd);
    fake.limits.push({ call: argv?.join(' ') ?? cmd, timeout: opts?.timeout });
    const r = run(argv);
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
