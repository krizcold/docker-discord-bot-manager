/**
 * PCS Processing Pipeline
 *
 * All compose modifications happen on a single parsed YAML object to avoid
 * corruption from multiple parse/stringify cycles.
 */

import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomBytes } from 'crypto';
import { exec } from 'child_process';
import { promisify } from 'util';
import { parseDocument, stringify } from 'yaml';
import { capServiceLogs, cappedLogging } from './logCaps';
import { BotConfig, DeploymentMode } from '../types';
import { buildStatusPageService } from './statusPage';
import { findConfigTemplate } from '../config/configTemplates';
import { isCasaOSAvailable } from '../casaos/detector';
import { DEV_GATE_HEADER, DevSiteRoute } from '../instance/devSite';
import { writeFileKeepingOwner } from '../config/storeFile';

const execAsync = promisify(exec);

// ─── Environment Helpers ───────────────────────────────────────────────────

interface PCSEnvironment {
  PUID: string;
  PGID: string;
  TZ: string;
  DATA_ROOT: string;
  REF_NET: string;
  REF_DOMAIN: string;
  REF_SCHEME: string;
  REF_PORT: string;
  REF_SEPARATOR: string;
  APP_DOMAIN: string;
  APP_PUBLIC_IP_DASH: string;
}

export function getPCSEnvironment(): PCSEnvironment {
  const env = process.env;
  return {
    PUID: env.PUID || '1000',
    PGID: env.PGID || '1000',
    TZ: env.TZ || 'UTC',
    DATA_ROOT: env.DATA_ROOT || '/DATA',
    REF_NET: env.REF_NET || 'pcs',
    REF_DOMAIN: env.REF_DOMAIN || 'localhost',
    REF_SCHEME: env.REF_SCHEME || 'http',
    REF_PORT: env.REF_PORT || '80',
    REF_SEPARATOR: env.REF_SEPARATOR || '-',
    APP_DOMAIN: env.APP_DOMAIN || '',
    APP_PUBLIC_IP_DASH: env.APP_PUBLIC_IP_DASH || '',
  };
}

/**
 * The network every managed sidecar joins alongside its own compose default,
 * so container names resolve between compose projects and from the manager.
 */
export function sharedNetworkName(mode: DeploymentMode | undefined): string {
  return (mode ?? 'casaos') === 'docker' ? 'dbm_internal' : getPCSEnvironment().REF_NET;
}

// ─── Internal Helpers ──────────────────────────────────────────────────────

// Service names that are backing infrastructure, never the web tile.
const INFRA_SERVICE_NAMES = new Set([
  'mysql', 'mariadb', 'postgres', 'postgresql', 'db', 'database', 'redis',
  'mongo', 'mongodb', 'lavalink', 'migrate', 'migration', 'migrations',
  'adminer', 'phpmyadmin', 'meilisearch', 'rabbitmq', 'memcached', 'elasticsearch',
]);

// Ports a browser-facing web UI typically listens on.
const WEB_PORT_RE = /(^|[^0-9])(80|443|3000|3300|4000|5000|5173|8000|8080|8443)([^0-9]|$)/;

function isInfraServiceName(name: string): boolean {
  return INFRA_SERVICE_NAMES.has(name.toLowerCase());
}

function serviceHasWebPort(service: Record<string, unknown> | undefined): boolean {
  if (!service) return false;
  const flat = (v: unknown): string[] =>
    Array.isArray(v) ? v.map((x) => (x && typeof x === 'object') ? JSON.stringify(x) : String(x)) : [];
  const blob = [...flat(service.ports), ...flat(service.expose)].join(' ');
  return WEB_PORT_RE.test(blob);
}

/**
 * The web-facing service: x-casaos.main if set, else (for a multi-service compose)
 * the first non-infra service exposing a web port, else the first non-infra
 * service, else the first service. Used for the CasaOS tile, Caddy, hostname,
 * webui_port and the status-page decision. Kept separate from the env-injection
 * target so a reverse-proxy/dashboard service is not treated as the bot.
 */
function getMainServiceName(compose: Record<string, unknown>): string | null {
  const services = compose.services as Record<string, Record<string, unknown>> | undefined;
  const xcasaos = compose['x-casaos'] as Record<string, unknown> | undefined;
  if (xcasaos?.main && typeof xcasaos.main === 'string' && services?.[xcasaos.main]) {
    return xcasaos.main;
  }
  if (!services) return null;
  const keys = Object.keys(services);
  if (keys.length <= 1) return keys[0] || null;
  const nonInfra = keys.filter((k) => !isInfraServiceName(k));
  for (const k of nonInfra) {
    if (serviceHasWebPort(services[k])) return k;
  }
  return nonInfra[0] || keys[0];
}

/**
 * The app service that receives the bot's env vars: x-casaos.build if set, else
 * the first non-infra service, else the first service. Decoupled from the
 * web-facing main service.
 */
export function getAppServiceName(compose: Record<string, unknown>): string | null {
  const services = compose.services as Record<string, Record<string, unknown>> | undefined;
  const xcasaos = compose['x-casaos'] as Record<string, unknown> | undefined;
  if (xcasaos?.build && typeof xcasaos.build === 'string' && services?.[xcasaos.build]) {
    return xcasaos.build;
  }
  if (!services) return null;
  const keys = Object.keys(services);
  const nonInfra = keys.filter((k) => !isInfraServiceName(k));
  return nonInfra[0] || keys[0] || null;
}

/**
 * Check if PUID is already present in an environment section (array or object).
 */
function hasPUIDInEnv(env: unknown): boolean {
  if (Array.isArray(env)) {
    return env.some(
      (entry: unknown) => typeof entry === 'string' && /^PUID=/i.test(entry)
    );
  }
  if (env && typeof env === 'object') {
    return Object.keys(env as Record<string, unknown>).some(
      (key) => key.toUpperCase() === 'PUID'
    );
  }
  return false;
}

/**
 * Extract the compose name field from YAML content string.
 */
export function extractAppName(composeContent: string): string | null {
  try {
    const doc = parseDocument(composeContent);
    const compose = doc.toJSON() as Record<string, unknown>;
    if (compose.name && typeof compose.name === 'string') {
      return compose.name;
    }
  } catch {
    // Fall through
  }
  return null;
}

// ─── Single-Pass Compose Processing ────────────────────────────────────────

/**
 * Process a compose file for CasaOS deployment in a SINGLE parse/stringify cycle.
 * Single-pass approach: parse once, modify object, stringify once.
 *
 * Input: compose content string with variables ALREADY substituted.
 * Applies all modifications on the parsed YAML object:
 *   - Ensure name: field
 *   - Remove version: field
 *   - cpu_shares injection (50 default, 10 for infra services)
 *   - Add Bot Manager labels to all services
 *   - Add x-casaos metadata if missing
 *   - Ports → expose conversion
 *   - Hostname on main service
 *   - Caddy reverse proxy labels on main service (when web port detected)
 *   - Icon label on main service
 *   - is_uncontrolled: false, store_app_id
 *   - Volume /DATA path substitution
 *   - REF_NET network on main service (with name: pcs)
 *   - PUID/PGID/TZ env var injection
 *   - webui_port and index in x-casaos (when web port detected)
 */
/**
 * Map a bind-mount host path to the platform's per-app data dir. `/DATA` prefixes
 * become DATA_ROOT; relative paths (`./x`, `../x`) become
 * <DATA_ROOT>/AppData/<app>/x. Named volumes and other absolute paths are left
 * untouched.
 */
function rewriteBindSource(source: string, appData: string, dataRoot: string): string {
  if (source === '/DATA' || source.startsWith('/DATA/')) return dataRoot + source.slice(5);
  if (source.startsWith('./') || source.startsWith('../')) {
    const rel = source.replace(/^(\.\.?\/)+/, '').replace(/\/+$/, '');
    return rel ? `${appData}/${rel}` : appData;
  }
  return source;
}

/**
 * Rewrite the host-path field of a short-form volume string `SRC:DEST[:MODE]`.
 * Only the source (first field) is a host path; named volumes (no `/` or `.`
 * prefix) are left untouched.
 */
function rewriteVolumeString(volume: string, appData: string, dataRoot: string): string {
  const source = splitDockerVolume(volume)?.source;
  if (!source) return volume;
  if (!source.startsWith('/') && !source.startsWith('.')) return volume;
  return rewriteBindSource(source, appData, dataRoot) + volume.slice(source.length);
}

/** A compose label wins over an image's label of the same key, and dbm.* labels are the manager's own. */
function dropManagerLabels(labels: Record<string, string>): void {
  for (const key of Object.keys(labels)) if (key.startsWith('dbm.')) delete labels[key];
}

/**
 * True when a volume binds the bare build-context root (`.` or `./`) - the dev
 * live-reload overlay pattern `.:/app`. For a locally-built service the image
 * already contains this source (`COPY . .`), and the manager deploys from AppData
 * where `.` does NOT resolve to the repo, so the mount would overlay an empty tree
 * and hide the baked-in code. Such mounts are dropped for built services.
 */
function isBuildContextOverlay(volume: unknown): boolean {
  let source: string | undefined;
  if (typeof volume === 'string') {
    source = splitDockerVolume(volume)?.source;
    if (!source) return false;
  } else if (volume && typeof volume === 'object') {
    const vol = volume as Record<string, unknown>;
    if (vol.type === 'volume') return false;
    if (typeof vol.source === 'string') source = vol.source;
  }
  if (source === undefined) return false;
  return source.trim().replace(/\/+$/, '') === '.';
}

export function processComposeForCasaOS(
  composeContent: string,
  appName: string,
  bot: BotConfig,
  opts: { mode?: DeploymentMode; hostBotDir?: string; scopedContainerNames?: ReadonlySet<string> } = {}
): { content: string; sidecarInjected: boolean; droppedGatewayBinds?: string[]; networkNotes?: string[] } {
  if ((opts.mode ?? 'casaos') === 'docker') {
    return processComposeForDocker(composeContent, appName, bot, opts.hostBotDir, opts.scopedContainerNames);
  }
  const pcs = getPCSEnvironment();
  const doc = parseDocument(composeContent);
  const compose = doc.toJSON() as Record<string, unknown>;

  // ── Ensure name field ──
  delete compose.version;
  scopeContainerNames(compose, appName, opts.scopedContainerNames);
  if (!compose.name) compose.name = appName;

  const services = compose.services as Record<string, Record<string, unknown>> | undefined;
  if (!services) {
    return { content: stringify(compose, { lineWidth: 0 }), sidecarInjected: false };
  }

  let mainServiceName = getMainServiceName(compose);

  // ── Status-page sidecar ──
  // Bots with no web port get an nginx tile so CasaOS has something to "Open".
  // Injected before the per-service pass so it inherits Caddy labels, webui_port,
  // network, and PUID/TZ handling as the new main service.
  let sidecarInjected = false;
  const mainSvcForPort = mainServiceName ? services[mainServiceName] : undefined;
  const xcEarly = compose['x-casaos'] as Record<string, unknown> | undefined;
  const mainHasPort =
    (Array.isArray(mainSvcForPort?.ports) && (mainSvcForPort!.ports as unknown[]).length > 0) ||
    (Array.isArray(mainSvcForPort?.expose) && (mainSvcForPort!.expose as unknown[]).length > 0);
  if (!(xcEarly?.webui_port !== undefined || mainHasPort)) {
    services['status-page'] = buildStatusPageService(appName, bot.id);
    if (!compose['x-casaos']) compose['x-casaos'] = {};
    (compose['x-casaos'] as Record<string, unknown>).main = 'status-page';
    mainServiceName = 'status-page';
    sidecarInjected = true;
  }

  if (mainServiceName) yieldAppContainerName(services, mainServiceName, appName);

  // Known infrastructure service names that get low cpu_shares (10)
  const infraServiceNames = new Set(['redis', 'postgres', 'db', 'mongo', 'mongodb', 'mariadb', 'mysql', 'lavalink']);

  // ── Per-service modifications ──
  for (const [serviceName, service] of Object.entries(services)) {

    // Activate all compose profiles: strip the key so every service runs
    // unconditionally (survives CasaOS re-deploys, unlike a --profile flag)
    if (service.profiles !== undefined) {
      delete service.profiles;
    }

    // cpu_shares: mandatory on all services (50 default, 10 for infra)
    if (service.cpu_shares === undefined) {
      service.cpu_shares = infraServiceNames.has(serviceName) ? 10 : 50;
    }

    // Bot Manager labels. List-form labels (labels: ["k=v"]) are normalized
    // to map form first, like the docker path does: skipping them would
    // deploy the container without the bot-id marker, and the delete
    // remnants gate would then be blind to it.
    if (!service.labels || Array.isArray(service.labels)) {
      const asMap: Record<string, string> = {};
      for (const l of (Array.isArray(service.labels) ? service.labels : []) as unknown[]) {
        if (typeof l !== 'string') continue;
        const eq = l.indexOf('=');
        if (eq > 0) asMap[l.slice(0, eq)] = l.slice(eq + 1);
      }
      service.labels = asMap;
    }
    {
      const labels = service.labels as Record<string, string>;
      dropManagerLabels(labels);
      labels['managed-by'] = 'discord-bot-manager';
      labels['bot-id'] = bot.id;
      labels['bot-name'] = composeEnvValue(bot.displayName);
    }

    // Ports → expose conversion
    if (service.ports && Array.isArray(service.ports)) {
      const exposedPorts: string[] = [];
      for (const portMapping of service.ports) {
        if (typeof portMapping === 'string') {
          const parts = portMapping.split(':');
          let containerPort = parts.length > 1 ? parts[parts.length - 1] : parts[0];
          containerPort = containerPort.split('/')[0];
          if (containerPort && !exposedPorts.includes(containerPort)) {
            exposedPorts.push(containerPort);
          }
        } else if (typeof portMapping === 'object' && portMapping !== null) {
          const obj = portMapping as Record<string, unknown>;
          if (obj.target !== undefined) {
            const containerPort = String(obj.target);
            if (!exposedPorts.includes(containerPort)) {
              exposedPorts.push(containerPort);
            }
          }
        }
      }
      if (exposedPorts.length > 0) {
        service.expose = exposedPorts;
      }
      delete service.ports;
    }

    // Hostname + container name on main service. The container name must equal the
    // app's subdomain label: the platform routes <appName>-<APP_DOMAIN> by container
    // name, and AppShield gateways validate the caller against it too.
    if (serviceName === mainServiceName) {
      service.hostname = appName;
      service.container_name = appName;
    }

    // Caddy reverse proxy labels on main service (only when web port detected)
    if (serviceName === mainServiceName) {
      const xcMeta = compose['x-casaos'] as Record<string, unknown> | undefined;
      let webPort: string | null = null;

      // Priority: x-casaos.webui_port > first expose entry > skip
      if (xcMeta?.webui_port !== undefined) {
        webPort = String(xcMeta.webui_port);
      } else if (service.expose && Array.isArray(service.expose) && service.expose.length > 0) {
        webPort = String(service.expose[0]);
      }

      if (webPort && pcs.APP_DOMAIN) {
        if (typeof service.labels === 'object' && !Array.isArray(service.labels)) {
          const labels = service.labels as Record<string, string>;
          // Gateway-routed domain (custom CA)
          labels['caddy_0'] = composeEnvValue(`${appName}-${pcs.APP_DOMAIN}`);
          labels['caddy_0.import'] = 'gateway_tls';
          labels['caddy_0.reverse_proxy'] = `{{upstreams ${webPort}}}`;
          // nip.io direct access (custom CA)
          if (pcs.APP_PUBLIC_IP_DASH) {
            labels['caddy_1'] = composeEnvValue(`${appName}-${pcs.APP_PUBLIC_IP_DASH}.nip.io`);
            labels['caddy_1.import'] = 'gateway_tls';
            labels['caddy_1.reverse_proxy'] = `{{upstreams ${webPort}}}`;
            // sslip.io direct access (Let's Encrypt, no gateway_tls)
            labels['caddy_2'] = composeEnvValue(`${appName}-${pcs.APP_PUBLIC_IP_DASH}.sslip.io`);
            labels['caddy_2.reverse_proxy'] = `{{upstreams ${webPort}}}`;
          }
        }
      }
    }

    // Icon label on main service
    if (serviceName === mainServiceName) {
      const xcasaos = compose['x-casaos'] as Record<string, unknown> | undefined;
      if (xcasaos?.icon && typeof xcasaos.icon === 'string') {
        if (typeof service.labels === 'object' && !Array.isArray(service.labels)) {
          (service.labels as Record<string, string>).icon = xcasaos.icon;
        }
      }
    }

    // Volume path processing: map /DATA and relative bind sources to the app's
    // AppData dir, so third-party composes that use `./foo` persist under the
    // platform's data location (named volumes and other absolute paths untouched).
    if (service.volumes && Array.isArray(service.volumes)) {
      const appData = `${pcs.DATA_ROOT}/AppData/${appName}`;
      const builtService = service.build !== undefined;
      const kept = (service.volumes as unknown[]).filter(
        volume => !(builtService && isBuildContextOverlay(volume)),
      );
      if (kept.length === 0) {
        delete service.volumes;
      } else {
        service.volumes = kept.map((volume: unknown) => {
          if (typeof volume === 'string') {
            return rewriteVolumeString(volume, appData, pcs.DATA_ROOT);
          }
          if (volume && typeof volume === 'object') {
            const vol = volume as Record<string, unknown>;
            if (typeof vol.source === 'string' && vol.type !== 'volume') {
              vol.source = rewriteBindSource(vol.source, appData, pcs.DATA_ROOT);
            }
          }
          return volume;
        });
        joinAppGroup(service, appData, pcs.PGID);
      }
    }

    // Network injection (main service only)
    if (serviceName === mainServiceName && pcs.REF_NET) {
      if (!service.network_mode || service.network_mode === 'bridge') {
        if (!service.networks) {
          // Keep the project network: without it the service reaches its own
          // db and redis only over the shared network.
          service.networks = service.network_mode ? [] : ['default'];
        }
        if (Array.isArray(service.networks)) {
          if (!service.networks.includes(pcs.REF_NET)) {
            service.networks.push(pcs.REF_NET);
          }
        } else if (typeof service.networks === 'object') {
          const nets = service.networks as Record<string, unknown>;
          if (!(pcs.REF_NET in nets)) {
            nets[pcs.REF_NET] = {};
          }
        }
      }
    }

    // PUID/PGID/TZ environment variable injection
    if (!service.environment) {
      service.environment = {};
    }
    if (!hasPUIDInEnv(service.environment)) {
      if (Array.isArray(service.environment)) {
        service.environment.push(`PUID=${pcs.PUID}`);
        service.environment.push(`PGID=${pcs.PGID}`);
      } else if (typeof service.environment === 'object') {
        const env = service.environment as Record<string, string>;
        env.PUID = pcs.PUID;
        env.PGID = pcs.PGID;
      }
    }
    // TZ injection (if not already set)
    if (Array.isArray(service.environment)) {
      if (!service.environment.some((e: unknown) => typeof e === 'string' && /^TZ=/i.test(e))) {
        service.environment.push(`TZ=${pcs.TZ}`);
      }
    } else if (typeof service.environment === 'object') {
      const env = service.environment as Record<string, string>;
      if (!Object.keys(env).some((k) => k.toUpperCase() === 'TZ')) {
        env.TZ = pcs.TZ;
      }
    }
  }

  // ── Merge bot.envVars into the app service ──
  // User-configured env vars (from wizard/editor) go to the app service (the
  // build target, or the first non-infra service), NOT the web-facing main
  // service, which may be a reverse proxy. A .env file written next to the
  // compose covers services that read env via env_file.
  if (bot.envVars && Object.keys(bot.envVars).length > 0) {
    const targetServiceName = getAppServiceName(compose);

    if (targetServiceName && services[targetServiceName]) {
      const targetService = services[targetServiceName];
      if (!targetService.environment) {
        targetService.environment = {};
      }

      const envVars = bot.envVars;
      if (Array.isArray(targetService.environment)) {
        const envArr = targetService.environment as string[];
        for (const [key, value] of Object.entries(envVars)) {
          const idx = envArr.findIndex((e: string) => e.startsWith(`${key}=`));
          if (idx >= 0) envArr[idx] = `${key}=${composeEnvValue(value)}`;
          else envArr.push(`${key}=${composeEnvValue(value)}`);
        }
      } else if (typeof targetService.environment === 'object') {
        const envObj = targetService.environment as Record<string, string>;
        for (const [key, value] of Object.entries(envVars)) {
          envObj[key] = composeEnvValue(value);
        }
      }
    }
  }

  // ── Compose-level network definition ──
  if (pcs.REF_NET) {
    if (!compose.networks) {
      compose.networks = {};
    }
    const networks = compose.networks as Record<string, unknown>;
    if (!networks[pcs.REF_NET]) {
      networks[pcs.REF_NET] = { name: pcs.REF_NET, external: true };
    } else if (networks[pcs.REF_NET] && typeof networks[pcs.REF_NET] === 'object') {
      const net = networks[pcs.REF_NET] as Record<string, unknown>;
      if (!net.name) {
        net.name = pcs.REF_NET;
      }
    }
  }

  // ── x-casaos metadata ──
  if (!compose['x-casaos']) {
    compose['x-casaos'] = {
      architectures: ['amd64', 'arm64'],
      main: mainServiceName || 'bot',
      author: 'discord-bot-manager',
      developer: 'discord-bot-manager',
      tagline: { en_us: `Discord Bot: ${composeEnvValue(bot.displayName)}` },
      category: 'Utilities',
      description: { en_us: `Managed Discord bot: ${composeEnvValue(bot.displayName)}` },
      title: { en_us: composeEnvValue(bot.displayName) },
    };
  }

  const xcasaos = compose['x-casaos'] as Record<string, unknown>;
  xcasaos.is_uncontrolled = false;
  xcasaos.store_app_id = appName;

  // A repo that ships its own x-casaos block may omit the title, leaving the
  // CasaOS tile with no name. Guarantee a display title and a main service.
  const xcTitle = xcasaos.title as Record<string, unknown> | undefined;
  if (!xcTitle || !xcTitle.en_us) {
    xcasaos.title = { en_us: composeEnvValue(bot.displayName || appName) };
  }
  if (!xcasaos.main) {
    xcasaos.main = mainServiceName || 'bot';
  }

  if (pcs.APP_DOMAIN) {
    xcasaos.hostname = composeEnvValue(`${appName}${pcs.REF_SEPARATOR}${pcs.APP_DOMAIN}`);
  }

  // scheme and port_map for CasaOS web UI routing
  if (pcs.REF_SCHEME && pcs.REF_SCHEME !== 'http') {
    xcasaos.scheme = pcs.REF_SCHEME;
  }
  if (pcs.REF_PORT && pcs.REF_PORT !== '80') {
    xcasaos.port_map = pcs.REF_PORT;
  }

  // webui_port and index: set when main service has a web port
  if (mainServiceName && services[mainServiceName]) {
    const mainSvc = services[mainServiceName];
    let webPort: string | null = null;

    if (xcasaos.webui_port !== undefined) {
      webPort = String(xcasaos.webui_port);
    } else if (mainSvc.expose && Array.isArray(mainSvc.expose) && mainSvc.expose.length > 0) {
      webPort = String(mainSvc.expose[0]);
    }

    if (webPort) {
      xcasaos.webui_port = parseInt(webPort, 10);
      if (!xcasaos.index) {
        xcasaos.index = '/';
      }
    }
  }

  capServiceLogs(services);
  const networkNotes = namespaceNamedNetworks(compose, appName);

  // ── Single stringify ──
  assertUniqueContainerNames(services);
  return { content: stringify(compose, { lineWidth: 0 }), sidecarInjected, networkNotes };
}

/** The shared networks the manager itself puts bots on. */
export function platformNetworkNames(): string[] {
  return [getPCSEnvironment().REF_NET, 'dbm_internal', 'dbm_remote'];
}

/**
 * Give every explicitly named, non-external network the name compose would
 * give it inside this project, so two instances of one compose never join one
 * network where the service names (db, redis) answer for both. Returns one log
 * line per renamed network.
 */
function namespaceNamedNetworks(compose: Record<string, unknown>, appName: string): string[] {
  const notes: string[] = [];
  const nets = compose.networks;
  if (!nets || typeof nets !== 'object' || Array.isArray(nets)) return notes;
  const platform = platformNetworkNames();
  for (const [key, value] of Object.entries(nets as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const net = value as Record<string, unknown>;
    if (net.external || typeof net.name !== 'string') continue;
    if (platform.includes(net.name) || platform.includes(key)) continue;
    const name = `${appName}_${key}`;
    if (net.name === name) continue;
    net.name = name;
    notes.push(`[Compose] Network ${key} -> ${name}`);
  }
  return notes;
}

// ─── Standalone (plain Docker) Compose Processing ──────────────────────────

/** The container port from a single compose `ports`/`expose` entry, or null. */
function containerPortOf(portMapping: unknown): number | null {
  if (typeof portMapping === 'string') {
    const parts = portMapping.split(':');
    const raw = (parts.length > 1 ? parts[parts.length - 1] : parts[0]).split('/')[0];
    const n = parseInt(raw, 10);
    return isNaN(n) ? null : n;
  }
  if (portMapping && typeof portMapping === 'object') {
    const obj = portMapping as Record<string, unknown>;
    if (obj.target !== undefined) {
      const n = parseInt(String(obj.target), 10);
      return isNaN(n) ? null : n;
    }
  }
  return null;
}

/** The host port from a single compose `ports` entry (`H:C`, `IP:H:C`, or
 *  long-form `{published}`), or null when the entry publishes no fixed host port. */
function hostPortOf(portMapping: unknown): number | null {
  if (typeof portMapping === 'string') {
    const parts = portMapping.split('/')[0].split(':');
    if (parts.length < 2) return null;             // "C" - no host port
    const n = parseInt(parts[parts.length - 2], 10);
    return isNaN(n) ? null : n;
  }
  if (portMapping && typeof portMapping === 'object') {
    const obj = portMapping as Record<string, unknown>;
    if (obj.published !== undefined) {
      const n = parseInt(String(obj.published), 10);
      return isNaN(n) ? null : n;
    }
  }
  return null;
}

/**
 * Rewrite a relative bind source to an absolute host path under the bot's host dir,
 * so the daemon (which resolves bind sources as HOST paths) and the manager share
 * the same directory. Named volumes and absolute paths are left untouched.
 */
function rewriteDockerBindSource(source: string, hostBotDir: string, dataRoot: string): string {
  const root = hostBotDir.replace(/\/+$/, '');
  if (source.startsWith('./') || source.startsWith('../')) {
    const rel = source.replace(/^(\.\.?\/)+/, '').replace(/\/+$/, '');
    return rel ? `${root}/${rel}` : root;
  }
  // CasaOS AppData convention (after variable substitution): a bind source under
  // <DATA_ROOT>/AppData/<app>/<rest> is that app's persistent data. In docker mode
  // the app's data dir IS hostBotDir, so drop the <DATA_ROOT>/AppData/<app> prefix
  // and re-root <rest> under hostBotDir. Done by path segment, so it works for any
  // app name and any DATA_ROOT depth (never hardcodes a bot or path).
  const appData = dataRoot.replace(/\/+$/, '') + '/AppData';
  if (source === appData || source.startsWith(appData + '/')) {
    const afterApp = source.slice(appData.length + 1).split('/').slice(1).join('/').replace(/\/+$/, '');
    return afterApp ? `${root}/${afterApp}` : root;
  }
  return source;
}

function rewriteDockerVolume(volume: unknown, hostBotDir: string, dataRoot: string): unknown {
  if (typeof volume === 'string') {
    const src = splitDockerVolume(volume)?.source;
    if (!src) return volume;
    const rewritten = rewriteDockerBindSource(src, hostBotDir, dataRoot);
    if (rewritten === src) return volume;
    return rewritten + volume.slice(src.length);
  }
  if (volume && typeof volume === 'object') {
    const v = volume as Record<string, unknown>;
    if (typeof v.source === 'string' && v.type !== 'volume') {
      v.source = rewriteDockerBindSource(v.source, hostBotDir, dataRoot);
    }
  }
  return volume;
}

/**
 * The main service takes the app name as its container name, so any other
 * service holding it moves to <appName>-<service key>, and a container:<name>
 * reference to it follows.
 */
function yieldAppContainerName(services: Record<string, Record<string, unknown>>, mainName: string, appName: string): void {
  let moved: string | undefined;
  for (const [key, service] of Object.entries(services)) {
    if (key === mainName || !service || typeof service !== 'object' || service.container_name !== appName) continue;
    moved = `${appName}-${key}`;
    service.container_name = moved;
  }
  if (!moved) return;
  const to = moved;
  const follow = (ref: unknown): unknown => {
    if (typeof ref !== 'string') return ref;
    const m = /^container:([^:]+)(:.*)?$/.exec(ref);
    return m && m[1] === appName ? `container:${to}${m[2] ?? ''}` : ref;
  };
  for (const [key, service] of Object.entries(services)) {
    if (key === mainName || !service || typeof service !== 'object') continue;
    for (const field of ['network_mode', 'ipc', 'pid']) {
      if (service[field] !== undefined) service[field] = follow(service[field]);
    }
    if (Array.isArray(service.volumes_from)) service.volumes_from = (service.volumes_from as unknown[]).map(follow);
  }
}

function assertUniqueContainerNames(services: Record<string, Record<string, unknown>>): void {
  const owner = new Map<string, string>();
  for (const [key, service] of Object.entries(services)) {
    const name = service && typeof service === 'object' ? service.container_name : undefined;
    if (typeof name !== 'string' || !name) continue;
    const other = owner.get(name);
    if (other) throw new Error(`Services "${other}" and "${key}" would both get the container name "${name}"; give one of them another container_name in the compose file.`);
    owner.set(name, key);
  }
}

/**
 * A fixed container_name the name substitution did not scope would be shared by
 * every instance of the source and the second one would fail to start. The
 * substitution scopes one that held the compose's top-level name, and reports
 * those names in scoped; they are left alone. So are the app name itself and a
 * name starting with the app name and a hyphen. Every other one is prefixed with
 * the app name (all of them when the caller has no scoped set), and
 * the repo's name stays resolvable as an alias on the project's own networks,
 * which namespaceNamedNetworks keeps per instance; never on an external or
 * platform network, where instances meet. A service with none of those networks
 * keeps its name, since nothing would carry the alias. A `container:<name>`
 * reference follows the rename.
 */
function scopeContainerNames(compose: Record<string, unknown>, appName: string, scoped?: ReadonlySet<string>): void {
  const services = compose.services as Record<string, Record<string, unknown>> | undefined;
  if (!services || typeof services !== 'object') return;
  const declared = (compose.networks && typeof compose.networks === 'object' ? compose.networks : {}) as Record<string, unknown>;
  const platform = platformNetworkNames();
  const projectNetwork = (net: string): boolean => {
    if (!(net in declared)) return net === 'default';
    const cfg = declared[net] as Record<string, unknown> | null;
    if (!cfg || typeof cfg !== 'object') return true;
    if (cfg.external) return false;
    return typeof cfg.name !== 'string' || !(platform.includes(cfg.name) || platform.includes(net));
  };
  const renamed = new Map<string, string>();
  for (const [key, service] of Object.entries(services)) {
    if (!service || typeof service !== 'object') continue;
    const fixed = service.container_name;
    if (typeof fixed !== 'string' || !fixed || fixed === appName || fixed.startsWith(`${appName}-`)) continue;
    if (scoped?.has(fixed)) continue;
    const rename = (): void => {
      service.container_name = `${appName}-${fixed}`;
      renamed.set(fixed, service.container_name as string);
    };
    if (fixed === key || service.network_mode !== undefined) { rename(); continue; }
    let nets: Record<string, unknown> | undefined;
    if (service.networks === undefined) nets = { default: null };
    else if (Array.isArray(service.networks)) nets = Object.fromEntries((service.networks as unknown[]).filter((n): n is string => typeof n === 'string').map(n => [n, null]));
    else if (service.networks && typeof service.networks === 'object') nets = service.networks as Record<string, unknown>;
    if (!nets || !Object.keys(nets).some(projectNetwork)) continue;
    rename();
    for (const net of Object.keys(nets)) {
      if (!projectNetwork(net)) continue;
      const cfg = (nets[net] && typeof nets[net] === 'object' ? nets[net] : {}) as Record<string, unknown>;
      const aliases = Array.isArray(cfg.aliases) ? cfg.aliases as unknown[] : [];
      if (!aliases.includes(fixed)) aliases.push(fixed);
      cfg.aliases = aliases;
      nets[net] = cfg;
    }
    service.networks = nets;
  }
  const follow = (ref: unknown): unknown => {
    if (typeof ref !== 'string') return ref;
    const m = /^container:([^:]+)(:.*)?$/.exec(ref);
    const to = m && renamed.get(m[1]);
    return to ? `container:${to}${m![2] ?? ''}` : ref;
  };
  for (const service of Object.values(services)) {
    if (!service || typeof service !== 'object') continue;
    for (const field of ['network_mode', 'ipc', 'pid']) {
      if (service[field] !== undefined) service[field] = follow(service[field]);
    }
    if (Array.isArray(service.volumes_from)) service.volumes_from = (service.volumes_from as unknown[]).map(follow);
  }
}

/**
 * The directories the manager delivers belong to PUID:PGID and are group- but
 * not world-writable, so a service that binds one and runs under its own uid
 * (a Lavalink image downloading plugins) is given the PGID group to write there.
 */
function joinAppGroup(service: Record<string, unknown>, appDir: string, pgid: string): void {
  if (!/^\d+$/.test(pgid) || !Array.isArray(service.volumes)) return;
  const root = appDir.replace(/\/+$/, '');
  const bindsAppDir = (service.volumes as unknown[]).some(v => {
    let src: string | undefined;
    if (typeof v === 'string') src = splitDockerVolume(v)?.source;
    else if (v && typeof v === 'object' && (v as Record<string, unknown>).type !== 'volume') {
      const s = (v as Record<string, unknown>).source;
      if (typeof s === 'string') src = s;
    }
    return !!src && (src === root || src.startsWith(`${root}/`));
  });
  if (!bindsAppDir) return;
  if (service.group_add === undefined) service.group_add = [pgid];
  else if (Array.isArray(service.group_add) && !(service.group_add as unknown[]).some(g => String(g) === pgid)) {
    (service.group_add as unknown[]).push(pgid);
  }
}

function networkAliasesOf(service: Record<string, unknown> | undefined): string[] {
  const nets = service?.networks;
  if (!nets || typeof nets !== 'object' || Array.isArray(nets)) return [];
  return Object.values(nets as Record<string, unknown>).flatMap(cfg =>
    cfg && typeof cfg === 'object' && Array.isArray((cfg as Record<string, unknown>).aliases)
      ? ((cfg as Record<string, unknown>).aliases as unknown[]).filter((a): a is string => typeof a === 'string')
      : []);
}

/** Platform ingress labels (Yundera Caddy / caddy-docker-proxy): `caddy`, `caddy.*`, `caddy_N`, `caddy_N.*`. */
function isCaddyLabel(key: string): boolean {
  return key === 'caddy' || key.startsWith('caddy.') || key.startsWith('caddy_');
}

/**
 * Bind a published port to 127.0.0.1 unless the compose pins an explicit host IP.
 * Docker publishes to 0.0.0.0 by default and bypasses host firewalls (ufw), so a
 * repo-declared port must never go public on its own; public access is layered on
 * via the gateway/host-port path.
 */
function bindPortToLocalhost(port: unknown): unknown {
  if (typeof port === 'string' || typeof port === 'number') {
    const s = String(port);
    if (s.includes('[')) return s;                       // bracketed IPv6 host: explicit bind, respect it
    const parts = s.split(':');
    if (parts.length >= 3) return s;                     // IP:HOST:CONTAINER: explicit bind, respect it
    if (parts.length === 2) return `127.0.0.1:${s}`;     // HOST:CONTAINER
    return `127.0.0.1::${s}`;                            // CONTAINER only (random localhost host port)
  }
  if (port && typeof port === 'object') {
    const p = port as Record<string, unknown>;
    if (!p.host_ip) p.host_ip = '127.0.0.1';
    return p;
  }
  return port;
}

function envValueOf(env: unknown, key: string): string | null {
  if (Array.isArray(env)) {
    for (const e of env) {
      if (typeof e === 'string') {
        const i = e.indexOf('=');
        if (i > 0 && e.slice(0, i) === key) return e.slice(i + 1);
      }
    }
    return null;
  }
  if (env && typeof env === 'object') {
    const v = (env as Record<string, unknown>)[key];
    return v === null || v === undefined ? null : String(v);
  }
  return null;
}

/**
 * A fronting auth gateway: a main service whose env names another compose
 * service via BACKEND_HOST/BACKEND_PORT. Null when the shape doesn't match (no
 * gateway, or the backend lives outside this compose).
 */
export function frontingGateway(compose: Record<string, unknown>): { gateway: string; backend: string; backendPort: number } | null {
  const services = compose.services as Record<string, Record<string, unknown>> | undefined;
  if (!services) return null;
  const mainName = getMainServiceName(compose);
  if (!mainName || !services[mainName]) return null;
  const backendHost = envValueOf(services[mainName].environment, 'BACKEND_HOST');
  const backendPort = parseInt(envValueOf(services[mainName].environment, 'BACKEND_PORT') || '', 10);
  if (!backendHost || isNaN(backendPort)) return null;
  const backendName = services[backendHost]
    ? backendHost
    : Object.keys(services).find(n => services[n]?.container_name === backendHost)
      ?? Object.keys(services).find(n => networkAliasesOf(services[n]).includes(backendHost));
  if (!backendName || backendName === mainName) return null;
  return { gateway: mainName, backend: backendName, backendPort };
}

// A fronting gateway kept for an off-loopback bind still goes behind Authelia on the domain route in auto mode.
export function domainRouteForwardAuth(content: string, webAuth: string | undefined): boolean {
  if (webAuth === 'public') return false;
  if (webAuth === 'managed') return true;
  let parsed: Record<string, unknown> = {};
  try { parsed = (parseDocument(content).toJS() as Record<string, unknown>) || {}; } catch { return true; }
  if (frontingGateway(parsed) !== null) return true;
  return !mainServiceSelfAuths(content);
}

/**
 * Whether a deploy in this mode with this webAuth drops a fronting gateway. On
 * the docker stack the localhost bind is the boundary; a non-loopback
 * BOT_PORT_BIND keeps the gateway, since Authelia covers only the domain route.
 * webAuth=public keeps the bot's own gate. CasaOS always keeps it.
 */
export function frontingGatewayDropped(mode: DeploymentMode, webAuth: BotConfig['webAuth']): boolean {
  if (mode !== 'docker' || webAuth === 'public') return false;
  return isLoopbackBind(botPortBind());
}

/**
 * Remove a fronting auth-gateway main service and repoint the compose's web entry
 * (x-casaos main + webui_port) at the backend service it proxied.
 */
function stripFrontingGateway(compose: Record<string, unknown>): void {
  const services = compose.services as Record<string, Record<string, unknown>> | undefined;
  if (!services) return;
  const found = frontingGateway(compose);
  if (!found) return;
  const { gateway: mainName, backend: backendName, backendPort } = found;

  delete services[mainName];
  for (const svc of Object.values(services)) {
    if (Array.isArray(svc.depends_on)) {
      svc.depends_on = (svc.depends_on as unknown[]).filter(d => d !== mainName);
      if ((svc.depends_on as unknown[]).length === 0) delete svc.depends_on;
    } else if (svc.depends_on && typeof svc.depends_on === 'object') {
      delete (svc.depends_on as Record<string, unknown>)[mainName];
      if (Object.keys(svc.depends_on as Record<string, unknown>).length === 0) delete svc.depends_on;
    }
  }
  if (!compose['x-casaos'] || typeof compose['x-casaos'] !== 'object') compose['x-casaos'] = {};
  const xcasaos = compose['x-casaos'] as Record<string, unknown>;
  xcasaos.main = backendName;
  xcasaos.webui_port = backendPort;
}

/**
 * Process a compose for a plain-Docker (non-CasaOS) deployment. Unlike the CasaOS
 * path it KEEPS published `ports` (host access is via host ports, not a gateway)
 * but rebinds them to 127.0.0.1 unless the compose pins an explicit host IP,
 * strips the external `pcs` network + platform Caddy labels, and never rewrites
 * paths to /DATA. When hostBotDir is given, relative bind sources are rewritten to
 * absolute host paths under it so sibling-container bind mounts align with the
 * manager. A fronting auth gateway is dropped here (see stripFrontingGateway);
 * host-port publishing is layered on separately by publishHostPort().
 */
export function processComposeForDocker(
  composeContent: string,
  appName: string,
  bot: BotConfig,
  hostBotDir?: string,
  scopedContainerNames?: ReadonlySet<string>
): { content: string; sidecarInjected: boolean; droppedGatewayBinds?: string[]; networkNotes?: string[] } {
  const pcs = getPCSEnvironment();
  const compose = parseDocument(composeContent).toJSON() as Record<string, unknown>;

  delete compose.version;
  scopeContainerNames(compose, appName, scopedContainerNames);
  if (!compose.name) compose.name = appName;

  const services = compose.services as Record<string, Record<string, unknown>> | undefined;
  if (!services) {
    return { content: stringify(compose, { lineWidth: 0 }), sidecarInjected: false };
  }

  // A fronting auth gateway (e.g. AppShield) is the YUNDERA boundary; here it
  // would only double-gate the web UI.
  let droppedGatewayBinds: string[] = [];
  if (frontingGatewayDropped('docker', bot.webAuth)) {
    droppedGatewayBinds = frontingGatewayBindTargets(compose);
    stripFrontingGateway(compose);
  }

  const infraServiceNames = new Set(['redis', 'postgres', 'db', 'mongo', 'mongodb', 'mariadb', 'mysql', 'lavalink']);

  for (const [serviceName, service] of Object.entries(services)) {
    if (service.profiles !== undefined) delete service.profiles;

    if (service.cpu_shares === undefined) {
      service.cpu_shares = infraServiceNames.has(serviceName) ? 10 : 50;
    }

    // Strip platform Caddy labels a repo compose may ship: on the remote stack
    // caddy-docker-proxy would ingest them (an undefined `import gateway_tls`
    // wedges the Caddyfile). attachBotToProxy re-adds bundled-Caddy labels later.
    if (Array.isArray(service.labels)) {
      service.labels = (service.labels as unknown[]).filter(
        l => !(typeof l === 'string' && isCaddyLabel(l.split('=')[0].trim()))
      );
    }
    if (!service.labels || Array.isArray(service.labels)) {
      // Normalize to map form so the manager markers below always apply.
      const asMap: Record<string, string> = {};
      for (const l of (Array.isArray(service.labels) ? service.labels : []) as unknown[]) {
        if (typeof l !== 'string') continue;
        const eq = l.indexOf('=');
        if (eq > 0) asMap[l.slice(0, eq)] = l.slice(eq + 1);
      }
      service.labels = asMap;
    }
    {
      const labels = service.labels as Record<string, string>;
      for (const key of Object.keys(labels)) {
        if (isCaddyLabel(key)) delete labels[key];
      }
      dropManagerLabels(labels);
      labels['managed-by'] = 'discord-bot-manager';
      labels['bot-id'] = bot.id;
      labels['bot-name'] = composeEnvValue(bot.displayName);
    }

    // Published ports stay usable but bind to localhost (see bindPortToLocalhost).
    if (Array.isArray(service.ports)) {
      service.ports = (service.ports as unknown[]).map(bindPortToLocalhost);
    }

    // Drop the dev build-context overlay for built services (it would hide
    // baked-in code). Rewrite relative bind sources to absolute host paths so
    // sibling-container mounts align with the manager (see docstring).
    if (service.volumes && Array.isArray(service.volumes)) {
      const builtService = service.build !== undefined;
      let kept = (service.volumes as unknown[]).filter(
        v => !(builtService && isBuildContextOverlay(v)),
      );
      if (hostBotDir) kept = kept.map(v => rewriteDockerVolume(v, hostBotDir, pcs.DATA_ROOT));
      if (kept.length === 0) delete service.volumes;
      else service.volumes = kept;
      if (hostBotDir) joinAppGroup(service, hostBotDir, pcs.PGID);
    }

    // Strip the external `pcs` network (CasaOS-only); keep project-local networks.
    if (Array.isArray(service.networks)) {
      service.networks = (service.networks as unknown[]).filter(n => n !== pcs.REF_NET);
      if ((service.networks as unknown[]).length === 0) delete service.networks;
    } else if (service.networks && typeof service.networks === 'object') {
      delete (service.networks as Record<string, unknown>)[pcs.REF_NET];
      if (Object.keys(service.networks as Record<string, unknown>).length === 0) delete service.networks;
    }

    // PUID/PGID/TZ injection (reaches containers; lost otherwise in docker mode).
    if (!service.environment) service.environment = {};
    if (!hasPUIDInEnv(service.environment)) {
      if (Array.isArray(service.environment)) {
        service.environment.push(`PUID=${pcs.PUID}`);
        service.environment.push(`PGID=${pcs.PGID}`);
      } else if (typeof service.environment === 'object') {
        const env = service.environment as Record<string, string>;
        env.PUID = pcs.PUID;
        env.PGID = pcs.PGID;
      }
    }
    if (Array.isArray(service.environment)) {
      if (!service.environment.some((e: unknown) => typeof e === 'string' && /^TZ=/i.test(e))) {
        service.environment.push(`TZ=${pcs.TZ}`);
      }
    } else if (typeof service.environment === 'object') {
      const env = service.environment as Record<string, string>;
      if (!Object.keys(env).some(k => k.toUpperCase() === 'TZ')) env.TZ = pcs.TZ;
    }
  }

  // Merge user-configured env vars into the app (build-target / first non-infra)
  // service, matching the CasaOS path.
  if (bot.envVars && Object.keys(bot.envVars).length > 0) {
    const targetServiceName = getAppServiceName(compose);
    if (targetServiceName && services[targetServiceName]) {
      const targetService = services[targetServiceName];
      if (!targetService.environment) targetService.environment = {};
      if (Array.isArray(targetService.environment)) {
        const envArr = targetService.environment as string[];
        for (const [key, value] of Object.entries(bot.envVars)) {
          const idx = envArr.findIndex((e: string) => e.startsWith(`${key}=`));
          if (idx >= 0) envArr[idx] = `${key}=${composeEnvValue(value)}`;
          else envArr.push(`${key}=${composeEnvValue(value)}`);
        }
      } else if (typeof targetService.environment === 'object') {
        const envObj = targetService.environment as Record<string, string>;
        for (const [key, value] of Object.entries(bot.envVars)) envObj[key] = composeEnvValue(value);
      }
    }
  }

  // Drop the external `pcs` network definition (CasaOS-only).
  if (compose.networks && typeof compose.networks === 'object') {
    const networks = compose.networks as Record<string, unknown>;
    delete networks[pcs.REF_NET];
    if (Object.keys(networks).length === 0) delete compose.networks;
  }

  // Attach the app service to the shared dbm_internal network so it can reach the
  // manager API (BOT_MANAGER_INTERNAL_URL) across compose projects. External here:
  // the manager's own stack owns/creates the network.
  const appServiceName = getAppServiceName(compose);
  if (appServiceName && services[appServiceName]) {
    const appSvc = services[appServiceName];
    if (Array.isArray(appSvc.networks)) {
      if (!(appSvc.networks as unknown[]).includes('dbm_internal')) {
        (appSvc.networks as unknown[]).push('dbm_internal');
      }
    } else if (appSvc.networks && typeof appSvc.networks === 'object') {
      const nets = appSvc.networks as Record<string, unknown>;
      if (!('dbm_internal' in nets)) nets['dbm_internal'] = {};
    } else {
      // No explicit networks: keep the implicit project network too, or the app
      // would leave `default` and lose its own infra services (db, lavalink).
      appSvc.networks = ['default', 'dbm_internal'];
    }
    if (!compose.networks || typeof compose.networks !== 'object') compose.networks = {};
    const topNets = compose.networks as Record<string, unknown>;
    if (!topNets['dbm_internal']) topNets['dbm_internal'] = { name: 'dbm_internal', external: true };
  }

  capServiceLogs(services);
  const networkNotes = namespaceNamedNetworks(compose, appName);
  assertUniqueContainerNames(services);
  return { content: stringify(compose, { lineWidth: 0 }), sidecarInjected: false, droppedGatewayBinds, networkNotes };
}

/** The in-container targets of the fronting gateway's volumes; empty when there is no gateway. */
export function frontingGatewayBindTargets(compose: Record<string, unknown>): string[] {
  const found = frontingGateway(compose);
  if (!found) return [];
  const service = (compose.services as Record<string, Record<string, unknown>>)[found.gateway];
  if (!service || !Array.isArray(service.volumes)) return [];
  const out: string[] = [];
  for (const vol of service.volumes as unknown[]) {
    if (typeof vol === 'string') { const s = splitDockerVolume(vol); if (s?.dest) out.push(s.dest); }
    else if (vol && typeof vol === 'object' && typeof (vol as Record<string, unknown>).target === 'string') out.push((vol as Record<string, unknown>).target as string);
  }
  return out;
}

/**
 * The bot's web UI port for host-port publishing in docker mode. Prefers the main
 * service's first `ports` entry (reporting any host port the compose ALREADY
 * publishes, so we reuse it instead of allocating a duplicate), else
 * x-casaos.webui_port, else the first `expose` entry. Returns null for a headless
 * bot (nothing to publish).
 */
export function getMainServiceWebPort(
  composeContent: string
): { containerPort: number; existingHostPort: number | null } | null {
  let compose: Record<string, unknown>;
  try {
    compose = parseDocument(composeContent).toJSON() as Record<string, unknown>;
  } catch {
    return null;
  }
  const services = compose.services as Record<string, Record<string, unknown>> | undefined;
  if (!services) return null;

  const xcasaos = compose['x-casaos'] as Record<string, unknown> | undefined;
  const webuiPort = (): number | null => {
    if (xcasaos?.webui_port === undefined) return null;
    const p = parseInt(String(xcasaos.webui_port), 10);
    return isNaN(p) ? null : p;
  };

  const mainName = getMainServiceName(compose);
  const svc = mainName ? services[mainName] : undefined;

  if (svc && Array.isArray(svc.ports)) {
    for (const pm of svc.ports as unknown[]) {
      const cp = containerPortOf(pm);
      if (cp !== null) return { containerPort: cp, existingHostPort: hostPortOf(pm) };
    }
  }

  const wp = webuiPort();
  if (wp !== null) return { containerPort: wp, existingHostPort: null };

  if (svc && Array.isArray(svc.expose) && (svc.expose as unknown[]).length > 0) {
    const p = parseInt(String((svc.expose as unknown[])[0]).split('/')[0], 10);
    if (!isNaN(p)) return { containerPort: p, existingHostPort: null };
  }
  return null;
}

/**
 * The web UI entry path the bot declares via x-casaos.index (e.g. "/dashboard").
 * Returns null when no index is declared or it is just "/" (the caller then defaults
 * to root). Auth is the gateway's job (AppShield / Authelia), not a URL param.
 */
export function getWebUiIndexPath(composeContent: string): string | null {
  let compose: Record<string, unknown>;
  try {
    compose = parseDocument(composeContent).toJSON() as Record<string, unknown>;
  } catch {
    return null;
  }
  const xcasaos = compose['x-casaos'] as Record<string, unknown> | undefined;
  const index = xcasaos?.index;
  if (typeof index !== 'string' || index.trim() === '' || index.trim() === '/') return null;
  return index;
}

export function botPortBind(): string {
  return process.env.BOT_PORT_BIND || '127.0.0.1';
}

export function isLoopbackBind(bind: string): boolean {
  const b = bind.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return b === 'localhost' || b === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(b);
}

/**
 * True when publishing on an off-loopback BOT_PORT_BIND would put the kept gateway's
 * login on the public 'casaos' fallback: the main service carries a PASSWORD env and
 * neither the bot's WEBUI_PASSWORD nor APP_DEFAULT_PASSWORD sets it.
 */
export function gatewayOnDefaultPassword(composeContent: string, webuiPasswordSet: boolean): boolean {
  if (isLoopbackBind(botPortBind()) || webuiPasswordSet || process.env.APP_DEFAULT_PASSWORD) return false;
  let compose: Record<string, unknown>;
  try {
    compose = parseDocument(composeContent).toJSON() as Record<string, unknown>;
  } catch {
    return true;
  }
  const services = compose.services as Record<string, Record<string, unknown>> | undefined;
  const mainName = getMainServiceName(compose);
  const env = mainName && services?.[mainName]?.environment;
  if (Array.isArray(env)) return env.some(e => typeof e === 'string' && /^PASSWORD(=|$)/.test(e));
  return !!env && typeof env === 'object' && 'PASSWORD' in env;
}

/**
 * Ensure the main web service publishes containerPort on hostPort (docker mode).
 * A mapping that already targets containerPort is left untouched.
 */
export function publishHostPort(
  composeContent: string,
  hostPort: number,
  containerPort: number
): string {
  let compose: Record<string, unknown>;
  try {
    compose = parseDocument(composeContent).toJSON() as Record<string, unknown>;
  } catch {
    return composeContent;
  }
  const services = compose.services as Record<string, Record<string, unknown>> | undefined;
  if (!services) return composeContent;
  const mainName = getMainServiceName(compose);
  if (!mainName || !services[mainName]) return composeContent;

  const svc = services[mainName];
  if (!Array.isArray(svc.ports)) svc.ports = svc.ports ? [svc.ports] : [];
  const ports = svc.ports as unknown[];
  if (!ports.some(pm => containerPortOf(pm) === containerPort)) {
    // Bind to localhost by default: a published port BYPASSES host firewalls
    // (Docker writes its own nat/FORWARD rules), so 0.0.0.0 would expose the bot
    // to the internet on a VPS. Reach it via the bundled proxy or a tunnel.
    // Set BOT_PORT_BIND=0.0.0.0 to opt into all-interfaces (trusted LAN only).
    const bind = botPortBind();
    if (!isLoopbackBind(bind)) {
      const guard = frontingGateway(compose)
        ? "; the bot's own login gateway guards this port"
        : `; no login gateway guards this port${process.env.BOT_DOMAIN_BASE ? ", and the Authelia login on the bot's BOT_DOMAIN_BASE address does not cover this port" : ''}`;
      console.warn(`[Docker] Publishing host port ${hostPort} on ${bind} (BOT_PORT_BIND): reachable from other hosts, not only this machine${guard}`);
    }
    const mapping = (bind && bind !== '0.0.0.0') ? `${bind}:${hostPort}:${containerPort}` : `${hostPort}:${containerPort}`;
    ports.push(mapping);
  }
  return stringify(compose, { lineWidth: 0 });
}

/** Remove an env KEY from a compose service (array or object form). */
export function deleteComposeEnv(env: any, key: string): boolean {
  let changed = false;
  if (Array.isArray(env)) {
    for (let i = env.length - 1; i >= 0; i--) {
      if (typeof env[i] === 'string' && env[i].split('=')[0] === key) { env.splice(i, 1); changed = true; }
    }
  } else if (env && typeof env === 'object' && Object.prototype.hasOwnProperty.call(env, key)) {
    delete env[key];
    changed = true;
  }
  return changed;
}

function gateBehindAuthelia(labels: Record<string, string>, site: string): void {
  labels[`${site}.forward_auth`] = 'authelia:9091';
  labels[`${site}.forward_auth.uri`] = '/api/authz/forward-auth';
  labels[`${site}.forward_auth.copy_headers`] = 'Remote-User Remote-Groups Remote-Email Remote-Name';
}

function joinProxyNetwork(compose: Record<string, unknown>, svc: Record<string, unknown>, network: string): void {
  if (Array.isArray(svc.networks)) {
    if (!(svc.networks as unknown[]).includes(network)) (svc.networks as unknown[]).push(network);
  } else if (svc.networks && typeof svc.networks === 'object') {
    (svc.networks as Record<string, unknown>)[network] = {};
  } else {
    svc.networks = ['default', network];
  }

  if (!compose.networks || typeof compose.networks !== 'object') compose.networks = {};
  const nets = compose.networks as Record<string, unknown>;
  if (!nets[network]) nets[network] = { name: network, external: true };
}

const PROXY_NETWORK = 'dbm_remote';
// Caddy reads several sites on one container only from numbered labels.
const BOT_SITE = 'caddy_0';
const DEV_SITE = 'caddy_1';

function appServiceOf(compose: Record<string, unknown>): Record<string, unknown> | null {
  const name = getAppServiceName(compose);
  const svc = name ? (compose.services as Record<string, Record<string, unknown>>)[name] : null;
  return svc && typeof svc === 'object' ? svc : null;
}

/** The host of the dev site route the manager wrote into this compose; null when it holds none. */
export function devSiteHost(compose: Record<string, unknown>): string | null {
  const labels = appServiceOf(compose)?.labels as Record<string, unknown> | undefined;
  if (!labels || typeof labels !== 'object' || Array.isArray(labels)) return null;
  // On CasaOS the same number is one of the platform's own sites, which has no gate header.
  if (!String(labels[`${DEV_SITE}.reverse_proxy.header_up`] ?? '').startsWith(`${DEV_GATE_HEADER} `)) return null;
  return composeEnvLiteral(String(labels[DEV_SITE] ?? ''));
}

/**
 * Write the dev site into a parsed compose, on the app's service: the route, always behind the login and with the
 * proof, together with the env value that opens the site in the app. Without a route both go, whoever wrote the value.
 */
export function writeDevSite(compose: Record<string, unknown>, urlKey: string, route: DevSiteRoute | null): void {
  const svc = appServiceOf(compose);
  if (!svc) return;
  if (devSiteHost(compose) !== null) {
    const labels = svc.labels as Record<string, string>;
    for (const key of Object.keys(labels)) if (key === DEV_SITE || key.startsWith(`${DEV_SITE}.`)) delete labels[key];
  }
  deleteComposeEnv(svc.environment, urlKey);
  if (!route) return;

  if (!svc.labels || Array.isArray(svc.labels) || typeof svc.labels !== 'object') svc.labels = {};
  const labels = svc.labels as Record<string, string>;
  labels[DEV_SITE] = composeEnvValue(route.host);
  gateBehindAuthelia(labels, DEV_SITE);
  labels[`${DEV_SITE}.reverse_proxy`] = `{{upstreams ${route.port}}}`;
  labels[`${DEV_SITE}.reverse_proxy.header_up`] = `${DEV_GATE_HEADER} ${route.proof}`;
  joinProxyNetwork(compose, svc, PROXY_NETWORK);

  const url = composeEnvValue(`https://${route.host}`);
  if (Array.isArray(svc.environment)) svc.environment.push(`${urlKey}=${url}`);
  else svc.environment = { ...(svc.environment as Record<string, string> | undefined), [urlKey]: url };
}

/**
 * Attach the bot's main web service to the shared ingress network and stamp
 * caddy-docker-proxy labels so the bundled Caddy (remote-access stack) serves it at
 * `host` over automatic TLS. Used in docker mode only when a public base domain is
 * configured. The bot keeps its localhost host-port too (tunnel fallback).
 * `forwardAuth` gates the vhost behind the stack's Authelia.
 */
export function attachBotToProxy(
  composeContent: string,
  host: string,
  containerPort: number,
  opts: { network?: string; forwardAuth?: boolean } = {}
): string {
  const network = opts.network || PROXY_NETWORK;
  let compose: Record<string, unknown>;
  try {
    compose = parseDocument(composeContent).toJSON() as Record<string, unknown>;
  } catch {
    return composeContent;
  }
  const services = compose.services as Record<string, Record<string, unknown>> | undefined;
  if (!services) return composeContent;
  const mainName = getMainServiceName(compose);
  if (!mainName || !services[mainName]) return composeContent;
  const svc = services[mainName];

  if (!svc.labels || Array.isArray(svc.labels) || typeof svc.labels !== 'object') svc.labels = {};
  const labels = svc.labels as Record<string, string>;
  labels[BOT_SITE] = composeEnvValue(host);
  labels[`${BOT_SITE}.reverse_proxy`] = `{{upstreams ${containerPort}}}`;
  if (opts.forwardAuth) gateBehindAuthelia(labels, BOT_SITE);
  joinProxyNetwork(compose, svc, network);

  return stringify(compose, { lineWidth: 0 });
}

/**
 * True when the main web service declares an auth-gateway env key - `OIDC_REGISTRAR_URL`
 * (AppShield OIDC), `AUTH_HASH` (hash-lock), `CREDENTIAL_VALIDATE_URL` (credential
 * bridge), or the `USER`+`PASSWORD` pair (login form) - the structural marker of a
 * self-authenticating gateway/app that needs no forward_auth in front of it. Purely
 * structural, never tied to a specific bot or image.
 */
export function mainServiceSelfAuths(composeContent: string): boolean {
  let compose: Record<string, unknown>;
  try {
    compose = parseDocument(composeContent).toJSON() as Record<string, unknown>;
  } catch {
    return false;
  }
  const services = compose.services as Record<string, Record<string, unknown>> | undefined;
  if (!services) return false;
  const mainName = getMainServiceName(compose);
  const env = mainName ? services[mainName]?.environment : undefined;
  // Values must be non-empty: this runs on the substituted compose, and an empty
  // auth env (e.g. blank $WEBUI_USER/$WEBUI_PASSWORD) disables the gateway's auth
  // entirely, so it must NOT count as self-authenticating.
  const vals = new Map<string, string>();
  if (Array.isArray(env)) {
    for (const e of env) {
      if (typeof e === 'string') {
        const i = e.indexOf('=');
        vals.set(i === -1 ? e : e.slice(0, i), i === -1 ? '' : e.slice(i + 1));
      }
    }
  } else if (env && typeof env === 'object') {
    for (const [k, v] of Object.entries(env as Record<string, unknown>)) {
      vals.set(k, v === null || v === undefined ? '' : String(v));
    }
  }
  const set = (k: string) => (vals.get(k) || '').trim() !== '';
  const MARKERS = ['OIDC_REGISTRAR_URL', 'AUTH_HASH', 'CREDENTIAL_VALIDATE_URL'];
  return MARKERS.some(set) || (set('USER') && set('PASSWORD'));
}

/**
 * App-service container name for same-box dials: it is globally unique (Docker
 * enforces uniqueness) and embedded DNS resolves it for any container sharing
 * the network. Falls back to the service name, which Compose also registers as
 * a network alias; the manager's name substitution keeps that unique too. Null
 * when the compose cannot be parsed.
 */
export function fleetAppContainerName(composeContent: string): string | null {
  try {
    const compose = parseDocument(composeContent).toJSON() as Record<string, unknown>;
    const svcName = getAppServiceName(compose);
    if (!svcName) return null;
    const services = compose.services as Record<string, Record<string, unknown>> | undefined;
    const cname = services?.[svcName]?.container_name;
    if (typeof cname === 'string' && cname.trim()) return cname.trim();
    return svcName;
  } catch {
    return null;
  }
}

/** Places only the manager's logins dbm_meta and dbm_work may use, so the bots' connections cannot take every one. */
const FLEET_POSTGRES_COMMAND = ['postgres', '-c', 'reserved_connections=4'];

/**
 * Inject the manager-provisioned fleet Postgres sidecar into a processed compose.
 * Joins the project's default network AND the shared cross-project network (pcs
 * on CasaOS, dbm_internal in docker mode) so instances in other compose
 * projects on the same host can dial it by container name. Data
 * lives on a NAMED volume (never a bind mount) and no host port is ever
 * published. The app service's depends_on stays condition-free: the bot
 * tolerates start-order races by design.
 */
export function addFleetPostgresService(
  composeContent: string,
  bot: BotConfig,
  db: { containerName: string; volume: string; password: string; user: string; db: string; image?: string },
  opts: { mode?: DeploymentMode } = {}
): string {
  let compose: Record<string, unknown>;
  try {
    compose = parseDocument(composeContent).toJSON() as Record<string, unknown>;
  } catch {
    return composeContent;
  }
  const services = compose.services as Record<string, Record<string, unknown>> | undefined;
  if (!services) return composeContent;

  const sharedNet = sharedNetworkName(opts.mode);
  const serviceName = 'fleet-postgres';
  const volumeKey = 'fleet-postgres-data';
  const appSvcName = getAppServiceName(compose);

  services[serviceName] = {
    image: db.image || 'postgres:16-alpine',
    container_name: db.containerName,
    restart: 'unless-stopped',
    cpu_shares: 10,
    logging: cappedLogging(),
    // The manager's role is the first role: the bot role (db.user) is made by provisionRoles as a plain login.
    environment: {
      POSTGRES_USER: 'dbm_admin',
      POSTGRES_DB: db.db,
      POSTGRES_PASSWORD: db.password,
      POSTGRES_INITDB_ARGS: '--data-checksums',
    },
    command: [...FLEET_POSTGRES_COMMAND],
    volumes: [{ type: 'volume', source: volumeKey, target: '/var/lib/postgresql/data' }],
    healthcheck: {
      test: ['CMD-SHELL', `pg_isready -U ${db.user} -d ${db.db}`],
      interval: '10s',
      timeout: '5s',
      retries: 5,
    },
    networks: sharedNet ? ['default', sharedNet] : ['default'],
    labels: {
      'managed-by': 'discord-bot-manager',
      'bot-id': bot.id,
      'service-type': 'fleet-database',
    },
  };

  if (!compose.volumes || typeof compose.volumes !== 'object') compose.volumes = {};
  (compose.volumes as Record<string, unknown>)[volumeKey] = { name: db.volume };

  if (sharedNet) {
    if (!compose.networks || typeof compose.networks !== 'object') compose.networks = {};
    const nets = compose.networks as Record<string, unknown>;
    if (!nets[sharedNet]) nets[sharedNet] = { name: sharedNet, external: true };
  }

  addAppDependency(services, appSvcName, serviceName);

  return stringify(compose, { lineWidth: 0 });
}

/** Make the app service depend on serviceKey (list or map form, idempotent). */
export function addAppDependsOn(composeContent: string, serviceKey: string): string {
  let compose: Record<string, unknown>;
  try {
    compose = parseDocument(composeContent).toJSON() as Record<string, unknown>;
  } catch {
    return composeContent;
  }
  const services = compose?.services as Record<string, Record<string, unknown>> | undefined;
  if (!services || !services[serviceKey]) return composeContent;
  const before = JSON.stringify(services);
  addAppDependency(services, getAppServiceName(compose), serviceKey);
  if (JSON.stringify(services) === before) return composeContent;
  return stringify(compose, { lineWidth: 0 });
}

function addAppDependency(services: Record<string, Record<string, unknown>>, appSvcName: string | null | undefined, serviceName: string): void {
  const appSvc = appSvcName && appSvcName !== serviceName ? services[appSvcName] : undefined;
  if (!appSvc) return;
  if (Array.isArray(appSvc.depends_on)) {
    if (!(appSvc.depends_on as unknown[]).includes(serviceName)) {
      (appSvc.depends_on as unknown[]).push(serviceName);
    }
  } else if (appSvc.depends_on && typeof appSvc.depends_on === 'object') {
    const deps = appSvc.depends_on as Record<string, unknown>;
    if (!(serviceName in deps)) deps[serviceName] = { condition: 'service_started' };
  } else {
    appSvc.depends_on = [serviceName];
  }
}

function dropDependency(services: Record<string, Record<string, unknown>>, serviceName: string): void {
  for (const svc of Object.values(services)) {
    if (!svc || typeof svc !== 'object') continue;
    if (Array.isArray(svc.depends_on)) {
      svc.depends_on = (svc.depends_on as unknown[]).filter(d => d !== serviceName);
      if ((svc.depends_on as unknown[]).length === 0) delete svc.depends_on;
    } else if (svc.depends_on && typeof svc.depends_on === 'object') {
      delete (svc.depends_on as Record<string, unknown>)[serviceName];
      if (Object.keys(svc.depends_on as Record<string, unknown>).length === 0) delete svc.depends_on;
    }
  }
}

/**
 * Inject the manager-provisioned STANDBY of another machine's fleet database
 * (PLAN_REPLICATION.md Stage 2). PGDATA is pre-seeded by pg_basebackup before
 * this service ever starts (standby.signal + primary_conninfo live in the
 * volume), so the service needs no POSTGRES_* init env. Exposed like a
 * replication primary: after a promotion this database serves the fleet.
 */
export function addFleetPostgresReplicaService(
  composeContent: string,
  bot: BotConfig,
  replica: { containerName: string; volume: string; hostPort?: number; user?: string; db?: string; image?: string },
  opts: { mode?: DeploymentMode } = {}
): string {
  let compose: Record<string, unknown>;
  try {
    compose = parseDocument(composeContent).toJSON() as Record<string, unknown>;
  } catch {
    return composeContent;
  }
  const services = compose.services as Record<string, Record<string, unknown>> | undefined;
  if (!services) return composeContent;

  const sharedNet = sharedNetworkName(opts.mode);
  const serviceName = 'fleet-postgres-replica';
  const volumeKey = 'fleet-postgres-replica-data';

  services[serviceName] = {
    image: replica.image || 'postgres:16-alpine',
    container_name: replica.containerName,
    restart: 'unless-stopped',
    cpu_shares: 10,
    logging: cappedLogging(),
    ...(replica.hostPort ? { ports: [`${replica.hostPort}:5432`] } : {}),
    command: [...FLEET_POSTGRES_COMMAND],
    volumes: [{ type: 'volume', source: volumeKey, target: '/var/lib/postgresql/data' }],
    healthcheck: {
      // A record stamped before the identity fields checks acceptance only
      // (pg_isready never authenticates, so no role name is guessed).
      test: ['CMD-SHELL', replica.user && replica.db ? `pg_isready -U ${replica.user} -d ${replica.db}` : 'pg_isready'],
      interval: '10s',
      timeout: '5s',
      retries: 5,
    },
    networks: sharedNet ? ['default', sharedNet] : ['default'],
    labels: {
      'managed-by': 'discord-bot-manager',
      'bot-id': bot.id,
      'service-type': 'fleet-database-replica',
    },
  };

  if (!compose.volumes || typeof compose.volumes !== 'object') compose.volumes = {};
  (compose.volumes as Record<string, unknown>)[volumeKey] = { name: replica.volume };

  if (sharedNet) {
    if (!compose.networks || typeof compose.networks !== 'object') compose.networks = {};
    const nets = compose.networks as Record<string, unknown>;
    if (!nets[sharedNet]) nets[sharedNet] = { name: sharedNet, external: true };
  }

  // After an adopt this copy is the database the app writes to; compose down
  // must stop the app before it.
  addAppDependency(services, getAppServiceName(compose), serviceName);

  return stringify(compose, { lineWidth: 0 });
}

/**
 * Remove the managed PRIMARY sidecar (PLAN_REPLICATION.md Stage 5): the stale
 * half of a failed-over pair stops hosting a database and follows the new
 * primary instead. The app service's depends_on goes too, otherwise every
 * later start fails on a dependency that no longer exists.
 */
export function removeFleetPostgresService(composeContent: string): string {
  let compose: Record<string, unknown>;
  try {
    compose = parseDocument(composeContent).toJSON() as Record<string, unknown>;
  } catch {
    return composeContent;
  }
  const services = compose.services as Record<string, Record<string, unknown>> | undefined;
  if (!services || !services['fleet-postgres']) return composeContent;
  delete services['fleet-postgres'];
  const volumes = compose.volumes as Record<string, unknown> | undefined;
  if (volumes) delete volumes['fleet-postgres-data'];
  dropDependency(services, 'fleet-postgres');
  return stringify(compose, { lineWidth: 0 });
}

/**
 * Take the service whose container_name is containerName out of a compose, with every depends_on entry naming it;
 * the top-level volume and network declarations stay. Null key when no service has that container name.
 */
export function takeServiceOut(composeContent: string, containerName: string): { content: string; key: string | null } {
  const compose = parseDocument(composeContent).toJSON() as Record<string, unknown>;
  const services = compose?.services as Record<string, Record<string, unknown>> | undefined;
  const key = services
    ? Object.keys(services).find(k => services[k] && typeof services[k] === 'object' && services[k].container_name === containerName) ?? null
    : null;
  if (!services || !key) return { content: composeContent, key: null };
  delete services[key];
  dropDependency(services, key);
  return { content: stringify(compose, { lineWidth: 0 }), key };
}

/**
 * Put the service `key` back into the current compose as the original compose declares it, with the depends_on
 * entries the original's services had on it (for those still present); everything else in the current compose
 * is kept. Unchanged when the current compose already has the service.
 */
export function putServiceBack(currentContent: string, originalContent: string, key: string): string {
  const current = parseDocument(currentContent).toJSON() as Record<string, unknown>;
  const original = parseDocument(originalContent).toJSON() as Record<string, unknown>;
  const origServices = original?.services as Record<string, Record<string, unknown>> | undefined;
  const svc = origServices?.[key];
  if (!svc || typeof svc !== 'object') throw new Error(`the kept compose has no service ${key}`);
  if (!current || typeof current !== 'object') throw new Error('the deployed compose is not a mapping');
  if (!current.services || typeof current.services !== 'object') current.services = {};
  const services = current.services as Record<string, Record<string, unknown>>;
  if (services[key]) return currentContent;
  services[key] = svc;
  for (const [name, orig] of Object.entries(origServices!)) {
    const cur = services[name];
    if (name === key || !cur || typeof cur !== 'object' || !orig || typeof orig !== 'object') continue;
    const deps = orig.depends_on;
    const entry = Array.isArray(deps) ? (deps.includes(key) ? { condition: 'service_started' } : undefined)
      : deps && typeof deps === 'object' ? (deps as Record<string, unknown>)[key] : undefined;
    if (entry === undefined) continue;
    if (Array.isArray(cur.depends_on)) {
      if (!cur.depends_on.includes(key)) cur.depends_on.push(key);
    } else if (cur.depends_on && typeof cur.depends_on === 'object') {
      (cur.depends_on as Record<string, unknown>)[key] = entry;
    } else {
      cur.depends_on = Array.isArray(deps) ? [key] : { [key]: entry };
    }
  }
  return stringify(current, { lineWidth: 0 });
}

/** Remove the standby service (record removal); the named volume stays declared-free (data retention). */
export function removeFleetPostgresReplicaService(composeContent: string): string {
  let compose: Record<string, unknown>;
  try {
    compose = parseDocument(composeContent).toJSON() as Record<string, unknown>;
  } catch {
    return composeContent;
  }
  const services = compose.services as Record<string, Record<string, unknown>> | undefined;
  if (!services || !services['fleet-postgres-replica']) return composeContent;
  delete services['fleet-postgres-replica'];
  const volumes = compose.volumes as Record<string, unknown> | undefined;
  if (volumes) delete volumes['fleet-postgres-replica-data'];
  dropDependency(services, 'fleet-postgres-replica');
  return stringify(compose, { lineWidth: 0 });
}

// ─── Docker-mode volume + config-file delivery (Node fs) ──

/**
 * mkdir -p for a docker-mode delivery. What it creates goes to PUID:PGID, mode
 * 775 (a service under another uid writes through joinAppGroup). An existing
 * directory owned by root or PUID loses only the world-write bit; one a service
 * took for its own uid is left as it is.
 */
function dockerEnsureDir(dir: string): void {
  const created = fs.mkdirSync(dir, { recursive: true, mode: 0o775 });
  if (process.platform === 'win32') return;   // bind-mount ownership is virtualized on Docker Desktop
  if (created) {
    grantToApp(created, { recursive: true });
    for (let level = path.resolve(dir); ; level = path.dirname(level)) {
      grantToApp(level, { mode: '775' });
      if (level === path.resolve(created) || path.dirname(level) === level) break;
    }
    return;
  }
  let st: fs.Stats;
  try { st = fs.lstatSync(dir); } catch { return; }
  const puid = parseInt(getPCSEnvironment().PUID, 10);
  if (!st.isDirectory() || !(st.mode & 0o002) || (st.uid !== 0 && st.uid !== puid)) return;
  try { fs.chmodSync(dir, st.mode & 0o7775); }
  catch (e) { console.warn(`[Docker] Warning: could not take the world-write bit off ${dir} (${e})`); }
}

/**
 * Seed one repo file at its bind target. Anything already at the target is the
 * operator's or the app's (an emptied config included) and is kept; the only
 * thing replaced is an EMPTY directory, which is what Docker creates at a
 * missing file bind source. The file lands whole or not at all: it is written
 * to a temp name beside the target, synced, then put in place by placeNewFile,
 * which refuses a name that appeared meanwhile. Returns null when delivered,
 * else the kind of entry that was kept.
 */
function seedRepoFile(
  repoSrc: string,
  target: string,
  ensureParent: (dir: string) => void,
  grant: (fd: number) => void,
  noLink: NoLinkNote,
  replaceIfHash?: string,
): string | null {
  const dir = path.dirname(target);
  const base = path.basename(target);
  const tmpPrefix = `.${base}.smdb-seed.`;
  removeStaleSeedTemps(dir, tmpPrefix);
  settleInterruptedWrite(target);

  let st: fs.Stats | null = null;
  try {
    st = fs.lstatSync(target);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`could not inspect ${target}, delivered nothing: ${e}`);
  }
  if (st) {
    if (st.isSymbolicLink() && !fs.existsSync(target)) {
      throw new Error(`${target} is a symlink to a missing target; refused to seed through it, left it untouched`);
    }
    if (!st.isDirectory() && !(replaceIfHash && st.isFile() && fileHash(target) === replaceIfHash)) return entryKind(st);
    if (st.isFile() && replaceIfHash === bodyHash(fs.readFileSync(repoSrc))) return 'file';
    if (st.isDirectory()) {
      if (fs.readdirSync(target).length) throw new Error(`${target} is a directory that is not empty where the repo ships a file; left it untouched`);
      fs.rmdirSync(target);
    }
  }
  ensureParent(dir);
  const bytes = fs.readFileSync(repoSrc);
  const tmpPath = path.join(dir, `${tmpPrefix}${process.pid}.${randomBytes(4).toString('hex')}`);
  const fd = fs.openSync(tmpPath, 'wx', 0o644);
  let open = true;
  try {
    let off = 0;
    while (off < bytes.length) off += fs.writeSync(fd, bytes, off, bytes.length - off);
    try { fs.fchmodSync(fd, 0o644); } catch { /* windows / best effort */ }
    grant(fd);
    fs.fsyncSync(fd);
    open = false;
    fs.closeSync(fd);
  } catch (e) {
    if (open) { try { fs.closeSync(fd); } catch { /* already gone */ } }
    try { fs.unlinkSync(tmpPath); } catch { /* best effort */ }
    throw e;
  }
  if (st && st.isFile()) {
    // Replace an override the manager delivered only while it still holds exactly what was delivered.
    if (!replaceIfHash || fileHash(target) !== replaceIfHash) {
      try { fs.unlinkSync(tmpPath); } catch { /* best effort */ }
      return 'file';
    }
    try {
      rewriteFromReady(target, bytes, markReady(tmpPath, target, replaceIfHash, bodyHash(bytes)));
    } finally {
      try { fs.unlinkSync(tmpPath); } catch { /* renamed to its ready name, or already gone */ }
    }
    return null;
  }
  let placed: boolean;
  try {
    placed = placeNewFile(tmpPath, target, bytes, noLink, grant);
  } finally {
    try { fs.unlinkSync(tmpPath); } catch { /* the file is in place; a stray temp file is harmless */ }
  }
  if (!placed) {
    try { return entryKind(fs.lstatSync(target)); } catch { return 'entry'; }
  }
  return null;
}

export function bodyHash(body: string | Buffer): string {
  return createHash('sha256').update(body).digest('hex');
}

function fileHash(p: string): string | null {
  try { return bodyHash(fs.readFileSync(p)); } catch { return null; }
}

/**
 * What a delivery step did: the paths it could not prepare or write, and the
 * override files it wrote (local path -> body hash), so a later build can tell
 * a file it wrote from one the bot or the operator changed since.
 */
/** unbound: config files the deployed compose does not mount (only a build adds the bind). seeded: files this build copied from the repo. */
/** linkFallback: this delivery already logged that the filesystem refused a hard link. */
export interface DeliveryReport { failed: string[]; delivered: Record<string, string>; unbound: string[]; seeded?: string[]; linkFallback?: boolean }

export function newDeliveryReport(): DeliveryReport {
  return { failed: [], delivered: {}, unbound: [] };
}

const CONFIG_SOURCE_DIR = '.smdb-config';

/**
 * Host sources for config files the manager binds itself, relative to the
 * bot's folder (/DATA/AppData/<app> in CasaOS mode, bots/<id> in docker mode):
 * one per in-container path, derived from the whole path.
 * A path that is not clean and absolute, that shares its source with another
 * or nests under another, or whose source overlaps a bind source the compose
 * already declares (`taken`, relative to that folder; '' is the folder itself)
 * is refused with the reason.
 */
export function configFileSources(paths: string[], taken: string[]): Map<string, { rel: string } | { refused: string }> {
  const out = new Map<string, { rel: string } | { refused: string }>();
  const rels = new Map<string, string>();
  const overlaps = (a: string, b: string) => b === '' || a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
  for (const p of paths) {
    const segs = p.split('/').slice(1);
    if (!p.startsWith('/') || segs.some(s => s === '' || s === '.' || s === '..' || s.includes('\\'))) {
      out.set(p, { refused: 'the in-container path is not a clean absolute path' });
      continue;
    }
    const rel = `${CONFIG_SOURCE_DIR}/${segs.join('/')}`;
    const bound = taken.find(t => overlaps(rel, t.replace(/\/+$/, '')));
    if (bound !== undefined) {
      out.set(p, { refused: `its host file would sit inside a directory the compose already binds (${bound || 'the whole bot folder'})` });
      continue;
    }
    rels.set(p, rel);
    out.set(p, { rel });
  }
  for (const [p, rel] of rels) {
    const other = [...rels].find(([q, r]) => q !== p && overlaps(rel, r));
    if (other) out.set(p, { refused: `it would share a host file or directory with ${other[0]}` });
  }
  return out;
}

/**
 * Why an existing entry at a manager-bound config source must be kept, or null
 * when the body may be written: nothing is there, an empty directory (what
 * Docker creates at a missing file source), the same body, or the exact body
 * the manager recorded delivering there. A kept file whose stored body is the
 * one last delivered there has nothing new to receive, so it is not a failure.
 */
function keepExistingConfig(local: string, body: string, delivered: Record<string, string>): { why: string; failed: boolean } | null {
  settleInterruptedWrite(local);
  let st: fs.Stats;
  try { st = fs.lstatSync(local); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return { why: `could not inspect it (${e})`, failed: true };
  }
  if (st.isDirectory()) return fs.readdirSync(local).length ? { why: 'a directory with content is there', failed: true } : null;
  if (!st.isFile()) return { why: `a ${entryKind(st)} is there`, failed: true };
  const h = fileHash(local);
  if (h === bodyHash(body) || (h !== null && h === delivered[local])) return null;
  if (!delivered[local]) return { why: 'it holds content the manager has no record of delivering', failed: true };
  return { why: 'it changed since the manager delivered it', failed: delivered[local] !== bodyHash(body) };
}

// Temp files a killed earlier seed of this exact target left behind.
function removeStaleSeedTemps(dir: string, tmpPrefix: string): void {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(tmpPrefix) || !/^\d+\.[0-9a-f]{8}$/.test(name.slice(tmpPrefix.length))) continue;
    const p = path.join(dir, name);
    try { if (fs.lstatSync(p).isFile()) fs.unlinkSync(p); } catch { /* best effort */ }
  }
}

// A ready copy is named .<target>.smdb-ready.<old>.<new>: the first 16 hex of the
// target's hash before the write (ABSENT_HASH when there was no file) and of the body.
const READY_TAG = '.smdb-ready.';
const ABSENT_HASH = '0'.repeat(16);

function syncDir(dir: string): void {
  try {
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* windows and some filesystems refuse a directory fsync */ }
}

/**
 * Rename a synced temp file to its ready name before the target is touched, so
 * a delivery after a crash knows the copy is complete and what the target held.
 */
function markReady(tmpPath: string, target: string, oldHash: string | null, newHash: string): string {
  if (oldHash !== null && !/^[0-9a-f]{64}$/.test(oldHash)) throw new Error(`could not read ${target}; it was kept`);
  const ready = path.join(path.dirname(target), `.${path.basename(target)}${READY_TAG}${oldHash ? oldHash.slice(0, 16) : ABSENT_HASH}.${newHash.slice(0, 16)}`);
  fs.renameSync(tmpPath, ready);
  syncDir(path.dirname(target));
  return ready;
}

/**
 * Settle a write a crash or a failed write left half done. A ready copy beside
 * the target holds the complete new body. When the target holds what it held
 * before the write, or the new body whole, the copy is removed. Anything else
 * may be part of the new body or a change made since, so both are kept and the
 * error names them. afterFailedWrite: this delivery's own write just failed.
 */
function settleInterruptedWrite(target: string, afterFailedWrite = false): void {
  const dir = path.dirname(target);
  const prefix = `.${path.basename(target)}${READY_TAG}`;
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const m = name.startsWith(prefix) ? /^([0-9a-f]{16})\.([0-9a-f]{16})$/.exec(name.slice(prefix.length)) : null;
    if (!m) continue;
    const ready = path.join(dir, name);
    let present = true;
    try { fs.lstatSync(target); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`could not inspect ${target} (${e}); it was kept`);
      present = false;
    }
    const now = present ? fileHash(target)?.slice(0, 16) ?? null : ABSENT_HASH;
    if (now === m[1] || now === m[2]) {
      fs.unlinkSync(ready);
      continue;
    }
    const copy = fileHash(ready)?.slice(0, 16) === m[2]
      ? `the complete new body is in ${ready}`
      : `${ready} should hold the new body but does not match its recorded hash`;
    const state = present ? 'may hold only part of the new body' : 'is missing';
    const next = afterFailedWrite ? 'Put' : 'This delivery changed neither file: put';
    throw new Error(`${target} was being rewritten when the write stopped and ${state}; ${copy}. ${next} the body you want at ${target}, delete ${ready}, then try again`);
  }
}

/** Settle after this delivery's write into the target failed; an error names that write's error too. */
function settleAfterFailedWrite(target: string, writeError: unknown): void {
  try {
    settleInterruptedWrite(target, true);
  } catch (s) {
    throw new Error(`writing ${target} failed (${(writeError as Error)?.message ?? writeError}); ${(s as Error)?.message ?? s}`);
  }
}

/** Called when link(2) is refused and the exclusive-create fallback is used. */
type NoLinkNote = (code: string, target: string) => void;

// Codes a filesystem without hard links (FAT, exFAT, some network and FUSE mounts) gives for link(2).
const NO_HARD_LINK = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV']);

/** One log line per delivery the first time a filesystem refuses a hard link. */
function noteNoHardLinks(report: DeliveryReport, log: (msg: string) => void, tag: string): NoLinkNote {
  return (code, target) => {
    if (report.linkFallback) return;
    report.linkFallback = true;
    log(`${tag} The filesystem under ${path.dirname(target)} refused a hard link (${code}); new files in this delivery are created only where no file exists yet`);
  };
}

/**
 * Put a synced temp file's body at an absent target. link(2) refuses a name that
 * appeared meanwhile; where the filesystem has no hard links, an exclusive create
 * does the same. Returns false when something appeared at the target, which is
 * kept. A create that fails halfway removes its own partial file, or keeps it
 * beside the ready copy and throws naming both.
 */
function placeNewFile(tmpPath: string, target: string, bytes: Buffer, noLink: NoLinkNote, grant: (fd: number) => void = () => {}): boolean {
  try {
    fs.linkSync(tmpPath, target);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? '';
    if (code === 'EEXIST') return false;
    if (!NO_HARD_LINK.has(code)) throw e;
    noLink(code, target);
  }
  const ready = markReady(tmpPath, target, null, bodyHash(bytes));
  let fd: number;
  try {
    fd = fs.openSync(target, 'wx', 0o644);
  } catch (e) {
    try { fs.unlinkSync(ready); } catch { /* settled by the next delivery */ }
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
  try {
    try {
      let off = 0;
      while (off < bytes.length) off += fs.writeSync(fd, bytes, off, bytes.length - off);
      try { fs.fchmodSync(fd, 0o644); } catch { /* windows / best effort */ }
      grant(fd);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    let got: Buffer | null = null;
    try { got = fs.readFileSync(target); } catch { /* gone or unreadable: settled below */ }
    if (got && got.length <= bytes.length && bytes.subarray(0, got.length).equals(got)) {
      try { fs.unlinkSync(target); } catch { /* settled below */ }
    }
    settleAfterFailedWrite(target, e);
    throw e;
  }
  try { fs.unlinkSync(ready); } catch { /* settled by the next delivery */ }
  return true;
}

/** Rewrite the target in place from bytes whose ready copy is beside it, then drop the copy. */
function rewriteFromReady(target: string, bytes: Buffer, ready: string): void {
  try {
    overwriteInPlace(target, bytes);
  } catch (e) {
    settleAfterFailedWrite(target, e);
    throw e;
  }
  try { fs.unlinkSync(ready); } catch { /* settled by the next delivery */ }
}

function entryKind(st: fs.Stats): string {
  if (st.isFile()) return 'file';
  if (st.isSymbolicLink()) return 'symlink';
  if (st.isFIFO()) return 'fifo';
  if (st.isSocket()) return 'socket';
  if (st.isBlockDevice() || st.isCharacterDevice()) return 'device';
  return 'entry';
}

type SeedCounts = { delivered: number; kept: number };

function seedSummary(target: string, c: SeedCounts): string {
  if (c.delivered === 0 && c.kept === 0) return `Created empty directory ${target}`;
  if (c.delivered === 0) return `Kept existing directory ${target} (all ${c.kept} files already present)`;
  return `Delivered directory ${target} (${c.delivered} files delivered, ${c.kept} existing kept)`;
}

function dockerDeliverFile(repoSrc: string, target: string, noLink: NoLinkNote, replaceIfHash?: string): string | null {
  return seedRepoFile(repoSrc, target, dockerEnsureDir, () => {}, noLink, replaceIfHash);
}

function dockerDeliverDir(repoSrc: string, target: string, log: (msg: string) => void, noLink: NoLinkNote): SeedCounts {
  const counts: SeedCounts = { delivered: 0, kept: 0 };
  dockerEnsureDir(target);
  for (const entry of fs.readdirSync(repoSrc, { withFileTypes: true })) {
    if (SKIP_DELIVER.has(entry.name)) continue;
    const cs = path.join(repoSrc, entry.name);
    const ct = path.join(target, entry.name);
    if (entry.isDirectory()) {
      const sub = dockerDeliverDir(cs, ct, log, noLink);
      counts.delivered += sub.delivered;
      counts.kept += sub.kept;
    } else if (entry.isFile()) {
      const kept = dockerDeliverFile(cs, ct, noLink);
      if (kept) { counts.kept++; log(`[Docker] Kept existing ${kept} ${ct}`); }
      else counts.delivered++;
    }
  }
  return counts;
}

// What a config target holds: absent, an empty directory, or a file and its hash. Anything else is kept.
function configTargetState(target: string): string {
  let st: fs.Stats;
  try { st = fs.lstatSync(target); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
    throw new Error(`could not inspect ${target} (${e}); it was kept`);
  }
  if (st.isDirectory()) {
    if (fs.readdirSync(target).length) throw new Error(`${target} is a directory; it was kept`);
    return 'empty-dir';
  }
  if (!st.isFile()) throw new Error(`${target} is a ${entryKind(st)}; it was kept`);
  return `file:${fileHash(target)}`;
}

/**
 * Rewrite an existing file through its own inode: a running container's
 * single-file bind follows the inode, and the file keeps its owner. The caller
 * has already written the same bytes to a synced ready copy beside it, so the
 * disk had room for them. If a write fails, the old bytes are put back; a crash
 * leaves the ready copy for settleInterruptedWrite.
 */
function overwriteInPlace(target: string, bytes: Buffer): void {
  const old = fs.readFileSync(target);
  const fd = fs.openSync(target, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`${target} is no longer a file; it was kept`);
    const put = (b: Buffer): void => {
      let off = 0;
      while (off < b.length) off += fs.writeSync(fd, b, off, b.length - off, off);
      fs.ftruncateSync(fd, b.length);
      fs.fsyncSync(fd);
    };
    try {
      put(bytes);
    } catch (e) {
      try { put(old); } catch { /* the error below still reports the file as not written */ }
      throw e;
    }
    try { fs.fchmodSync(fd, 0o644); } catch { /* windows / best effort */ }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Write a config body at `target` (mode 0644) whole or not at all: a temp file
 * beside it, synced, then put in place only while the target still holds what
 * it held when the write began. An existing file is rewritten in place (same
 * inode and owner) and is not touched when it already holds the body. Nothing
 * at the target is removed except an empty directory, which is what Docker
 * creates at a missing file source. On a failed write the target keeps its old
 * body and the temp file is removed; a crash inside the target leaves the ready
 * copy, which the next delivery settles (settleInterruptedWrite).
 */
function writeConfigBody(target: string, body: string, noLink: NoLinkNote): void {
  const dir = path.dirname(target);
  const tmpPrefix = `.${path.basename(target)}.smdb-config.`;
  removeStaleSeedTemps(dir, tmpPrefix);
  settleInterruptedWrite(target);
  const before = configTargetState(target);
  if (before === `file:${bodyHash(body)}`) return;
  const tmpPath = path.join(dir, `${tmpPrefix}${process.pid}.${randomBytes(4).toString('hex')}`);
  const bytes = Buffer.from(body);
  const fd = fs.openSync(tmpPath, 'wx', 0o644);
  try {
    try {
      let off = 0;
      while (off < bytes.length) off += fs.writeSync(fd, bytes, off, bytes.length - off);
      try { fs.fchmodSync(fd, 0o644); } catch { /* windows / best effort */ }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (configTargetState(target) !== before) throw new Error(`${target} changed during the write; it was kept`);
    if (before.startsWith('file:')) {
      rewriteFromReady(target, bytes, markReady(tmpPath, target, before.slice('file:'.length), bodyHash(bytes)));
      return;
    }
    if (before === 'empty-dir') {
      try { fs.rmdirSync(target); } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ENOTEMPTY' || code === 'EEXIST') throw new Error(`${target} is a directory; it was kept`);
        throw e;
      }
    }
    if (!placeNewFile(tmpPath, target, bytes, noLink)) throw new Error(`${target} appeared during the write; it was kept`);
  } finally {
    try { fs.unlinkSync(tmpPath); } catch { /* linked or renamed, or already gone */ }
  }
}

function writeDockerConfig(target: string, body: string, noLink: NoLinkNote): void {
  dockerEnsureDir(path.dirname(target));
  writeConfigBody(target, body, noLink);
}

/** Map a host bind source under hostBotDir back to the manager's local path. */
function hostSrcToLocal(src: string, prefix: string, containerBotDir: string): string {
  return path.join(containerBotDir, src.slice(prefix.length));
}

/**
 * Split a compose volume string into source + dest. Tolerates a Windows
 * drive-letter source (`C:\path` / `C:/path`) whose drive colon is NOT the
 * source:dest separator - critical in docker mode on Windows, where bind sources
 * are absolute host paths. A colon inside ${...} separates nothing.
 */
export function splitDockerVolume(vol: string): { source: string; dest: string } | null {
  const drive = /^[A-Za-z]:[\\/]/.test(vol) ? colonOutsideVariables(vol, 2) : -1;
  const i = drive > 0 ? drive : colonOutsideVariables(vol, 0);
  if (i <= 0) return null;
  const end = colonOutsideVariables(vol, i + 1);
  return { source: vol.slice(0, i), dest: vol.slice(i + 1, end < 0 ? undefined : end) };
}

function colonOutsideVariables(text: string, from: number): number {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    if (text.startsWith('$$', i)) i++;
    else if (text.startsWith('${', i)) { depth++; i++; }
    else if (text[i] === '}' && depth > 0) depth--;
    else if (text[i] === ':' && depth === 0) return i;
  }
  return -1;
}

const STATUS_PAGE_SERVICE = 'status-page';

/**
 * Author the mode of every bind mounted at `target`: read_only on the object
 * form, a ro option on the string form. Returns the services it changed.
 */
export function setBindMode(services: Record<string, Record<string, unknown>>, target: string, readOnly: boolean): string[] {
  const touched: string[] = [];
  for (const [name, service] of Object.entries(services)) {
    if (!service || !Array.isArray(service.volumes)) continue;
    const vols = service.volumes as unknown[];
    for (let i = 0; i < vols.length; i++) {
      const vol = vols[i];
      if (typeof vol === 'string') {
        const s = splitDockerVolume(vol);
        if (!s || s.dest !== target) continue;
        const head = `${s.source}:${s.dest}`;
        if (!vol.startsWith(head)) continue;
        const opts = vol.slice(head.length).replace(/^:/, '').split(',').filter(o => o && o !== 'ro' && o !== 'rw');
        if (readOnly) opts.push('ro');
        vols[i] = opts.length ? `${head}:${opts.join(',')}` : head;
        touched.push(name);
      } else if (vol && typeof vol === 'object') {
        const v = vol as Record<string, unknown>;
        if (v.type === 'volume' || v.target !== target) continue;
        v.read_only = readOnly;
        touched.push(name);
      }
    }
  }
  return touched;
}

/** Author each config file's read-only choice on the binds the compose declares for it; an unset choice keeps the compose's mode. */
export function setDeclaredBindModes(composeContent: string, files: Array<{ path: string; readOnly?: boolean }>): string {
  const chosen = files.filter(f => typeof f.readOnly === 'boolean');
  if (chosen.length === 0) return composeContent;
  const compose = parseDocument(composeContent).toJSON() as Record<string, unknown>;
  const services = compose.services as Record<string, Record<string, unknown>> | undefined;
  if (!services) return composeContent;
  for (const f of chosen) setBindMode(services, f.path, f.readOnly as boolean);
  return stringify(compose, { lineWidth: 0 });
}

/** The mode the compose gives the binds at `target`: undefined when none is there, they disagree, or the compose does not parse. */
export function declaredBindReadOnly(composeContent: string, target: string): boolean | undefined {
  let services: Record<string, Record<string, unknown>> | undefined;
  try {
    services = (parseDocument(composeContent).toJSON() as Record<string, unknown> | null)?.services as typeof services;
  } catch {
    return undefined;
  }
  const modes = new Set<boolean>();
  for (const service of Object.values(services || {})) {
    if (!service || !Array.isArray(service.volumes)) continue;
    for (const vol of service.volumes as unknown[]) {
      if (typeof vol === 'string') {
        const s = splitDockerVolume(vol);
        if (!s || s.dest !== target) continue;
        const head = `${s.source}:${s.dest}`;
        if (!vol.startsWith(head)) continue;
        modes.add(vol.slice(head.length).replace(/^:/, '').split(',').includes('ro'));
      } else if (vol && typeof vol === 'object') {
        const v = vol as Record<string, unknown>;
        if (v.type === 'volume' || v.target !== target) continue;
        modes.add(v.read_only === true);
      }
    }
  }
  return modes.size === 1 ? [...modes][0] : undefined;
}

/**
 * Every bind source of the compose that covers or sits inside dir, relative to
 * dir ('' for dir itself or a parent of it), for configFileSources' `taken`.
 */
function boundSourcesIn(services: Record<string, Record<string, unknown>>, dir: string): string[] {
  const norm = (p: string): string => path.posix.normalize(p.replace(/\\/g, '/')).replace(/\/+$/, '');
  const base = norm(dir);
  const taken: string[] = [];
  for (const svc of Object.values(services)) {
    if (!Array.isArray(svc.volumes)) continue;
    for (const v of svc.volumes as unknown[]) {
      let src: string | null = null;
      if (typeof v === 'string') { const s = splitDockerVolume(v); if (s) src = s.source; }
      else if (v && typeof v === 'object') { const o = v as Record<string, unknown>; if (typeof o.source === 'string' && o.type !== 'volume') src = o.source; }
      if (!src) continue;
      const clean = norm(src);
      if (clean === base || base.startsWith(clean + '/')) taken.push('');
      else if (clean.startsWith(base + '/')) taken.push(clean.slice(base.length + 1));
    }
  }
  return taken;
}

/**
 * A bind source with its . and .. segments resolved, so a comparison with a folder sees where it leads. One with .. after
 * a variable stays as it is written: the value decides what the .. takes away.
 */
function resolvedSource(source: string): string {
  if (/\$.*\/\.\.(\/|$)/.test(source.replace(/\$\$/g, ''))) return source;
  return /\/\.\.?(\/|$)/.test(source) ? path.posix.normalize(source) : source;
}

/**
 * One volume entry of a service. source is null when the entry is no bind (a named volume, an anonymous one, a tmpfs),
 * else resolvedSource of what the entry says; written is the length of the source as the entry says it.
 */
interface ComposeMount { service: string; volumes: unknown[]; index: number; source: string | null; written: number; target: string }

function composeMounts(services: Record<string, Record<string, unknown>>): ComposeMount[] {
  const out: ComposeMount[] = [];
  for (const [service, def] of Object.entries(services)) {
    if (!def || !Array.isArray(def.volumes)) continue;
    const volumes = def.volumes as unknown[];
    volumes.forEach((vol, index) => {
      if (typeof vol === 'string') {
        const s = splitDockerVolume(vol);
        const bind = !!s && /^([/.~$]|[A-Za-z]:[\\/])/.test(s.source);
        out.push({ service, volumes, index, source: bind ? resolvedSource(s!.source) : null, written: s?.source.length ?? 0, target: s ? s.dest : vol });
      } else if (vol && typeof vol === 'object') {
        const v = vol as Record<string, unknown>;
        if (typeof v.target !== 'string') return;
        const bind = typeof v.source === 'string' && (v.type === undefined || v.type === 'bind');
        out.push({ service, volumes, index, source: bind ? resolvedSource(v.source as string) : null, written: 0, target: v.target });
      }
    });
  }
  return out;
}

/** The bot's own folder in CasaOS mode, as the compose names it. */
export function casaosBotDir(appName: string): string {
  return `${getPCSEnvironment().DATA_ROOT}/AppData/${appName}`;
}

function folderPrefix(botFolder: string): string {
  return botFolder.replace(/\/+$/, '') + '/';
}

/** True for a source under folder with a variable left in it: only compose knows where that leads. */
function leftToCompose(source: string, folder: string): boolean {
  return source.slice(folder.length).includes('$');
}

/** True for the bot's folder itself and for everything in it, as far as the manager can tell. */
function inBotFolder(source: string, prefix: string): boolean {
  return `${source}/`.startsWith(prefix) && !leftToCompose(source, prefix);
}

function ownFile(source: string | null, prefix: string): source is string {
  return source !== null && source.startsWith(prefix) && inBotFolder(source, prefix);
}

/**
 * True when nothing is at a source the manager can see: one beside the bot's folder (prefix), which the manager itself
 * reads at localBotDir. A source elsewhere on the host, or one with a variable, is never called missing.
 */
function missingSource(source: string, prefix: string, localBotDir: string): boolean {
  const root = `${path.posix.dirname(prefix)}/`;
  if (source.includes('$') || !source.startsWith(root)) return false;
  try {
    return !fs.lstatSync(path.join(path.dirname(localBotDir), source.slice(root.length)), { throwIfNoEntry: false });
  } catch {
    return false;
  }
}

/** The binds that mount a file from outside the bot's own folder (prefix) exactly at target. */
function outsideFileBinds(mounts: ComposeMount[], target: string, prefix: string): ComposeMount[] {
  return mounts.filter(m => m.target === target && m.source !== null && !inBotFolder(m.source, prefix) && !/[\\/]$/.test(m.source));
}

/**
 * The binds from outside that a config file the operator edited replaces: the app service's own with every bind of
 * that same source, or all of them when no service has the path from the bot's folder and the app service lacks it.
 */
function replaceableBinds(mounts: ComposeMount[], appService: string | null, target: string, prefix: string): ComposeMount[] {
  const outside = outsideFileBinds(mounts, target, prefix);
  const app = outside.filter(m => m.service === appService);
  if (app.length > 0) return outside.filter(m => app.some(a => a.source === m.source));
  return mounts.some(m => m.target === target && (m.service === appService || ownFile(m.source, prefix))) ? [] : outside;
}

/**
 * The files in the bot's folder that other services mount at target while the app service has it from outside, or has
 * the delivered file that took that bind's place. They get the stored text too.
 */
function siblingFiles(mounts: ComposeMount[], appService: string | null, target: string, prefix: string): string[] {
  const at = mounts.filter(m => m.target === target);
  const app = at.filter(m => m.service === appService);
  const outside = outsideFileBinds(app, target, prefix).length > 0;
  if (!outside && !app.some(m => m.source?.startsWith(`${prefix}${CONFIG_SOURCE_DIR}/`))) return [];
  return [...new Set(at.flatMap(m => ownFile(m.source, prefix) && !app.some(a => a.source === m.source) ? [m.source] : []))];
}

function noteFailed(report: DeliveryReport, file: string): void {
  if (!report.failed.includes(file)) report.failed.push(file);
}

function readMounts(composeContent: string, botFolder: string): { services: Record<string, Record<string, unknown>>; appService: string | null; mounts: ComposeMount[]; prefix: string } {
  const compose = (parseDocument(composeContent).toJSON() || {}) as Record<string, unknown>;
  const services = (compose.services || {}) as Record<string, Record<string, unknown>>;
  return {
    services, appService: getAppServiceName(compose), mounts: composeMounts(services),
    prefix: folderPrefix(botFolder),
  };
}

/**
 * Of paths, the ones where the text of a config file decides whether a bind from outside is replaced, with whether the
 * app service has that bind. A bind whose source is missing (missingSource) is replaced whatever the text is, unless the
 * file cannot be mounted from the bot's folder.
 */
export function outsideConfigBinds(composeContent: string, paths: string[], botFolder: string, localBotDir: string = botFolder): Map<string, boolean> {
  const out = new Map<string, boolean>();
  if (paths.length === 0) return out;
  const { services, appService, mounts, prefix } = readMounts(composeContent, botFolder);
  const taken = boundSourcesIn(services, botFolder);
  for (const p of paths) {
    const refused = 'refused' in configFileSources([p], taken).get(p)!;
    const binds = replaceableBinds(mounts, appService, p, prefix).filter(m => refused || !missingSource(m.source!, prefix, localBotDir));
    if (binds.length > 0) out.set(p, binds.some(m => m.service === appService));
  }
  return out;
}

/** One line per service of a built compose that mounts another file at the path of a delivered config file. */
export function otherConfigReaders(composeContent: string, paths: string[], botFolder: string): string[] {
  if (paths.length === 0) return [];
  const { services, appService, mounts, prefix } = readMounts(composeContent, botFolder);
  const declared = declaredBinds(services, prefix, appService);
  return paths.flatMap(p => mounts
    .filter(m => m.target === p && m.source !== null && declared.has(p) && m.source !== declared.get(p) && !siblingFiles(mounts, appService, p, prefix).includes(m.source))
    .map(m => `service ${m.service} still reads ${p} from ${m.source}`));
}

/**
 * Collect declared bind {target -> hostSource} pairs whose source is under prefix.
 * The app service's own bind wins. A target it binds from outside is left out: its file is mounted by bindConfigFile.
 */
function declaredBinds(services: Record<string, Record<string, unknown>>, prefix: string, appService: string | null): Map<string, string> {
  const map = new Map<string, string>();
  const mounts = composeMounts(services);
  for (const m of [...mounts.filter(x => x.service !== appService), ...mounts.filter(x => x.service === appService)]) {
    if (ownFile(m.source, prefix) && replaceableBinds(mounts, appService, m.target, prefix).length === 0) map.set(m.target, m.source);
  }
  return map;
}

/** Why no config file can be mounted at target on the app service, or null. */
function configTargetTaken(services: Record<string, Record<string, unknown>>, appService: string, target: string, prefix: string): string | null {
  const mounts = composeMounts(services);
  if (outsideFileBinds(mounts, target, prefix).some(m => m.service === appService)) return null;
  const norm = (p: string): string => path.posix.normalize(p).replace(/\/+$/, '');
  const own = mounts.filter(m => m.service === appService);
  const same = own.find(m => norm(m.target) === norm(target));
  if (same) return `the compose already mounts ${same.source ?? 'a volume'} there`;
  const below = own.find(m => norm(m.target).startsWith(norm(target) + '/'));
  return below ? `the compose mounts ${below.target}, and a file cannot hold that path` : null;
}

/**
 * Mount a delivered config file on the app service: its bind from outside is
 * pointed at the file and keeps its form and mode, and without one it gets a
 * bind. The binds of other services in replaceableBinds follow, unless the file
 * holds the repository's text and their source is there. An explicit readOnly wins. The log names the
 * binds replaced and the outside folders mounted over the path. Call
 * configTargetTaken first.
 */
function bindConfigFile(
  services: Record<string, Record<string, unknown>>,
  appService: string,
  file: { path: string; readOnly?: boolean; repoText?: boolean },
  source: string,
  prefix: string,
  localBotDir: string,
  log: (msg: string) => void,
  tag: string,
): void {
  const mounts = composeMounts(services);
  const replaced = replaceableBinds(mounts, appService, file.path, prefix)
    .filter(m => !file.repoText || m.service === appService || missingSource(m.source!, prefix, localBotDir));
  const on = [...new Set([appService, ...replaced.map(m => m.service)])];
  for (const m of replaced) {
    const vol = m.volumes[m.index];
    if (typeof vol === 'string') m.volumes[m.index] = source + vol.slice(m.written);
    else (vol as Record<string, unknown>).source = source;
  }
  if (typeof file.readOnly === 'boolean') setBindMode(services, file.path, file.readOnly);
  if (replaced.length > 0) {
    const from = [...new Set(replaced.map(m => m.source))].join(', ');
    log(`${tag} Bound config ${file.path} on service ${[...new Set(replaced.map(m => m.service))].join(', ')} in place of ${from}`);
  }
  if (!replaced.some(m => m.service === appService)) {
    const app = services[appService];
    if (!Array.isArray(app.volumes)) app.volumes = app.volumes ? [app.volumes] : [];
    (app.volumes as unknown[]).push({ type: 'bind', source, target: file.path, read_only: file.readOnly !== false });
    log(`${tag} Bound config ${file.path} on service ${appService}`);
  }

  for (const service of Object.keys(services)) {
    const own = mounts.filter(m => m.service === service);
    if (own.some(m => m.target === file.path)) continue;
    const folder = own
      .filter(m => file.path.startsWith(m.target.replace(/\/+$/, '') + '/'))
      .sort((a, b) => b.target.length - a.target.length)[0];
    if (!folder?.source || inBotFolder(folder.source, prefix)) continue;
    log(on.includes(service)
      ? `${tag} Config ${file.path} is mounted inside ${folder.target}, which the compose mounts from ${folder.source}: a file of that name there is not read`
      : `${tag} Warning: service ${service} does not get config ${file.path}: it has ${folder.source} mounted at ${folder.target}, and the file is mounted on service ${on.join(', ')}`);
  }
}

/**
 * Whether a build puts the repository's text at a bind of the bot's folder where one was delivered before and another text,
 * or none, is now; `restore` as prepareDockerBotFiles takes it.
 */
export function restoresRepoText(composeContent: string, repoPath: string, restore: Record<string, string>, botFolder: string, localBotDir: string): boolean {
  const { mounts, prefix } = readMounts(composeContent, botFolder);
  return mounts.some(({ source }) => {
    if (!ownFile(source, prefix)) return false;
    const target = hostSrcToLocal(source, prefix, localBotDir);
    const delivered = restore[target] ?? restore[source];
    if (!delivered) return false;
    const inRepo = path.join(repoPath, source.slice(prefix.length));
    const repoSrc = fs.existsSync(inRepo) ? inRepo : findConfigTemplate(inRepo);
    if (!repoSrc) return false;
    return fs.existsSync(target) ? fileHash(target) === delivered && fileHash(repoSrc) !== delivered : true;
  });
}

/** The hash of the repository's own text of each file that the compose mounts from the bot's folder, by its path in the container. */
export function repoTexts(composeContent: string, repoPath: string, botFolder: string): Record<string, string> {
  const { mounts, prefix } = readMounts(composeContent, botFolder);
  const out: Record<string, string> = {};
  for (const { source, target } of mounts) {
    if (!ownFile(source, prefix)) continue;
    const inRepo = path.join(repoPath, source.slice(prefix.length));
    const repoSrc = fs.existsSync(inRepo) ? inRepo : findConfigTemplate(inRepo);
    const hash = repoSrc && fileHash(repoSrc);
    if (hash) out[target] = hash;
  }
  return out;
}

/**
 * The files of the bot's folder that the compose mounts at these paths of settings files and that have a text of the
 * repository, as a delivery names them in its record.
 */
export function boundRepoFiles(composeContent: string, repoPath: string, paths: string[], botFolder: string, localBotDir: string): string[] {
  const texts = repoTexts(composeContent, repoPath, botFolder);
  const { mounts, prefix } = readMounts(composeContent, botFolder);
  return [...new Set(mounts
    .filter(m => ownFile(m.source, prefix) && paths.includes(m.target) && Object.prototype.hasOwnProperty.call(texts, m.target))
    .map(m => (localBotDir === botFolder ? m.source! : hostSrcToLocal(m.source!, prefix, localBotDir))))];
}

/**
 * The paths of the settings files that no start writes any more, while the host still has the text delivered last, or none:
 * only a build puts the repository's own text back. `texts`: that text as repoTexts gave it to the build of this compose.
 * `on`: the paths of the files that are on. `delivered` as readDeliveredOverrides gives it. `unread`: the paths whose text on
 * the host does not read. `unknown`: the ones where it is another text than the repository's and nothing tells whose.
 */
export function leftDeliveredTexts(composeContent: string, texts: Record<string, string>, on: string[], delivered: { record: Record<string, string>; unknown: string[] }, botFolder: string, localBotDir: string): { left: string[]; unread: string[]; unknown: string[] } {
  const { mounts, prefix } = readMounts(composeContent, botFolder);
  const written = new Set(mounts.filter(m => on.includes(m.target)).map(m => m.source));
  const left = new Set<string>();
  const unread = new Set<string>();
  const unknown = new Set<string>();
  for (const { source, target } of mounts) {
    if (!ownFile(source, prefix) || written.has(source) || !Object.prototype.hasOwnProperty.call(texts, target)) continue;
    const local = hostSrcToLocal(source, prefix, localBotDir);
    if (delivered.unknown.includes(local) || delivered.unknown.includes(source)) {
      if (fileHash(local) !== texts[target]) unknown.add(target);
      continue;
    }
    const last = delivered.record[local] ?? delivered.record[source];
    if (!last || last === texts[target]) continue;
    const now = fs.existsSync(local) ? fileHash(local) : last;
    if (now === null) unread.add(target);
    else if (now === last) left.add(target);
  }
  return { left: [...left], unread: [...unread], unknown: [...unknown] };
}

/**
 * Docker-mode equivalent of createVolumeDirectories + applyUserConfigOverrides +
 * addConfigFileBinds + writeConfigFiles, using Node fs against the bot's own data
 * dir (no /DATA). Expects a compose whose relative binds were
 * already rewritten to absolute host paths under hostBotDir (processComposeForDocker).
 * Returns the (possibly modified) compose content with config-file binds added.
 * `restore` maps local paths of overrides an earlier build delivered to their
 * body hash: such a file still holding that body gets the repo template again.
 */
export function prepareDockerBotFiles(
  composeContent: string,
  containerBotDir: string,
  hostBotDir: string,
  repoPath: string | null,
  configFiles: Array<{ path: string; body: string; readOnly?: boolean; repoText?: boolean; leftToRepo?: boolean }>,
  logFn?: (msg: string) => void,
  report: DeliveryReport = newDeliveryReport(),
  restore: Record<string, string> = {},
  droppedGatewayBinds: string[] = [],
): string {
  const log = logFn || ((msg: string) => console.log(`[Docker] ${msg}`));
  const noLink = noteNoHardLinks(report, log, '[Docker]');
  let compose: Record<string, unknown>;
  try {
    compose = parseDocument(composeContent).toJSON() as Record<string, unknown>;
  } catch (err) {
    log(`[Docker] Warning: could not parse the compose to prepare its files: ${err}`);
    report.failed.push('the compose file (unparseable)');
    return composeContent;
  }
  const services = compose.services as Record<string, Record<string, unknown>> | undefined;
  if (!services) return composeContent;

  const prefix = hostBotDir.replace(/\/+$/, '') + '/';

  // 1. Create (and deliver repo content for) every bind source under hostBotDir.
  const seen = new Set<string>();
  for (const service of Object.values(services)) {
    if (!Array.isArray(service.volumes)) continue;
    for (const vol of service.volumes as unknown[]) {
      let src: string | null = null;
      if (typeof vol === 'string') { const s = splitDockerVolume(vol); if (s) src = s.source; }
      else if (vol && typeof vol === 'object') { const v = vol as Record<string, unknown>; if (typeof v.source === 'string' && v.type !== 'volume') src = v.source; }
      if (src) src = resolvedSource(src);
      if (!src || !src.startsWith(prefix) || leftToCompose(src, prefix) || seen.has(src)) continue;
      seen.add(src);
      const target = hostSrcToLocal(src, prefix, containerBotDir);
      try {
        const rel = src.slice(prefix.length);
        let repoSrc: string | null = null;
        if (repoPath && rel) {
          const cand = path.join(repoPath, rel);
          if (fs.existsSync(cand)) repoSrc = cand;
          else repoSrc = findConfigTemplate(cand);
        }
        if (repoSrc && fs.statSync(repoSrc).isFile()) {
          const kept = dockerDeliverFile(repoSrc, target, noLink, restore[target]);
          if (kept) {
            log(`[Docker] Kept existing ${kept} ${target}`);
            const h = fileHash(target);
            if (h && h === fileHash(repoSrc)) report.delivered[target] = h;
          } else {
            (report.seeded ??= []).push(target);
            const h = fileHash(target);
            if (h) report.delivered[target] = h;
            log(restore[target] ? `[Docker] Restored the repo template at ${target}` : `[Docker] Delivered file ${target}`);
          }
        }
        else if (repoSrc && fs.statSync(repoSrc).isDirectory()) log(`[Docker] ${seedSummary(target, dockerDeliverDir(repoSrc, target, log, noLink))}`);
        else if (!fs.statSync(target, { throwIfNoEntry: false })?.isFile()) dockerEnsureDir(target);
      } catch (err) {
        log(`[Docker] Warning: could not prepare ${target}: ${err}`);
        report.failed.push(target);
      }
    }
  }

  // 2. Config files: overwrite an existing declared bind, else add a new bind.
  if (configFiles.length) {
    const targetName = getAppServiceName(compose);
    const declared = declaredBinds(services, prefix, targetName);
    const targetSvc = targetName && targetName !== STATUS_PAGE_SERVICE ? services[targetName] : undefined;
    const sources = configFileSources(
      configFiles.filter(cf => !cf.leftToRepo && !declared.has(cf.path) && !droppedGatewayBinds.includes(cf.path)).map(cf => cf.path),
      boundSourcesIn(services, hostBotDir),
    );
    for (const cf of configFiles) {
      if (droppedGatewayBinds.includes(cf.path)) {
        log(`[Docker] Skipped config ${cf.path}: its gateway service is not deployed`);
        continue;
      }
      const existing = declared.get(cf.path);
      for (const own of [...(existing ? [existing] : []), ...siblingFiles(composeMounts(services), targetName, cf.path, prefix)]) {
        const local = hostSrcToLocal(own, prefix, containerBotDir);
        try {
          const known = { ...restore, ...report.delivered };
          const keep = report.seeded?.includes(local) ? null : keepExistingConfig(local, cf.body, known);
          if (keep?.failed && !cf.leftToRepo) {
            log(`[Docker] Kept existing ${local} for config ${cf.path}: ${keep.why}. Move it away or copy it into the config editor, then build again`);
            noteFailed(report, cf.path);
            continue;
          }
          if (keep) {
            log(`[Docker] Kept existing ${local} for config ${cf.path}: ${keep.why}`);
            if (!keep.failed) report.delivered[local] = known[local];
          } else {
            writeDockerConfig(local, cf.body, noLink);
            report.delivered[local] = bodyHash(cf.body);
            log(`[Docker] Applied config ${cf.path}`);
          }
        } catch (err) {
          log(`[Docker] Warning: could not write config ${cf.path}: ${err}`);
          noteFailed(report, cf.path);
        }
      }
      if (cf.leftToRepo) continue;
      if (existing) {
        if (typeof cf.readOnly === 'boolean') setBindMode(services, cf.path, cf.readOnly);
      } else if (targetName && targetSvc) {
        const taken = configTargetTaken(services, targetName, cf.path, prefix);
        if (taken) {
          log(`[Docker] Warning: config ${cf.path} not bound: ${taken}`);
          noteFailed(report, cf.path);
          continue;
        }
        const src = sources.get(cf.path);
        if (!src || 'refused' in src) {
          log(`[Docker] Warning: config ${cf.path} not bound: ${src && 'refused' in src ? src.refused : 'no host file for it'}`);
          noteFailed(report, cf.path);
          continue;
        }
        const hostSrc = `${prefix}${src.rel}`;
        const local = path.join(containerBotDir, src.rel);
        try {
          const keep = keepExistingConfig(local, cf.body, restore);
          if (keep?.failed) {
            log(`[Docker] Kept existing ${local} for config ${cf.path}: ${keep.why}. Move it away or copy it into the config editor, then build again`);
            noteFailed(report, cf.path);
            continue;
          }
          if (keep) {
            log(`[Docker] Kept existing ${local} for config ${cf.path}: ${keep.why}`);
            report.delivered[local] = restore[local];
          } else {
            writeDockerConfig(local, cf.body, noLink);
            report.delivered[local] = bodyHash(cf.body);
          }
        } catch (err) {
          log(`[Docker] Warning: could not write config ${cf.path}: ${err}`);
          noteFailed(report, cf.path);
          continue;
        }
        bindConfigFile(services, targetName, cf, hostSrc, prefix, containerBotDir, log, '[Docker]');
      } else {
        log(`[Docker] Warning: config ${cf.path} not bound: the compose has no app service to mount it on`);
        report.failed.push(cf.path);
      }
    }
  }

  fixDockerBotOwnership(containerBotDir, log);
  return stringify(compose, { lineWidth: 0 });
}

/**
 * Re-write the bot's bind-mounted config files from current stored bodies on start
 * (docker mode), WITHOUT touching the compose - mirrors redeliverConfigFiles. The
 * binds already exist from the build; this only refreshes the host source files.
 */
export function redeliverDockerConfigFiles(
  composeContent: string,
  containerBotDir: string,
  hostBotDir: string,
  configFiles: Array<{ path: string; body: string; leftToRepo?: boolean }>,
  report: DeliveryReport = newDeliveryReport(),
  delivered: Record<string, string> = {},
  logFn?: (msg: string) => void,
): DeliveryReport {
  if (!configFiles.length) return report;
  const log = logFn || ((msg: string) => console.log(`[Docker] ${msg}`));
  const noLink = noteNoHardLinks(report, log, '[Docker]');
  let compose: Record<string, unknown>;
  try { compose = parseDocument(composeContent).toJSON() as Record<string, unknown>; } catch {
    report.failed.push(...configFiles.map(c => c.path));
    return report;
  }
  const services = (compose.services || {}) as Record<string, Record<string, unknown>>;
  const prefix = hostBotDir.replace(/\/+$/, '') + '/';
  const appService = getAppServiceName(compose);
  const mounts = composeMounts(services);
  const declared = declaredBinds(services, prefix, appService);
  for (const cf of configFiles) {
    const src = declared.get(cf.path);
    if (!src && !cf.leftToRepo) report.unbound.push(cf.path);
    for (const own of [...(src ? [src] : []), ...siblingFiles(mounts, appService, cf.path, prefix)]) {
      const local = hostSrcToLocal(own, prefix, containerBotDir);
      try {
        const keep = keepExistingConfig(local, cf.body, delivered);
        if (keep) {
          const failed = keep.failed && !cf.leftToRepo;
          log(`[Docker] Kept existing ${local} for config ${cf.path}: ${keep.why}${failed ? '. Move it away or copy it into the config editor, then start again' : ''}`);
          if (failed) noteFailed(report, cf.path);
          else if (!keep.failed) report.delivered[local] = delivered[local];
          continue;
        }
        writeDockerConfig(local, cf.body, noLink);
        report.delivered[local] = bodyHash(cf.body);
      } catch (err) {
        log(`[Docker] Warning: could not write config ${cf.path}: ${err}`);
        noteFailed(report, cf.path);
      }
    }
  }
  return report;
}

/** A data folder set aside or being built by Start on a new database or Put back; the ownership walks never enter it. */
const KEPT_FOLDER_RE = /^data\.(kept|new)-/;

/**
 * Docker-mode ownership fix. The root manager delivers bot files root-owned, but the
 * bot service runs as the injected PUID:PGID, so without this it hits EACCES on the
 * first in-place write to a delivered file. Reassigns ONLY root-owned paths (the Node
 * equivalent of `chown -R --from=root`), so a service that took its own bind dir
 * (e.g. Postgres -> uid 999) is left alone. The CasaOS equivalent is
 * fixPostDeployOwnership, which sweeps the app dir and the metadata dir after a
 * deploy; both reach the files directly, because the manager bind-mounts them.
 */
export function fixDockerBotOwnership(containerBotDir: string, logFn?: (msg: string) => void): void {
  if (process.platform === 'win32') return;   // bind-mount ownership is virtualized on Docker Desktop
  const log = logFn || ((msg: string) => console.log(`[Docker] ${msg}`));
  const pcs = getPCSEnvironment();
  const uid = parseInt(pcs.PUID, 10);
  const gid = parseInt(pcs.PGID, 10);
  if (!Number.isInteger(uid) || !Number.isInteger(gid)) return;
  if (!fs.existsSync(containerBotDir)) return;

  let fixed = 0;
  const walk = (p: string): void => {
    let st: fs.Stats;
    try { st = fs.lstatSync(p); } catch { return; }
    if (st.uid === 0) {
      try { (st.isSymbolicLink() ? fs.lchownSync : fs.chownSync)(p, uid, gid); fixed++; }
      catch { /* best effort */ }
    }
    if (st.isDirectory()) {
      let entries: string[] = [];
      try { entries = fs.readdirSync(p); } catch { return; }
      for (const e of entries) if (!KEPT_FOLDER_RE.test(e)) walk(path.join(p, e));
    }
  };
  walk(containerBotDir);
  if (fixed) log(`[Docker] Fixed ownership of ${fixed} root-owned path(s) -> ${uid}:${gid}`);
}

/**
 * Hand a path the manager just wrote to the app's uid, optionally setting its
 * mode. The manager runs as root with the AppData root mounted, so this reaches
 * every app's files directly and needs no platform service.
 *
 * Only ROOT-owned entries are reassigned: a service that chowned its own bind
 * mount to its runtime user (Postgres and its uid-999 0700 data dir) must be
 * left alone, or it comes back to a permission error.
 */
let warnedNonNumericIds = false;

export function grantToApp(
  target: string,
  opts: { recursive?: boolean; mode?: string; log?: (msg: string) => void } = {},
): void {
  if (process.platform === 'win32') return;   // bind-mount ownership is virtualized on Docker Desktop
  const pcs = getPCSEnvironment();
  const uid = parseInt(pcs.PUID, 10);
  const gid = parseInt(pcs.PGID, 10);
  const warn = opts.log || ((msg: string) => console.warn(msg));

  // A silent ownership failure surfaces much later as the bot hitting EACCES on
  // its own files, so say it here instead. The PUID/PGID complaint is about the
  // environment, not the path, so it is said once per process rather than once
  // per delivered file.
  let failure: string | null = null;
  const ownable = Number.isInteger(uid) && Number.isInteger(gid);
  if (!ownable && !warnedNonNumericIds) {
    warnedNonNumericIds = true;
    warn(`[PCS] Warning: PUID/PGID are not numeric (${pcs.PUID}:${pcs.PGID}), delivered files are left owned by root`);
  }

  const chownRootOwned = (p: string): void => {
    let st: fs.Stats;
    try { st = fs.lstatSync(p); } catch { return; }
    if (st.uid === 0) {
      try { (st.isSymbolicLink() ? fs.lchownSync : fs.chownSync)(p, uid, gid); }
      catch (e) { if (!failure) failure = `${p}: ${e}`; }
    }
    if (opts.recursive && st.isDirectory()) {
      let entries: string[] = [];
      try { entries = fs.readdirSync(p); } catch { return; }
      for (const e of entries) if (!KEPT_FOLDER_RE.test(e)) chownRootOwned(path.join(p, e));
    }
  };
  if (ownable) chownRootOwned(target);

  // Only the named target: a recursive chown carries no single right mode
  // (directories need the execute bit that files must not have). chmod follows
  // a symlink where lchown above does not, so a planted link is left alone
  // rather than having its target's mode changed.
  if (opts.mode !== undefined) {
    try {
      if (!fs.lstatSync(target).isSymbolicLink()) fs.chmodSync(target, parseInt(opts.mode, 8));
    } catch (e) { if (!failure) failure = `${target} mode ${opts.mode}: ${e}`; }
  }

  if (failure) warn(`[PCS] Warning: could not set ownership or mode (${failure})`);
}

/**
 * Hand an OPEN file to the app's uid. Chowning the fd rather than the path is
 * what makes this safe against a component being swapped after the path was
 * checked: the inode is already pinned, so the change cannot be redirected.
 */
export function grantFd(fd: number, log?: (msg: string) => void): void {
  if (process.platform === 'win32') return;   // bind-mount ownership is virtualized on Docker Desktop
  const pcs = getPCSEnvironment();
  const uid = parseInt(pcs.PUID, 10);
  const gid = parseInt(pcs.PGID, 10);
  const warn = log || ((msg: string) => console.warn(msg));

  if (!Number.isInteger(uid) || !Number.isInteger(gid)) {
    if (!warnedNonNumericIds) {
      warnedNonNumericIds = true;
      warn(`[PCS] Warning: PUID/PGID are not numeric (${pcs.PUID}:${pcs.PGID}), delivered files are left owned by root`);
    }
    return;
  }
  try {
    if (fs.fstatSync(fd).uid === 0) fs.fchownSync(fd, uid, gid);
  } catch (e) {
    warn(`[PCS] Warning: could not set ownership on the written file (${e})`);
  }
}

/**
 * mkdir -p that hands every level it actually had to create to the app. Node
 * reports the FIRST directory created, so the recursive grant starts there and
 * never touches pre-existing parents.
 */
function mkdirForApp(dirPath: string, log?: (msg: string) => void): void {
  const created = fs.mkdirSync(dirPath, { recursive: true, mode: 0o755 });
  if (created) grantToApp(created, { recursive: true, log });
}

// ─── Volume Directory Creation ─────────────────────────────────────────────

function ownedByOther(dirPath: string): boolean {
  try {
    const uid = fs.lstatSync(dirPath).uid;
    return uid !== 0 && uid !== parseInt(getPCSEnvironment().PUID, 10);
  } catch {
    return true;
  }
}

/**
 * Ensure a volume directory exists under AppData with platform ownership.
 * Non-recursive (contents are never re-chowned). `preserveExisting` (default)
 * skips an already-present dir, so a service that took ownership of its bind mount
 * (e.g. Postgres chowning its data dir to uid 999, mode 0700) is never clobbered
 * on redeploy. `mode` lets a delivered dir a container must write to be made
 * group-writable (e.g. a Lavalink plugins dir it downloads into at startup, with
 * the PGID group from joinAppGroup). With preserveExisting false, an existing
 * dir owned by neither root nor PUID still keeps its owner and mode.
 */
function ensureVolumeDir(
  dirPath: string,
  mode = '755',
  preserveExisting = true,
  log?: (msg: string) => void,
): void {
  if (fs.existsSync(dirPath)) {
    if (preserveExisting || ownedByOther(dirPath)) return;
  }
  mkdirForApp(dirPath, log);
  grantToApp(dirPath, { mode, log });
}

// Repo entries never delivered into a bind mount (heavy / irrelevant).
const SKIP_DELIVER = new Set(['node_modules', '.git']);

/**
 * Copy a repo file to its AppData bind target (parent dir created first), so a
 * compose that bind-mounts a config file from the repo (e.g. application.yml)
 * actually delivers it instead of Docker auto-creating an empty directory.
 * Seed semantics (seedRepoFile): an already-present target is left untouched, so
 * a redeploy never reverts a file the running app or the operator has changed.
 */
async function deliverRepoFile(repoSrc: string, target: string, log: (msg: string) => void, noLink: NoLinkNote, replaceIfHash?: string): Promise<string | null> {
  return seedRepoFile(repoSrc, target, (dir) => ensureVolumeDir(dir, '755', true, log), (fd) => grantFd(fd, log), noLink, replaceIfHash);
}

/**
 * Recursively copy a repo directory to its AppData bind target.
 */
async function deliverRepoDir(repoSrc: string, target: string, log: (msg: string) => void, noLink: NoLinkNote): Promise<SeedCounts> {
  const counts: SeedCounts = { delivered: 0, kept: 0 };
  // A repo-provided bind dir is app-managed and a foreign-uid container may need
  // to write into it (e.g. Lavalink downloading plugin jars): it is group-writable,
  // and joinAppGroup gives that container the group.
  ensureVolumeDir(target, '775', false, log);
  for (const entry of fs.readdirSync(repoSrc, { withFileTypes: true })) {
    if (SKIP_DELIVER.has(entry.name)) continue;
    const childRepo = path.join(repoSrc, entry.name);
    const childTarget = `${target}/${entry.name}`;
    if (entry.isDirectory()) {
      const sub = await deliverRepoDir(childRepo, childTarget, log, noLink);
      counts.delivered += sub.delivered;
      counts.kept += sub.kept;
    } else if (entry.isFile()) {
      const kept = await deliverRepoFile(childRepo, childTarget, log, noLink);
      if (kept) { counts.kept++; log(`[PCS] Kept existing ${kept} ${childTarget}`); }
      else counts.delivered++;
    }
  }
  return counts;
}

/**
 * Prepare every AppData bind-mount path a compose declares. A path that maps from
 * a file/dir present in the cloned repo is delivered (copied) so repo-provided
 * config is not lost and a file mount is not mkdir'd as a directory; a path with
 * no repo counterpart (e.g. a database data dir) is created empty. A source
 * outside the bot's folder mounted at one of filePaths is a file: no folder is
 * made in its place.
 */
export async function createVolumeDirectories(
  composeContent: string,
  appName: string,
  repoPath: string | null,
  logFn?: (msg: string) => void,
  report: DeliveryReport = newDeliveryReport(),
  restore: Record<string, string> = {},
  filePaths: string[] = [],
): Promise<DeliveryReport> {
  const log = logFn || ((msg: string) => console.log(`[PCS] ${msg}`));
  const noLink = noteNoHardLinks(report, log, '[PCS]');
  const pcs = getPCSEnvironment();

  let compose: Record<string, unknown>;
  try {
    compose = parseDocument(composeContent).toJSON() as Record<string, unknown>;
  } catch {
    log('[PCS] Failed to parse compose for volume directory creation');
    report.failed.push('the compose file (unparseable)');
    return report;
  }

  const services = compose.services as Record<string, Record<string, unknown>> | undefined;
  if (!services) return report;

  const appDataPrefix = `${pcs.DATA_ROOT}/AppData`;
  const appDir = `${appDataPrefix}/${appName}`;
  const sources = new Set<string>();

  for (const service of Object.values(services)) {
    if (!Array.isArray(service.volumes)) continue;
    for (const volume of service.volumes) {
      let source: string | null = null;
      if (typeof volume === 'string') {
        const s = splitDockerVolume(volume);
        if (s) source = s.source;
      } else if (volume && typeof volume === 'object') {
        const vol = volume as Record<string, unknown>;
        if (typeof vol.source === 'string' && vol.type !== 'volume') source = vol.source;
      }
      if (source) source = resolvedSource(source);
      if (source && source.startsWith(appDataPrefix) && !leftToCompose(source, appDataPrefix)) sources.add(source);
    }
  }
  const mounts = composeMounts(services);
  for (const m of filePaths.flatMap(p => outsideFileBinds(mounts, p, `${appDir}/`))) {
    if (sources.delete(m.source!) && !fs.existsSync(m.source!)) {
      log(`[PCS] No file is at ${m.source}, which the compose mounts as the config file ${m.target}; nothing was created there`);
    }
  }

  for (const target of sources) {
    try {
      // If this bind maps from content inside the cloned repo, deliver it.
      // Containment: path.resolve normalizes any `..`, and we require the result
      // to stay within the repo so a crafted source cannot read outside it.
      let repoSrc: string | null = null;
      if (repoPath && target.startsWith(`${appDir}/`)) {
        const repoRoot = path.resolve(repoPath);
        const candidate = path.resolve(repoPath, target.slice(appDir.length + 1));
        if (candidate.startsWith(repoRoot + path.sep)) {
          if (fs.existsSync(candidate)) repoSrc = candidate;
          else repoSrc = findConfigTemplate(candidate);   // gitignored config shipped as a template
        }
      }

      if (repoSrc && fs.statSync(repoSrc).isFile()) {
        const kept = await deliverRepoFile(repoSrc, target, log, noLink, restore[target]);
        if (kept) {
          log(`[PCS] Kept existing ${kept} at volume path: ${target}`);
          const h = fileHash(target);
          if (h && h === fileHash(repoSrc)) report.delivered[target] = h;
        } else {
          (report.seeded ??= []).push(target);
          const h = fileHash(target);
          if (h) report.delivered[target] = h;
          log(restore[target] ? `[PCS] Restored the repo template at volume path: ${target}` : `[PCS] Delivered file to volume path: ${target}`);
        }
      } else if (repoSrc && fs.statSync(repoSrc).isDirectory()) {
        log(`[PCS] ${seedSummary(target, await deliverRepoDir(repoSrc, target, log, noLink))}`);
      } else {
        ensureVolumeDir(target, '755', true, log);
        log(`[PCS] Created volume directory: ${target}`);
      }
    } catch (err) {
      log(`[PCS] Warning: could not prepare volume path ${target}: ${err}`);
      report.failed.push(target);
    }
  }
  return report;
}

// ─── CasaOS Metadata File Management ───────────────────────────────────────

/** The compose file a CasaOS app is deployed from. */
export function casaosComposePath(appName: string): string {
  return path.join(getPCSEnvironment().DATA_ROOT, 'AppData', 'casaos', 'apps', appName, 'docker-compose.yml');
}

/**
 * Save processed compose to CasaOS metadata path.
 * Creates /DATA/AppData/casaos/apps/{appName}/ and writes docker-compose.yml.
 * Returns the path to the metadata compose file.
 */
export async function saveToCasaOSMetadata(
  appName: string,
  composeContent: string,
  logFn?: (msg: string) => void
): Promise<string> {
  const log = logFn || ((msg: string) => console.log(`[PCS] ${msg}`));
  const composePath = casaosComposePath(appName);
  const metadataDir = path.dirname(composePath);

  // Create metadata directory
  mkdirForApp(metadataDir, log);
  grantToApp(metadataDir, { recursive: true, log });

  // Write compose file whole, so an interrupted write never leaves it torn
  const existed = fs.existsSync(composePath);
  writeFileKeepingOwner(composePath, composeContent);
  if (!existed) grantToApp(composePath, { mode: '644', log });

  log(`[PCS] Saved CasaOS metadata compose to ${composePath}`);
  return composePath;
}

/**
 * Write the status-page index.html into the sidecar's bind-mounted dir.
 * Mirrors saveToCasaOSMetadata's write pattern.
 */
export async function writeStatusPage(
  appName: string,
  html: string,
  logFn?: (msg: string) => void
): Promise<string> {
  const log = logFn || ((msg: string) => console.log(`[PCS] ${msg}`));
  const pcs = getPCSEnvironment();

  const dir = path.join(pcs.DATA_ROOT, 'AppData', appName, 'status-page');
  const filePath = path.join(dir, 'index.html');

  mkdirForApp(dir, log);
  grantToApp(dir, { recursive: true, log });

  fs.writeFileSync(filePath, html);
  grantToApp(filePath, { mode: '644', log });

  log(`[PCS] Wrote status page to ${filePath}`);
  return filePath;
}

/**
 * Add bind mounts for user-supplied config files onto the build-target (or main)
 * service, or in place of a bind the compose has at that path from outside the bot's folder.
 * Source is the host file written by writeConfigFiles under
 * /DATA/AppData/<app>/.smdb-config; a bind added here is read-only unless the file is set writable.
 * Must run AFTER createVolumeDirectories so the file path is not mkdir'd as a dir.
 */
export function addConfigFileBinds(
  composeContent: string,
  appName: string,
  files: Array<{ path: string; readOnly?: boolean; repoText?: boolean }>,
  logFn?: (msg: string) => void,
  report: DeliveryReport = newDeliveryReport(),
): string {
  if (!files.length) return composeContent;
  const log = logFn || ((msg: string) => console.log(`[PCS] ${msg}`));
  const refuse = (why: string): string => {
    log(`[PCS] Warning: config files not bound (${files.map(f => f.path).join(', ')}): ${why}`);
    report.failed.push(...files.map(f => f.path));
    return composeContent;
  };

  let compose: Record<string, unknown>;
  try {
    compose = parseDocument(composeContent).toJSON() as Record<string, unknown>;
  } catch {
    return refuse('the compose could not be parsed');
  }

  const services = compose.services as Record<string, Record<string, unknown>> | undefined;
  if (!services) return refuse('the compose has no services');

  const targetName = getAppServiceName(compose);
  if (!targetName || !services[targetName]) return refuse('the compose has no app service');
  if (targetName === STATUS_PAGE_SERVICE) return refuse('the only app service is the status page');

  const appDir = casaosBotDir(appName);
  const prefix = folderPrefix(appDir);
  const sources = configFileSources(files.map(f => f.path), boundSourcesIn(services, appDir));

  for (const f of files) {
    const taken = configTargetTaken(services, targetName, f.path, prefix);
    if (taken) {
      log(`[PCS] Warning: config ${f.path} not bound: ${taken}`);
      noteFailed(report, f.path);
      continue;
    }
    const src = sources.get(f.path);
    if (!src || 'refused' in src) {
      log(`[PCS] Warning: config ${f.path} not bound: ${src && 'refused' in src ? src.refused : 'no host file for it'}`);
      noteFailed(report, f.path);
      continue;
    }
    bindConfigFile(services, targetName, f, `${appDir}/${src.rel}`, prefix, appDir, log, '[PCS]');
  }

  return stringify(compose, { lineWidth: 0 });
}

/**
 * Write user-supplied config files into the bind-mounted config dir.
 * Mirrors writeStatusPage's write pattern.
 */
export async function writeConfigFiles(
  appName: string,
  files: Array<{ path: string; body: string }>,
  logFn?: (msg: string) => void,
  report: DeliveryReport = newDeliveryReport(),
  delivered: Record<string, string> = {},
): Promise<DeliveryReport> {
  if (!files.length) return report;
  const log = logFn || ((msg: string) => console.log(`[PCS] ${msg}`));
  const noLink = noteNoHardLinks(report, log, '[PCS]');
  const pcs = getPCSEnvironment();
  const appDir = `${pcs.DATA_ROOT}/AppData/${appName}`;
  const sources = configFileSources(files.map(f => f.path), []);

  for (const f of files) {
    const src = sources.get(f.path);
    if (!src || 'refused' in src) {
      log(`[PCS] Warning: config ${f.path} not written: ${src && 'refused' in src ? src.refused : 'no host file for it'}`);
      report.failed.push(f.path);
      continue;
    }
    const filePath = `${appDir}/${src.rel}`;
    try {
      const keep = keepExistingConfig(filePath, f.body, delivered);
      if (keep) {
        log(`[PCS] Kept existing ${filePath} for config ${f.path}: ${keep.why}${keep.failed ? '. Move it away or copy it into the config editor, then build again' : ''}`);
        if (keep.failed) report.failed.push(f.path);
        else report.delivered[filePath] = delivered[filePath];
        continue;
      }
      mkdirForApp(path.dirname(filePath), log);
      writeConfigBody(filePath, f.body, noLink);
      report.delivered[filePath] = bodyHash(f.body);
      grantToApp(filePath, { mode: '644', log });
      log(`[PCS] Wrote config file to ${filePath}`);
    } catch (err) {
      log(`[PCS] Warning: could not write config file ${filePath}: ${err}`);
      report.failed.push(f.path);
    }
  }
  return report;
}

/**
 * Re-write the bind-mounted host config files from the current stored bodies,
 * WITHOUT touching the compose (its binds already exist from the build). Called on
 * start so config edits made while the bot is stopped take effect on the next run,
 * mirroring how env vars are re-synced into the compose on start. Idempotent: the
 * same overrides + bind-only writes the build performs, minus the compose mutation.
 */
export async function redeliverConfigFiles(
  composeContent: string,
  appName: string,
  configFiles: Array<{ path: string; body: string; leftToRepo?: boolean }>,
  logFn?: (msg: string) => void,
  report: DeliveryReport = newDeliveryReport(),
  delivered: Record<string, string> = {},
): Promise<DeliveryReport> {
  if (!configFiles.length) return report;
  const handled = await applyUserConfigOverrides(composeContent, appName, configFiles, logFn, report, delivered);
  // A file with no bind in the deployed compose was added after the build: only Update mounts it.
  const unbound = configFiles.filter(c => !c.leftToRepo && !handled.has(c.path));
  if (unbound.length) {
    (logFn || console.log)(`[PCS] Warning: ${unbound.map(c => c.path).join(', ')} not mounted yet; press Build, then Start or Restart, to mount`);
    report.unbound.push(...unbound.map(c => c.path));
  }
  return report;
}

/**
 * Deliver user-edited config files (from the wizard / post-install editor) by
 * writing them over the HOST source of the bind the repo compose ALREADY declares,
 * so the user's content overrides the repo template on that existing bind - no
 * second bind. Returns the set of container paths it handled, so the caller skips
 * addConfigFileBinds for those (which would otherwise double-bind the same target).
 * The files of siblingFiles are written too, and do not make a path handled.
 */
export async function applyUserConfigOverrides(
  composeContent: string,
  appName: string,
  configFiles: Array<{ path: string; body: string; leftToRepo?: boolean }>,
  logFn?: (msg: string) => void,
  report: DeliveryReport = newDeliveryReport(),
  delivered: Record<string, string> = {},
): Promise<Set<string>> {
  const handled = new Set<string>();
  if (!configFiles.length) return handled;
  const log = logFn || ((msg: string) => console.log(`[PCS] ${msg}`));
  const noLink = noteNoHardLinks(report, log, '[PCS]');
  const prefix = folderPrefix(casaosBotDir(appName));

  let compose: Record<string, unknown>;
  try {
    compose = parseDocument(composeContent).toJSON() as Record<string, unknown>;
  } catch {
    log('[PCS] Warning: could not parse the compose to deliver config files');
    report.failed.push('the compose file (unparseable)');
    return handled;
  }
  const services = compose.services as Record<string, Record<string, unknown>> | undefined;
  if (!services) return handled;

  const appService = getAppServiceName(compose);
  const mounts = composeMounts(services);
  const destToSource = declaredBinds(services, prefix, appService);

  const known = { ...delivered, ...report.delivered };
  for (const cf of configFiles) {
    const declared = destToSource.get(cf.path);
    if (declared) handled.add(cf.path);   // without one the caller adds a bind instead
    for (const source of [...(declared ? [declared] : []), ...siblingFiles(mounts, appService, cf.path, prefix)]) {
      try {
        const keep = report.seeded?.includes(source) ? null : keepExistingConfig(source, cf.body, known);
        if (keep) {
          const failed = keep.failed && !cf.leftToRepo;
          log(`[PCS] Kept existing ${source} for config ${cf.path}: ${keep.why}${failed ? '. Move it away or copy it into the config editor, then build again' : ''}`);
          if (failed) noteFailed(report, cf.path);
          else if (!keep.failed) report.delivered[source] = known[source];
          continue;
        }
        ensureVolumeDir(path.dirname(source), '755', true, log);
        writeConfigBody(source, cf.body, noLink);
        report.delivered[source] = bodyHash(cf.body);
        grantToApp(source, { mode: '644', log });
        log(`[PCS] Delivered user config to ${source} (bind ${cf.path})`);
      } catch (err) {
        log(`[PCS] Warning: could not deliver user config for ${cf.path}: ${err}`);
        noteFailed(report, cf.path);
      }
    }
  }
  return handled;
}

/**
 * A value as compose must hold it to deliver it literally: compose interpolates
 * every '$' in an environment value, and '$$' is its escape for one '$'.
 */
export function composeEnvValue(value: string): string {
  return (value == null ? '' : String(value)).replace(/\$/g, '$$$$');
}

/** The value docker compose delivers for an environment value the compose holds. */
export function composeEnvLiteral(value: string): string {
  return (value == null ? '' : String(value)).replace(/\$\$/g, '$');
}

/**
 * A .env value that compose reads literally. Single quotes turn off
 * interpolation; a value holding a single quote is double-quoted with '\', '"'
 * and '$' escaped.
 */
export function formatDotenvValue(value: string): string {
  const s = (value == null ? '' : String(value)).replace(/[\r\n]+/g, ' ');
  if (s !== '' && !/[\s#"'$=\\]/.test(s)) return s;
  if (!s.includes("'")) return `'${s}'`;
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$') + '"';
}

/**
 * Write a .env file next to the deployed compose with the bot's effective env
 * vars. General mechanism: services using `env_file:` and any `${VAR}`
 * interpolation in the compose resolve from it. Harmless for composes that use
 * neither (docker compose simply ignores an unreferenced .env).
 */
export async function writeComposeEnvFile(
  appName: string,
  env: Record<string, string>,
  logFn?: (msg: string) => void
): Promise<string> {
  const log = logFn || ((msg: string) => console.log(`[PCS] ${msg}`));
  const pcs = getPCSEnvironment();

  const dir = path.join(pcs.DATA_ROOT, 'AppData', 'casaos', 'apps', appName);
  const filePath = path.join(dir, '.env');
  const lines = Object.entries(env)
    .filter(([key]) => key)
    .map(([key, value]) => `${key}=${formatDotenvValue(value)}`);

  try { mkdirForApp(dir, log); } catch { /* best effort */ }

  const tmpPrefix = '.env.tmp.';
  removeStaleSeedTemps(dir, tmpPrefix);
  const tmpPath = path.join(dir, `${tmpPrefix}${process.pid}.${randomBytes(4).toString('hex')}`);
  const bytes = Buffer.from(lines.join('\n') + '\n');
  try {
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    try {
      try { fs.fchmodSync(fd, 0o600); } catch { /* windows / best effort */ }
      grantFd(fd, log);
      let off = 0;
      while (off < bytes.length) off += fs.writeSync(fd, bytes, off, bytes.length - off);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, filePath);
  } catch (e) {
    try { fs.unlinkSync(tmpPath); } catch { /* never created, or already gone */ }
    throw new Error(`could not be written: ${e instanceof Error ? e.message : String(e)}; the .env already there, if any, was kept`);
  }

  log(`[PCS] Wrote ${lines.length} env var(s) to ${filePath}`);
  return filePath;
}

/**
 * Remove CasaOS metadata for an app.
 */
export async function removeCasaOSMetadata(
  appName: string,
  logFn?: (msg: string) => void
): Promise<void> {
  const log = logFn || ((msg: string) => console.log(`[PCS] ${msg}`));
  const pcs = getPCSEnvironment();
  const metadataDir = path.join(pcs.DATA_ROOT, 'AppData', 'casaos', 'apps', appName);

  if (fs.existsSync(metadataDir)) {
    try {
      fs.rmSync(metadataDir, { recursive: true, force: true });
      log(`[PCS] Removed CasaOS metadata: ${metadataDir}`);
    } catch (err) {
      log(`[PCS] Warning: Failed to remove metadata ${metadataDir}: ${err}`);
    }
  }
}

/**
 * Remove app data directory.
 */
export async function removeAppData(
  appName: string,
  logFn?: (msg: string) => void
): Promise<void> {
  const log = logFn || ((msg: string) => console.log(`[PCS] ${msg}`));
  const pcs = getPCSEnvironment();
  const appDataDir = path.join(pcs.DATA_ROOT, 'AppData', appName);

  if (fs.existsSync(appDataDir)) {
    try {
      fs.rmSync(appDataDir, { recursive: true, force: true });
      log(`[PCS] Removed app data: ${appDataDir}`);
    } catch (err) {
      log(`[PCS] Warning: Failed to remove app data ${appDataDir}: ${err}`);
    }
  }
}

// ─── Post-Deploy Ownership Fix ─────────────────────────────────────────────

/**
 * Fix ownership of directories Docker may have created as root after deploy.
 * Only ROOT-owned paths are reassigned: a service that chowned its own bind
 * mount to its runtime user (e.g. Postgres setting its data dir to uid 999,
 * mode 0700) is left alone, otherwise this would steal it back to 1000 and
 * break the container with a permission error.
 */
export async function fixPostDeployOwnership(
  appName: string,
  logFn?: (msg: string) => void
): Promise<void> {
  const log = logFn || ((msg: string) => console.log(`[PCS] ${msg}`));
  const pcs = getPCSEnvironment();

  const appDataDir = path.join(pcs.DATA_ROOT, 'AppData', appName);
  const metadataDir = path.join(pcs.DATA_ROOT, 'AppData', 'casaos', 'apps', appName);

  const fixDir = (dirPath: string) => {
    if (!fs.existsSync(dirPath)) return;
    grantToApp(dirPath, { recursive: true, log });
  };

  fixDir(appDataDir);
  fixDir(metadataDir);
  log(`[PCS] Fixed post-deploy ownership for ${appName}`);
}

// ─── Pre/Post Install Command Execution ────────────────────────────────────

/**
 * Execute pre-install or post-install command from x-casaos metadata.
 * Pre-install throws on failure; post-install warns but continues. Returns
 * false when a declared command did not run to success.
 */
export async function executeInstallCommand(
  type: 'pre' | 'post',
  composeContent: string,
  logFn?: (msg: string) => void
): Promise<boolean> {
  const log = logFn || ((msg: string) => console.log(`[PCS] ${msg}`));

  let compose: Record<string, unknown>;
  try {
    const doc = parseDocument(composeContent);
    compose = doc.toJSON() as Record<string, unknown>;
  } catch {
    return false;
  }

  const xcasaos = compose['x-casaos'] as Record<string, unknown> | undefined;
  if (!xcasaos) return true;

  const cmdKey = type === 'pre' ? 'pre-install-cmd' : 'post-install-cmd';
  const cmd = xcasaos[cmdKey];
  if (!cmd || typeof cmd !== 'string') return true;

  // This is the APP's own shell, so it runs in the platform's container and
  // never in the manager, which holds the docker socket. A host without that
  // container has nowhere safe to run it, and saying so beats a bare
  // "No such container" from the exec.
  if (!(await isCasaOSAvailable())) {
    const need = `needs the platform's casaos container, which this host does not run`;
    if (type === 'pre') throw new Error(`The ${type}-install command ${need}`);
    log(`[PCS] Warning: skipped the ${type}-install command because it ${need}`);
    return false;
  }

  const scriptId = Date.now().toString(36);
  const tempScript = `/tmp/botmgr-${type}install-${scriptId}.sh`;
  const scriptContent = `#!/bin/bash\nset -e\n\n${cmd}\n`;
  const scriptBase64 = Buffer.from(scriptContent).toString('base64');
  const dockerCommand = `docker exec --user ubuntu casaos bash -c 'umask 022 && echo "${scriptBase64}" | base64 -d > ${tempScript} && chmod 755 ${tempScript} && bash ${tempScript}'`;

  log(`[PCS] Executing ${type}-install command...`);

  try {
    const { stdout, stderr } = await execAsync(dockerCommand, {
      timeout: 300000,
      maxBuffer: 1024 * 1024 * 10,
    });
    if (stdout) log(`[PCS] ${type}-install stdout: ${stdout.trim()}`);
    if (stderr) log(`[PCS] ${type}-install stderr: ${stderr.trim()}`);
    log(`[PCS] ${type}-install command completed`);
    return true;
  } catch (error) {
    if (type === 'pre') {
      throw new Error(`Pre-install command failed: ${error}`);
    } else {
      log(`[PCS] Warning: Post-install command failed (non-fatal): ${error}`);
      return false;
    }
  }
}
