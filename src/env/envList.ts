/**
 * Shared env-var list builders for the install wizard and the post-install env
 * editor, so the two stay in parity (same labels, comment tips, required logic).
 * Detection + config-surfacing + token handling live here once.
 */

import * as fs from 'fs';
import * as path from 'path';
import { detectBotType } from '../detection';
import { DeploymentMode, DetectionResult, SourceMeta } from '../types';
import * as configFileManager from '../config/configFileManager';
import * as sourceManager from '../source/sourceManager';
import { findImageEnvHints } from '../source/imageHints';
import { applyTemplateModifiers } from '../config/templateModifiers';
import { findManifest, manifestDeclaredConfigFiles, manifestHasInFileToken, sanitizeSeedRows } from '../config/installManifests';
import {
  detectEnvVars,
  normalizeEnvLabel,
  getEnvVarsWithStatus,
  isSensitive,
  DetectedEnvVar,
} from './manager';
import { findAppCapabilities } from '../config/appCapabilities';
import { DevSitePlace, devSitePlace, NO_WEB_PAGES } from '../instance/devSite';
import { declaredBindReadOnly, frontingGateway, frontingGatewayBindTargets, frontingGatewayDropped, getAppServiceName } from '../templates/pcsProcessing';
import { hasExistingCompose } from '../templates/compose';
import { parseDocument } from 'yaml';

/**
 * General presentation metadata an env row may carry (any bot, any var). The
 * wizard and editor renderers honor it; plain rows without it are unchanged.
 */
export interface EnvFieldMeta {
  options?: Array<{ value: string; label?: string }>;   // render as a select
  generate?: boolean;                                   // "Generate" button fills a random secret
  showWhen?: { key: string; equals: string | string[] };     // show only when another row has this value (any of)
  requiredWhen?: { key: string; equals: string | string[] }; // required only when another row has this value (any of)
  advanced?: boolean;                                   // fold under an "Advanced" disclosure
  group?: string;                                       // section heading shared by consecutive rows
  groupHelp?: string;
  placeholder?: string;
  inputType?: 'number';
  min?: number;                                         // number rows: bounds the editor renders and enforces
  max?: number;
  step?: number;
  list?: boolean;                                       // dynamic list editor; value = comma-joined entries
  /**
   * What this row IS (stamped server-side from the app's capability record),
   * so the browser never matches an env key by spelling.
   */
  semantic?: 'db-dsn';
  /** What the app runs on while the key is not stored, when a new install starts on another value (defaultValue). */
  unsetValue?: string;
  /** Why this row has no effect on this deployment; the row renders read-only and is never saved. */
  inactive?: string;
}

/** Whether this deployment drops the compose's fronting gateway, and the bot's Auth mode. */
export interface GatewayDeploy {
  dropped: boolean;
  webAuth?: string;
  /** The bot has a public URL (BOT_DOMAIN_BASE set), so the bot card shows its Auth select. */
  publicUrl?: boolean;
}

function gatewayDroppedNote(gateway: GatewayDeploy): string {
  const mode = gateway.webAuth || 'auto';
  const keep = gateway.publicUrl
    ? "The gateway and this login stay while the bot's Web login (W on the bot screen) is set to Public, or when BOT_PORT_BIND is off loopback."
    : 'The gateway and this login stay when Auth is Public (`bots web-auth <id> public`) or when BOT_PORT_BIND is off loopback.';
  return `Not used: this deployment removes the bot's own login gateway (Auth: ${mode.charAt(0).toUpperCase()}${mode.slice(1)}). ${keep}`;
}

function gatewayFileNote(gateway: GatewayDeploy): string {
  return gatewayDroppedNote(gateway).replace('this login', 'this file');
}

/** `composeSets`: the row was needed, and is not, because the source's compose file gives it a value. */
export type WizardEnvVar = DetectedEnvVar & EnvFieldMeta & { composeSets?: true };

function envFieldMeta(v: EnvFieldMeta): EnvFieldMeta {
  const { options, generate, showWhen, requiredWhen, advanced, group, groupHelp, placeholder, inputType, min, max, step, list, semantic, inactive } = v;
  return { options, generate, showWhen, requiredWhen, advanced, group, groupHelp, placeholder, inputType, min, max, step, list, semantic, inactive };
}

// Keys the operator is expected to set on a fresh install, so they always stay
// visible up top even when prefilled - the bot identity and the web-UI access
// credentials. Sensitive vars are already kept visible by the general rule; these
// cover the non-sensitive identity fields (client/guild ids) as well.
const ALWAYS_SHOW_ENV = new Set([
  'CLIENT_ID', 'APPLICATION_ID', 'APP_ID', 'GUILD_ID', 'WEBUI_USER', 'WEBUI_PASSWORD',
]);

/**
 * Whether a row should fold into the collapsed Advanced disclosure. General rule
 * (no bot names): a row is advanced when it arrives prefilled with a non-empty
 * default the operator is unlikely to change, and is neither required, sensitive,
 * nor one of the always-show identity/credential keys. An explicit advanced flag
 * on the row (e.g. the fleet shard fields) always wins.
 */
function isAdvancedEnv(v: WizardEnvVar): boolean {
  if (v.advanced) return true;
  if (v.required) return false;
  if (v.sensitive || isSensitive(v.key, v.defaultValue, [])) return false;
  if (ALWAYS_SHOW_ENV.has(v.key.toUpperCase())) return false;
  return (v.defaultValue || '').trim() !== '';
}

/**
 * Wizard view: every var a fresh install should offer, enriched with
 * label/description/required/sensitive plus DB/Lavalink auto-wiring and the
 * config-file-as-env surfacing. This is the single source the env wizard and the
 * editor both build on.
 */
export function buildWizardEnvList(
  repoPath: string,
  options?: { scanSource?: boolean; sourceUrl?: string; gateway?: GatewayDeploy; devSite?: DevSitePlace }
): { vars: WizardEnvVar[]; detection: DetectionResult; sourceScan?: { scanned: number; total: number } } {
  const scanSource = !!options?.scanSource;
  const detection = detectBotType(repoPath);
  const gatewayDropped = !!options?.gateway?.dropped;
  if (gatewayDropped && detection.configFiles) {
    detection.configFiles = detection.configFiles.filter(cf => !cf.gatewayService);
  }

  const autoWiredKeys = new Set<string>();
  if (!detection.hasCompose) {
    for (const db of detection.databases) {
      if (db === 'postgres' || db === 'mariadb' || db === 'mysql') autoWiredKeys.add('DATABASE_URL');
      if (db === 'mongo') { autoWiredKeys.add('MONGO_URI'); autoWiredKeys.add('MONGODB_URI'); }
      if (db === 'redis') autoWiredKeys.add('REDIS_URL');
    }
    if (detection.needsLavalink) {
      autoWiredKeys.add('LAVALINK_HOST');
      autoWiredKeys.add('LAVALINK_PORT');
      autoWiredKeys.add('LAVALINK_PASSWORD');
    }
  }

  let sourceScan: { scanned: number; total: number } | undefined;
  const onSourceScan = (s: { scanned: number; total: number }) => { sourceScan = { scanned: s.scanned, total: s.total }; };
  const vars: WizardEnvVar[] = detectEnvVars(repoPath, { scanSource, onSourceScan }).map(v =>
    autoWiredKeys.has(v.key) ? { ...v, autoWired: true } : v
  );

  // Env-first: surface a config file's top-level scalar keys as env vars, so
  // file-based bots that also read process.env are fully configurable without
  // delivering a file. The token key is required; others show only when they
  // carry a pre-filled value (mirrors detectEnvVars).
  for (const cf of detection.configFiles || []) {
    for (const k of cf.keys) {
      if (vars.some(v => v.key === k.key)) continue;
      const required = k.key === detection.tokenVarName;
      if (!required && k.defaultValue.trim() === '') continue;
      vars.push({
        key: k.key,
        displayLabel: normalizeEnvLabel(k.key),
        description: '',
        defaultValue: k.defaultValue,
        required,
        source: 'config',
        sensitive: k.sensitive,
        autoWired: false,
      });
    }
  }

  // Surface the bot's token var as a required field, but only when it was actually
  // detected. A bot configured by a file (or via a non-env mechanism) reads no env
  // token, so a fabricated DISCORD_TOKEN field would be inert and misleading - the
  // user would set it and the bot would still start tokenless. Config-file tokens
  // are surfaced above via the configFiles loop instead.
  const tokenVar = detection.tokenVarName;
  if (tokenVar && detection.tokenVarDetected && !vars.some(v => v.key === tokenVar)) {
    vars.unshift({
      key: tokenVar,
      displayLabel: normalizeEnvLabel(tokenVar),
      description: '',
      defaultValue: '',
      required: true,
      source: 'env-example',
      sensitive: true,
      autoWired: false,
    });
  }

  // Append config files a manifest declares but detection misses (deep path, no
  // compose bind, named-volume delivery), so the wizard surfaces them as guided
  // forms. Done AFTER the env-first loop above on purpose: these are guided-form
  // config, not env-configured, so their keys must not become env-var rows.
  if (options?.sourceUrl) {
    const extra = manifestDeclaredConfigFiles(options.sourceUrl, repoPath, detection.configFiles || []);
    if (extra.length) detection.configFiles = [...(detection.configFiles || []), ...extra];
  }

  // AppShield optional login: show Web UI Username/Password as editable, empty-by-
  // default fields when the bot's gateway uses them. They can't be named USER/
  // PASSWORD directly (USER is a reserved/hidden platform var), and detection skips
  // them because their compose value is a $-substitution.
  const credentialServices = composeCredentialServices(repoPath);
  if (credentialServices.services.length) {
    const loginDropped = gatewayDropped && !!credentialServices.gateway && credentialServices.services.every(s => s === credentialServices.gateway);
    for (const key of ['WEBUI_USER', 'WEBUI_PASSWORD']) {
      if (vars.some(v => v.key === key)) continue;
      vars.push({
        key,
        displayLabel: key === 'WEBUI_USER' ? 'Web UI Username' : 'Web UI Password',
        description: "Login for this bot's web UI gateway. A blank at install or rebuild leaves the login off; a blank on a later start keeps the current login.",
        defaultValue: '',
        required: false,
        source: 'compose',
        sensitive: isSensitive(key, null, []),
        autoWired: false,
        ...(loginDropped ? { inactive: gatewayDroppedNote(options!.gateway!) } : {}),
      });
    }
  }

  // Fleet section: an app whose capability record declares guided rows gets
  // them from that record. Guided rows replace same-key rows a raw scan may
  // have found, so metadata always wins.
  const record = findAppCapabilities(options?.sourceUrl);
  if (record?.wizardFields) {
    const dbKey = record.companionDb?.env.url;
    const siteFields = new Set(record.devSite?.needs.filter(n => n.siteField).map(n => n.key));
    const fleet = record.wizardFields
      .filter(f => options?.devSite !== 'casaos' || !siteFields.has(f.key))
      .map(f => (f.key === dbKey ? { ...f, semantic: 'db-dsn' as const } : f))
      .map(f => (options?.devSite === 'no-web-pages' && siteFields.has(f.key) ? { ...f, inactive: `The dev site needs it, and ${NO_WEB_PAGES}` } : f));
    const fleetKeys = new Set(fleet.map(f => f.key));
    for (let i = vars.length - 1; i >= 0; i--) {
      if (fleetKeys.has(vars[i].key) || vars[i].key === record.devSite?.urlKey) vars.splice(i, 1);
    }
    vars.push(...fleet);
  }

  // Auto-fold low-touch prefilled rows into Advanced. Only ungrouped rows: a group
  // (e.g. Fleet) curates its own advanced flags, and its primary controls must stay
  // visible. Explicit flags already set on a row are left untouched.
  const surfaced = vars
    .map(v => (!v.group && v.advanced === undefined && isAdvancedEnv(v)) ? { ...v, advanced: true } : v);
  return sourceScan ? { vars: surfaced, detection, sourceScan } : { vars: surfaced, detection };
}

/**
 * The services of the bot's source compose that take WEBUI_USER / WEBUI_PASSWORD
 * in their environment, and the compose's fronting gateway when it has one. Keeps
 * the credential fields general (any bot using the convention).
 */
function composeCredentialServices(repoPath: string | null): { services: string[]; gateway?: string } {
  if (!repoPath) return { services: [] };
  for (const name of ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml']) {
    try {
      const p = path.join(repoPath, name);
      if (!fs.existsSync(p)) continue;
      const compose = parseDocument(fs.readFileSync(p, 'utf-8')).toJSON() as Record<string, unknown> | null;
      const services = (compose?.services || {}) as Record<string, Record<string, unknown>>;
      const using = Object.keys(services).filter(n => /WEBUI_USER|WEBUI_PASSWORD/.test(JSON.stringify(services[n]?.environment ?? '')));
      return { services: using, gateway: compose ? frontingGateway(compose)?.gateway : undefined };
    } catch {
      // ignore unreadable compose
    }
  }
  return { services: [] };
}

function composeGatewayBindTargets(repoPath: string | null): string[] {
  if (!repoPath) return [];
  for (const name of ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml']) {
    try {
      const p = path.join(repoPath, name);
      if (!fs.existsSync(p)) continue;
      const compose = parseDocument(fs.readFileSync(p, 'utf-8')).toJSON() as Record<string, unknown> | null;
      return compose ? frontingGatewayBindTargets(compose) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/** Read-only or writable for each path a bind in the compose the build uses gives one mode; other paths are left out. */
export function repoBindModes(repoPath: string | null, paths: string[]): Map<string, boolean> {
  const modes = new Map<string, boolean>();
  const composePath = repoPath ? hasExistingCompose(repoPath) : null;
  if (!composePath) return modes;
  let text: string;
  try {
    text = fs.readFileSync(composePath, 'utf-8');
  } catch {
    return modes;
  }
  for (const p of paths) {
    const ro = declaredBindReadOnly(text, p);
    if (ro !== undefined) modes.set(p, ro);
  }
  return modes;
}

export interface EditorEnvVar extends EnvFieldMeta {
  key: string;
  displayLabel: string;
  description: string;
  required: boolean;
  sensitive: boolean;
  value: string;   // current value; blank for sensitive (a stored secret never leaves the server)
  isSet: boolean;  // whether a value is currently stored
  undecryptable?: boolean;  // stored, but the ciphertext no longer decrypts
}

/**
 * Editor view: the same detected vars the wizard offers, pre-filled with the
 * bot's saved values, plus any user-added vars not surfaced by detection.
 * Auto-wired (deploy-injected) vars are omitted since they are not user-editable.
 * Sensitive values are masked to '' so a stored secret is never sent to the UI.
 */
export function buildBotEnvList(
  repoPath: string | null,
  botId: string,
  tokenVarName?: string,
  sourceUrl?: string,
  gateway?: GatewayDeploy,
  devSite?: DevSitePlace
): EditorEnvVar[] {
  const detected = repoPath && fs.existsSync(repoPath) ? buildWizardEnvList(repoPath, { sourceUrl, gateway, devSite }).vars : [];
  return botRows(detected, botId, tokenVarName);
}

function botRows(detected: WizardEnvVar[], botId: string, tokenVarName?: string): EditorEnvVar[] {
  const { vars: stored, undecryptable, encrypted, chosen } = getEnvVarsWithStatus(botId);
  for (const key of undecryptable) stored[key] = '';
  const unreadable = (key: string) => (undecryptable.includes(key) ? { undecryptable: true } : {});
  const result: EditorEnvVar[] = [];
  const seen = new Set<string>();

  // WEBUI_USER/WEBUI_PASSWORD are surfaced via buildWizardEnvList (below) so they
  // appear in both the wizard and the editor without duplication.
  for (const d of detected) {
    if (d.autoWired) continue;   // deploy-injected, not user-editable
    seen.add(d.key);
    const isSet = stored[d.key] !== undefined;
    const sensitive = (!isSet && d.sensitive) || encrypted.includes(d.key) || isSensitive(d.key, isSet ? stored[d.key] : d.defaultValue, chosen);
    // A stored value keeps an editable row: a read-only row is not saved, and
    // the save would then remove the stored key.
    const keepEditable = isSet && !!d.inactive;
    result.push({
      ...envFieldMeta(d),
      ...(keepEditable ? { inactive: undefined } : {}),
      key: d.key,
      displayLabel: d.displayLabel,
      description: keepEditable ? `${d.inactive} ${d.description}`.trim() : d.description,
      required: d.required,
      sensitive,
      value: sensitive ? '' : (isSet ? stored[d.key] : d.unsetValue ?? d.defaultValue),
      isSet,
      ...unreadable(d.key),
    });
  }

  // User-added vars not surfaced by detection. Keys the manager authors are
  // NOT filtered here: it computes them at deploy and never stores one, so a
  // STORED value under such a name is operator-written and must stay visible
  // (the hand-set transfer URL on a rig with no public base is the supported
  // case; hiding it made that lane write-only).
  for (const [key, value] of Object.entries(stored)) {
    if (seen.has(key)) continue;
    seen.add(key);
    const sensitive = encrypted.includes(key) || isSensitive(key, value, chosen);
    result.push({
      key,
      displayLabel: '',
      description: '',
      required: !!tokenVarName && key === tokenVarName,
      sensitive,
      value: sensitive ? '' : value,
      isSet: true,
      ...unreadable(key),
    });
  }

  // Always surface the token field so it can be set.
  if (tokenVarName && !seen.has(tokenVarName)) {
    result.unshift({
      key: tokenVarName,
      displayLabel: normalizeEnvLabel(tokenVarName),
      description: '',
      required: true,
      sensitive: isSensitive(tokenVarName, null, chosen),
      value: '',
      isSet: false,
    });
  }

  return result;
}

/** What is wrong with these values by the number form, the bounds and the choices of their rows; a blank passes. No text quotes a value. */
export function valueProblems(rows: Array<Pick<WizardEnvVar, 'key' | 'displayLabel' | 'options' | 'inputType' | 'min' | 'max' | 'step'>>, values: Record<string, string>): Array<{ key: string; text: string }> {
  return Object.entries(values).flatMap(([key, given]) => {
    const row = rows.find(r => r.key === key);
    const value = given.trim();
    if (!row || value === '') return [];
    const wrong = (what: string) => [{ key, text: `${row.displayLabel || key} takes ${what}.` }];
    if (row.options?.length) return row.options.some(o => o.value === value) ? [] : wrong(`one of: ${row.options.map(o => o.value).join(', ')}`);
    if (row.inputType !== 'number') return [];
    const n = Number(value);
    if (!Number.isFinite(n)) return wrong('a number');
    const { min, max } = row;
    const whole = row.step === 1;
    if ((!whole || /^-?[0-9]+$/.test(value)) && (min === undefined || n >= min) && (max === undefined || n <= max)) return [];
    const bounds = min !== undefined ? ` from ${min}${max !== undefined ? ` to ${max}` : ''}` : max !== undefined ? ` of ${max} or less` : '';
    return wrong(`${whole ? 'a whole number' : 'a number'}${bounds}`);
  });
}

const holds = (when: { key: string; equals: string | string[] }, valueOf: (key: string) => string): boolean => [when.equals].flat().includes(valueOf(when.key).trim());

/** The rows that are needed with these values. */
function neededRows<T extends EnvFieldMeta & { required: boolean }>(rows: T[], valueOf: (key: string) => string): T[] {
  return rows.filter(r => !r.inactive && (!r.showWhen || holds(r.showWhen, valueOf)) && (r.requiredWhen ? holds(r.requiredWhen, valueOf) : r.required));
}

/** The names of the rows that the form does not show with these values. */
export function hiddenRows(rows: WizardEnvVar[], values: Record<string, string>): string[] {
  const given = new Map(Object.entries(values));
  return rows.filter(r => r.showWhen && !holds(r.showWhen, key => given.get(key) ?? '')).map(r => r.key);
}

/** What is wrong with the values of an add: a needed row without one, and what valueProblems finds. A default of a row is no value. `stored`: values that stand without being typed; they fill a row and are not judged. */
export function formProblems(rows: WizardEnvVar[], vars: Record<string, string>, stored: Record<string, string> = {}): Array<{ key: string; text: string }> {
  const given = new Map([...Object.entries(stored), ...Object.entries(vars)]);
  const valueOf = (key: string) => given.get(key) ?? '';
  const missing = neededRows(rows.filter(r => !r.autoWired), valueOf).filter(r => valueOf(r.key).trim() === '');
  return [...missing.map(r => ({ key: r.key, text: `${r.displayLabel || r.key} is needed.` })), ...valueProblems(rows, vars)];
}

/** The required variables of a bot that have no value, by name; unread says why some or all could not be checked. */
export interface RequiredEnvView {
  missing: string[];
  unread?: string;
}

/** What a compose sets: the app service's environment, and the keys that only its other services have. */
interface ComposeEnv {
  app: Map<string, string>;
  others: Map<string, string>;
}

function composeEnv(text: string): ComposeEnv {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) throw new Error('the compose does not parse');
  const compose = (doc.toJSON() ?? {}) as Record<string, any>;
  const appName = getAppServiceName(compose);
  const out: ComposeEnv = { app: new Map(), others: new Map() };
  for (const [name, service] of Object.entries((compose.services ?? {}) as Record<string, any>)) {
    const env = service?.environment ?? {};
    const pairs = Array.isArray(env) ? env.map(e => String(e).split(/=(.*)/s)) : Object.entries(env);
    for (const [key, value] of pairs) (name === appName ? out.app : out.others).set(key, String(value ?? ''));
  }
  for (const key of out.app.keys()) out.others.delete(key);
  return out;
}

/** The value a compose entry gives the key; null for a $ reference. One to the key itself is blank: it is asked only for a key that is not stored. */
function settledValue(key: string, raw: string): string | null {
  const text = raw.trim();
  if ([`$${key}`, `\${${key}}`, `\${${key}:-}`, `\${${key}-}`].includes(text)) return '';
  return text.replaceAll('$$', '').includes('$') ? null : text;
}

/** Whether a compose entry leaves the key to the person: it refers to the key itself, alone or inside a longer text, without a default of its own (`$KEY`, `${KEY}`, `${KEY:-}`, `${KEY:?message}`, `${KEY:+text}`). */
function asksForItself(key: string, raw: string): boolean {
  const text = raw.replaceAll('$$', '');
  const name = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`\\$${name}(?![A-Za-z0-9_])`).test(text)) return true;
  return [...text.matchAll(new RegExp(`\\$\\{${name}(?:(:?[-?+])([^}]*))?\\}`, 'g'))].some(([, op, rest]) => !op || !op.endsWith('-') || rest === '');
}

/** Whether the clone has ended: git writes the index last, so one in progress or cut short has none. */
export const cloneEnded = (repoPath: string): boolean => fs.existsSync(path.join(repoPath, '.git', 'index'));

/** What the compose of a clone sets. Throws when that file or .env.example is there and does not read. */
export function repoComposeEnv(repoPath: string): ComposeEnv {
  // The list builder reads an unreadable .env.example as an empty one.
  const example = path.join(repoPath, '.env.example');
  if (fs.existsSync(example)) fs.readFileSync(example);
  const composePath = hasExistingCompose(repoPath);
  return composeEnv(composePath ? fs.readFileSync(composePath, 'utf-8') : '');
}

/** The names that the compose of a clone gives a value; none when the files of the clone do not read. */
function setByCompose(repoPath: string): string[] {
  let env: ComposeEnv;
  try {
    env = repoComposeEnv(repoPath);
  } catch {
    return [];
  }
  return [...env.app, ...env.others].filter(([key, raw]) => settledValue(key, raw) !== '' && !asksForItself(key, raw)).map(([key]) => key);
}

const TOKEN_ROW = /^(DISCORD_)?(BOT_|CLIENT_)?TOKEN$/i;

/**
 * The rows of the form that adds a bot from this source, for the screen that draws it and for the check of what was typed.
 * An image has the curated ones alone. `composeSets`: every name that the source's compose gives a value.
 */
export function formRows(source: SourceMeta, mode: DeploymentMode, { scan = false }: { scan?: boolean } = {}): { vars: WizardEnvVar[]; detection?: DetectionResult; sourceScan?: { scanned: number; total: number }; composeSets: string[] } {
  if (source.sourceType === 'docker-image') return { vars: [...findImageEnvHints(source.imageRef || '')], composeSets: [] };
  const repoPath = sourceManager.getSourceRepoPath(source.id);
  // A new bot starts with the default Auth mode.
  const gateway = { dropped: frontingGatewayDropped(mode, undefined), publicUrl: !!process.env.BOT_DOMAIN_BASE };
  const { vars, detection, sourceScan } = buildWizardEnvList(repoPath, { scanSource: scan, sourceUrl: source.url, gateway, devSite: devSitePlace(mode) });

  // A token field of a guided settings file is where the token goes; the setting is read only with tokenFromENV.
  const inFileToken = (detection.configFiles || []).some((cf) => {
    const manifest = findManifest(source.url, cf.targetName);
    return !!manifest && manifestHasInFileToken(manifest);
  });
  const composeSets = setByCompose(repoPath);
  const marked = vars.map((v): WizardEnvVar => {
    if (inFileToken && TOKEN_ROW.test(v.key)) return { ...v, required: false };
    if (!(v.required || v.requiredWhen) || !composeSets.includes(v.key)) return v;
    const { requiredWhen: _settled, ...row } = v;
    return { ...row, required: false, composeSets: true };
  });
  return { vars: marked, detection, ...(sourceScan ? { sourceScan } : {}), composeSets };
}

interface RepoRows {
  stamp: string;
  detected: WizardEnvVar[];
  compose: ComposeEnv;
}
const repoRows = new Map<string, RepoRows>();
const STAMPED = ['.git/index', '.env.example', 'docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'];

// The Database screen asks every few seconds, and a detection scans the source and logs a line: it runs again only when the source changed.
function readRepoRows(repoPath: string, options: { sourceUrl?: string; gateway?: GatewayDeploy; devSite?: DevSitePlace }): RepoRows {
  const key = JSON.stringify([repoPath, options]);
  const stamp = STAMPED.map(name => {
    const stat = fs.statSync(path.join(repoPath, name), { throwIfNoEntry: false });
    return stat ? `${stat.mtimeMs}:${stat.size}` : '';
  }).join('|');
  const held = repoRows.get(key);
  if (held?.stamp === stamp) return held;
  const read = { stamp, compose: repoComposeEnv(repoPath), detected: buildWizardEnvList(repoPath, options).vars };
  repoRows.set(key, read);
  return read;
}

/** Which required rows of the Env screen have no value at the next start, which runs on the deployed compose when there is one. */
export function requiredEnvView(deployed: string | null, ...args: Parameters<typeof buildBotEnvList>): RequiredEnvView {
  const [repoPath, botId, tokenVarName, sourceUrl, gateway, devSite] = args;
  const { vars: stored, undecryptable, corrupt } = getEnvVarsWithStatus(botId);
  const lost = undecryptable.length > 0 ? [`the stored value of ${undecryptable.join(' and ')} no longer decrypts, and the bot does not start until it is entered again with E Env or the encryption key is restored`] : [];
  const cant = (why: string): RequiredEnvView => ({ missing: [], unread: [...lost, why].join('; ') });
  if (corrupt) return cant("the bot's env store could not be read");
  if (!repoPath || !fs.existsSync(repoPath)) return cant("the bot's source is not on this machine");
  if (!cloneEnded(repoPath)) return cant("the bot's source is not complete on this machine");
  let repo: RepoRows;
  try {
    repo = readRepoRows(repoPath, { sourceUrl, gateway, devSite });
  } catch {
    return cant("the files of the bot's source could not be read");
  }
  let env = repo.compose.app;
  try {
    if (deployed !== null) env = composeEnv(deployed).app;
  } catch {
    return cant("the bot's deployed compose file could not be read");
  }
  const rows = botRows(repo.detected, botId, tokenVarName);
  const valueOf = (key: string) => stored[key]?.trim() ?? settledValue(key, env.get(key) ?? repo.compose.others.get(key) ?? '');
  const required = neededRows(rows, key => stored[key] ?? rows.find(r => r.key === key)?.value ?? '');
  const readable = required.filter(r => !r.undecryptable).map(r => r.key);
  const open = readable.filter(key => valueOf(key) === null);
  const unread = [
    ...lost,
    ...(open.length > 0 ? [`the compose file sets ${open.join(' and ')} with a $ reference, which the manager does not work out`] : []),
  ];
  return { missing: readable.filter(key => valueOf(key) === ''), ...(unread.length > 0 ? { unread: unread.join('; ') } : {}) };
}

export interface EditorConfigFile {
  path: string;
  body: string;
  readOnly?: boolean;      // unset: the operator never chose; see repoReadOnly
  repoReadOnly?: boolean;  // with readOnly unset, the mode the repo compose gives this path, when one bind gives one
  enabled: boolean;
  bodyUndecryptable?: boolean;
  inactive?: string;
  fromTemplate?: boolean;
  defaultHash?: string;
}

/** The hash of the text the wizard and the editor offer for each config file of the repository, by path in the container. */
export function repoConfigDefaults(repoPath: string | null, sourceUrl = ''): Map<string, string> {
  const out = new Map<string, string>();
  if (!repoPath || !fs.existsSync(repoPath)) return out;
  const detected = detectBotType(repoPath).configFiles || [];
  for (const cf of [...detected, ...(sourceUrl ? manifestDeclaredConfigFiles(sourceUrl, repoPath, detected) : [])]) {
    const body = applyTemplateModifiers(sourceUrl, cf.targetName, cf.format, cf.rawBody);
    const manifest = findManifest(sourceUrl, cf.targetName);
    out.set(cf.inContainerPath, configFileManager.textHash(manifest ? sanitizeSeedRows(manifest, body) : body));
  }
  return out;
}

/**
 * Gives each file that comes without a defaultHash, and has none in `stored`, the hash of the repository's own text.
 * `sourceId`: null for a bot from a ready image.
 */
export function withDefaultHashes<T extends { path: string; defaultHash?: string }>(files: T[], sourceId: string | null, stored: configFileManager.BotConfigFile[] = []): T[] {
  const offered = new Map(stored.map(f => [f.path, f.defaultHash]));
  const unknown = (f: T) => !!f && typeof f.path === 'string' && !f.defaultHash && !offered.get(f.path.trim());
  if (!sourceId || !files.some(unknown)) return files;
  const defaults = repoConfigDefaults(sourceManager.getSourceRepoPath(sourceId), sourceManager.getSource(sourceId)?.url);
  return files.map((f) => {
    const defaultHash = unknown(f) ? defaults.get(f.path.trim()) : undefined;
    return defaultHash ? { ...f, defaultHash } : f;
  });
}

/**
 * Config-editor view: the detected config files a fresh install would offer
 * (default body run through any per-source template modifier), overlaid with the
 * bot's saved bodies so the post-install editor surfaces baked-in configs even
 * when nothing was saved yet (parity with the env editor). Stored body wins; any
 * stored config not surfaced by detection is appended.
 */
export function buildBotConfigList(
  repoPath: string | null,
  botId: string,
  sourceUrl?: string,
  gateway?: GatewayDeploy
): EditorConfigFile[] {
  const { files: stored, undecryptable } = configFileManager.getConfigFilesWithStatus(botId);
  const storedByPath = new Map(stored.map(s => [s.path, s]));
  const seen = new Set<string>();
  const result: EditorConfigFile[] = [];

  const allDetected = repoPath && fs.existsSync(repoPath) ? (detectBotType(repoPath).configFiles || []) : [];
  const gatewayPaths = new Set(gateway?.dropped ? composeGatewayBindTargets(repoPath) : []);
  const detected = allDetected.filter(cf => !gatewayPaths.has(cf.inContainerPath));
  const declared = (repoPath && fs.existsSync(repoPath) && sourceUrl)
    ? manifestDeclaredConfigFiles(sourceUrl, repoPath, detected) : [];
  for (const cf of [...detected, ...declared]) {
    seen.add(cf.inContainerPath);
    const s = storedByPath.get(cf.inContainerPath);
    result.push({
      path: cf.inContainerPath,
      body: s ? s.body : applyTemplateModifiers(sourceUrl || '', cf.targetName, cf.format, cf.rawBody),
      ...(s && typeof s.readOnly === 'boolean' ? { readOnly: s.readOnly } : {}),
      enabled: s ? s.enabled !== false : true,
      ...(s && undecryptable.includes(s.path) ? { bodyUndecryptable: true } : {}),
      ...(s ? {} : { fromTemplate: true }),
      ...(s?.defaultHash ? { defaultHash: s.defaultHash } : {}),
    });
  }

  for (const s of stored) {
    if (seen.has(s.path)) continue;
    seen.add(s.path);
    result.push({
      path: s.path, body: s.body, ...(typeof s.readOnly === 'boolean' ? { readOnly: s.readOnly } : {}), enabled: s.enabled !== false,
      ...(s.defaultHash ? { defaultHash: s.defaultHash } : {}),
      ...(undecryptable.includes(s.path) ? { bodyUndecryptable: true } : {}),
      ...(gatewayPaths.has(s.path) ? { inactive: gatewayFileNote(gateway!) } : {}),
    });
  }

  const modes = repoBindModes(repoPath, result.filter(f => f.readOnly === undefined).map(f => f.path));
  for (const f of result) {
    const ro = f.readOnly === undefined ? modes.get(f.path) : undefined;
    if (ro !== undefined) f.repoReadOnly = ro;
  }
  return result;
}
