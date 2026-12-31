/**
 * Data-driven per-SOURCE APP CAPABILITIES (PLAN_REPLICATION 20.11/20.16), keyed
 * by repo URL exactly like TEMPLATE_MODIFIERS and INSTALL_MANIFESTS. A record
 * declares what an app supports so the manager's database lifecycle stays a
 * generic "managed Postgres companion" capability with no per-bot branch: the
 * record says what this app calls its database, which guided env rows it
 * offers and where to reach its lifecycle hooks.
 *
 * INSTALL_MANIFESTS is per config FILE (match + target basename); this registry
 * is per SOURCE, so it sits beside it rather than as a field on it.
 */
import { matchesSource, SourceMatch } from './sourceMatch';
import type { WizardEnvVar } from '../env/envList';

/**
 * The companion database the manager provisions for this app. Identity lives
 * here because the sidecar's role and user are the app's choice, and the env
 * keys because only the app knows where it reads its own DSN.
 */
export interface CompanionDbSpec {
  /** Where the app keeps the id of its store: a restore compares the two and clears the recorded one when it differs. */
  store?: CompanionStoreSpec;
  engine: 'postgres';
  user: string;
  database: string;
  /**
   * The env keys this companion's DSN reaches the app through. Each has its own
   * lifecycle, stated per key: do not assume one rule covers the block.
   */
  env: {
    /**
     * Container-name DSN, the form that resolves on the shared network.
     * Authored by the manager in its env store, the instance record and the
     * deployed compose, on the instance that HOSTS the companion, and retired
     * on every instance that does not: a node that does not own the database
     * must not carry a pin to it.
     */
    url: string;
    /**
     * Backend selector the app reads, e.g. DATA_BACKEND=postgres. Operator-set:
     * a new install stores `value` unless the create names another, the install
     * wizard owns the field, and the companion lifecycle never authors it. It reads it as the provisioning gate (against the merged env
     * view) and re-asserts it in the ENV STORE ONLY when the operator's switch
     * adopts a copy they promoted, so on an adopted node it reaches the
     * container through the app's own store rather than the compose; the deployed compose carries it only where
     * the operator's own save put it in the instance record. Retired from all
     * three stores with the rest of the block on an instance that stops hosting:
     * left behind, the next rebuild reads it with no URL beside it and mints a
     * fresh sidecar for a node that just stopped owning a database.
     */
    mode?: { key: string; value: string };
  };
  /**
   * Path (relative to the app's data dir) of the app's OWN env file. The
   * manager reads it ONLY to recover this app's companion credentials in flows
   * where the app is stopped and no hook can answer (ruling F1 2026-09-01); a
   * present-but-unparseable value refuses loudly rather than guessing. The DSN
   * query spelling the manager authors (sslmode=no-verify, the node-postgres
   * form) is a manager constant, not a per-app field (ruling F2 2026-09-01).
   */
  appEnvFile?: string;
  /** Where the app's data folder is mounted in its container; the certificate files of a join land under it. */
  appDataPath?: string;
  /**
   * The app's processes answer contract 11's save order: Maintenance and Off write smdb_manager.save_order and wait
   * for every shard claim holder's answer in smdb_manager.save_acks before the login is blocked.
   */
  saveOrder?: boolean;
}

/**
 * The id an app gives its store, kept as a JSON string in a key and value table of the database, and recorded in a JSON
 * file of its data folder. The app takes the id of the database it finds when the record holds null, and refuses a
 * database whose id differs from the record, unless the database's lineage (a JSON list of ids) holds the recorded one.
 */
export interface CompanionStoreSpec {
  /** Under the app's data folder. */
  recordFile: string;
  idField: string;
  schema: string;
  table: string;
  idKey: string;
  lineageKey: string;
}

/**
 * Where this app serves the manager-facing lifecycle surface. The ACTIONS are
 * the capability contract and are the same for every app that implements it
 * (see AppHookAction); only the location and port are per-app. Auth is always
 * the per-instance token the manager already mints, sent as X-Bot-Token.
 */
export interface AppHooksSpec {
  /** Path the actions hang off, e.g. "/api/managed". */
  basePath: string;
  /** Container port the app serves on when no env overrides it. */
  port: number;
  /** Env var that overrides the port for this instance. */
  portEnvKey?: string;
  /** The file under the app's data folder that holds its saved maintenance state ({ state, message, since }). */
  stateFile?: string;
}

/** The app's own console in its running container: the command the manager runs a verb with, the verb's words after it. */
export interface AppConsoleSpec {
  command: string[];
}

/**
 * A site for the app's devs on a port of its own. The manager gives it an address only behind the server's login and
 * with the proof the app checks, and never publishes the port on the host.
 */
export interface DevSiteSpec {
  /** Container port. */
  port: number;
  /** The env key the app reads the site's address from; only the manager writes it. */
  urlKey: string;
  /** Path of the sign-in's return address, under the site's address. */
  returnPath: string;
  /** The env keys the app needs before it opens the port, by the name an operator reads; `siteField` marks a form field that is offered for the site alone. */
  needs: Array<{ key: string; name: string; siteField?: true }>;
}

export interface AppCapabilityManifest {
  match: SourceMatch;
  companionDb?: CompanionDbSpec;
  /** The guided install and edit rows for this app's fleet settings, rendered verbatim. */
  wizardFields?: WizardEnvVar[];
  hooks?: AppHooksSpec;
  /** The manager offers Bot settings only for an app that declares its console. */
  console?: AppConsoleSpec;
  /** The app installs modules from repositories and takes a list of them at its first start (its console's `appstore repos` and `appstore repo-add`); the install form asks for it. */
  firstRepos?: true;
  devSite?: DevSiteSpec;
}

/** The lifecycle actions an app implementing the hook contract must serve. */
export type AppHookAction =
  | 'facts'
  | 'confirm-fresh'
  | 'maintenance'
  | 'notify-owner'
  | 'switch-notice'
  | 'addresses'
  | 'migrate'
  | 'memory';

// Shared by the companion declaration and the guided rows below, so a wizard
// row can never drift from the declared key it edits.
const smdbDbEnv = {
  url: 'DATA_BACKEND_URL',
  mode: { key: 'DATA_BACKEND', value: 'postgres' },
};

function smdbWizardFields(): WizardEnvVar[] {
  const base = { defaultValue: '', required: false, source: 'compose' as const, sensitive: false, autoWired: false, group: 'Fleet' };
  return [
    {
      ...base,
      group: undefined,
      key: 'DEVS',
      displayLabel: 'Devs',
      description: "Discord user ids of the bot's devs; put a comma between two ids. A dev opens the bot's System panels in Discord, to update the bot and its modules and to change its settings and data. A dev also needs the Administrator permission in the bot's main server (GUILD_ID). Blank: nobody can open those panels in Discord.",
      list: true,
    },
    {
      ...base,
      group: undefined,
      key: 'DISCORD_CLIENT_SECRET',
      displayLabel: 'Discord Client Secret',
      description: "The client secret of the bot's Discord application (its OAuth2 page), for the dev site: a web page where the devs above manage the bot. With DISCORD_CLIENT_ID set, the secret of that application. Blank: the dev site stays off.",
      sensitive: true,
    },
    {
      ...base,
      key: 'FLEET_SHARD_COUNT',
      displayLabel: 'Fleet Shard Count',
      description: "Total shards across all machines. Blank = Discord's recommended count. Changing it reshards the whole bot; on a database bot, machines whose value did not change follow the database.",
      inputType: 'number' as const,
      min: 1,
      step: 1,
      advanced: true,
    },
    {
      ...base,
      key: 'FLEET_SHARD_CAPACITY',
      displayLabel: 'Fleet Shard Capacity',
      description: 'How many shards this machine takes before others do; default 1, 0 for none. A machine takes more when no other machine has room.',
      inputType: 'number' as const,
      min: 0,
      step: 1,
      showWhen: { key: smdbDbEnv.mode.key, equals: smdbDbEnv.mode.value },
      advanced: true,
    },
    {
      ...base,
      key: 'FLEET_TAKEOVER_SECONDS',
      displayLabel: 'Fleet Takeover Seconds',
      description: 'Seconds another machine waits before it takes a shard this machine stopped renewing; a whole number from 15 to 3600, default 30. This machine leaves Discord when it has not renewed for two thirds of it.',
      inputType: 'number' as const,
      min: 15,
      max: 3600,
      step: 1,
      showWhen: { key: smdbDbEnv.mode.key, equals: smdbDbEnv.mode.value },
      advanced: true,
    },
    {
      ...base,
      key: 'FLEET_SHARD_RETURN',
      displayLabel: 'Fleet Shard Return',
      description: "true: once a machine with room has been healthy for 5 minutes, this machine gives it back the shards it first held and moves to it the shards above this machine's target. false: this machine does neither. Default true.",
      defaultValue: 'true',
      options: [{ value: 'true' }, { value: 'false' }],
      showWhen: { key: smdbDbEnv.mode.key, equals: smdbDbEnv.mode.value },
      advanced: true,
    },
    {
      ...base,
      key: 'FLEET_RESHARD_OVERLAP',
      displayLabel: 'Fleet Reshard Overlap',
      description: 'Reshard beside the running shards when every machine has room. false: the bot reshards only when FLEET_SHARD_COUNT changes, by stopping and starting every machine. Default true.',
      defaultValue: 'true',
      options: [{ value: 'true' }, { value: 'false' }],
      advanced: true,
    },
    {
      ...base,
      key: 'NODE_NAME',
      displayLabel: 'Node Name',
      description: "A friendly name for this instance in the Fleet view (e.g. 'yundera', 'home-pc').",
      groupHelp: 'Data Backend is where the bot keeps its data. The other settings are for one bot identity on several machines; a bot on one machine leaves them as they are.',
    },
    {
      ...base,
      key: smdbDbEnv.mode.key,
      displayLabel: 'Data Backend',
      description: "postgres keeps the data in a database. With a blank Database URL the manager makes that database on this server, takes hourly backups of it and can restore one. file keeps the data in JSON files in the bot's data folder: no database, and none of those backups.",
      defaultValue: smdbDbEnv.mode.value,
      unsetValue: 'file',
      options: [{ value: smdbDbEnv.mode.value }, { value: 'file' }],
      advanced: true,
    },
    {
      ...base,
      key: smdbDbEnv.url,
      displayLabel: 'Database URL',
      description: "Blank makes a managed Postgres on this server, which becomes the main database. To use another machine's database, paste the join code from that machine's manager. A postgresql:// URL uses an external database.",
      sensitive: true,
      showWhen: { key: smdbDbEnv.mode.key, equals: smdbDbEnv.mode.value },
      placeholder: 'blank = managed Postgres on this server',
      advanced: true,
    },
    {
      ...base,
      key: 'DATA_NOTICE_CHECK',
      displayLabel: 'Switch Notice Check',
      description: "on: before it uses its database, the bot reads the switch notices in its owner's DMs, and while it cannot read them it waits, says it can't confirm its database is the main, and DMs the owner once. off: when it cannot read them, the bot starts on the databases alone. Choose off only for a bot that cannot read its owner's DMs.",
      defaultValue: 'on',
      options: [{ value: 'on' }, { value: 'off' }],
      showWhen: { key: smdbDbEnv.mode.key, equals: smdbDbEnv.mode.value },
      advanced: true,
    },
  ];
}

const superModularDiscordBot: AppCapabilityManifest = {
  match: { urlContains: 'modular-discord-bot' },
  companionDb: {
    engine: 'postgres',
    user: 'smdb',
    database: 'smdb',
    env: smdbDbEnv,
    appEnvFile: '.env',
    appDataPath: '/data',
    saveOrder: true,
    store: { recordFile: '.backend.json', idField: 'storeId', schema: 'smdb_data', table: 'meta', idKey: 'store_id', lineageKey: 'store_lineage' },
  },
  wizardFields: smdbWizardFields(),
  hooks: {
    basePath: '/api/managed',
    port: 8080,
    portEnvKey: 'WEBUI_PORT',
    stateFile: 'maintenance.json',
  },
  console: { command: ['node', '/app/dist/cli/smdb.js'] },
  firstRepos: true,
  devSite: {
    port: 8081,
    urlKey: 'DEV_SITE_URL',
    returnPath: '/auth/discord/callback',
    needs: [
      { key: 'DISCORD_CLIENT_SECRET', name: 'the Discord client secret', siteField: true },
      { key: 'DEVS', name: 'the dev list (DEVS)' },
      { key: 'CLIENT_ID', name: "the bot's application id (CLIENT_ID)" },
    ],
  },
};

export const APP_CAPABILITIES: AppCapabilityManifest[] = [
  superModularDiscordBot,
];

/** The capability record for a source URL, or null when the app declares none. */
export function findAppCapabilities(sourceUrl: string | null | undefined): AppCapabilityManifest | null {
  if (!sourceUrl) return null;
  return APP_CAPABILITIES.find(record => matchesSource(record.match, sourceUrl)) || null;
}

/** The env keys only the manager writes for an app: its own wiring, and the address of a dev site the app declares. */
export function managerEnvKeys(sourceUrl: string | null | undefined): Set<string> {
  const siteKey = findAppCapabilities(sourceUrl)?.devSite?.urlKey;
  return new Set(['BOT_ID', 'BOT_MANAGER_UPDATE_TOKEN', 'BOT_MANAGER_INTERNAL_URL', ...(siteKey ? [siteKey] : [])]);
}

/** The settings of the app of `sourceUrl` that the manager reads from the bot's record, where no secret stands. */
export function recordEnvKeys(sourceUrl: string | null | undefined): string[] {
  const caps = findAppCapabilities(sourceUrl);
  return [caps?.companionDb?.env.mode?.key, caps?.hooks?.portEnvKey].filter((key): key is string => !!key);
}
