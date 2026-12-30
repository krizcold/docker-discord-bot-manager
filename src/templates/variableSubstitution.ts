/**
 * Variable Substitution System
 *
 * Replaces placeholder variables in docker-compose.yml files with actual values.
 */

import { parseDocument } from 'yaml';
import { BotConfig } from '../types';
import { getAppServiceName } from './pcsProcessing';

/**
 * Standard variables that can be substituted in compose files.
 */
export interface SubstitutionVariables {
  [key: string]: string;
}

/**
 * Builds the substitution variables object from bot config and environment.
 */
export function buildSubstitutionVariables(bot: BotConfig): SubstitutionVariables {
  const env = process.env;

  const refScheme = env.REF_SCHEME || 'http';
  const refDomain = env.REF_DOMAIN || 'localhost';
  const refPort = env.REF_PORT || '3000';
  const refSeparator = env.REF_SEPARATOR || '-';
  const refNet = env.REF_NET || 'pcs';
  const dataRoot = env.DATA_ROOT || '/DATA';
  const puid = env.PUID || '1000';
  const pgid = env.PGID || '1000';

  const vars: SubstitutionVariables = {
    // Bot-specific variables
    APP_ID: `bot-${bot.id}`,

    // AppShield optional login credentials (distinct from the OS `USER` var below).
    // Empty by default -> AppShield credential login disabled (the gateway falls back to its other configured auth, if any).
    WEBUI_USER: bot.envVars?.['WEBUI_USER'] || '',
    WEBUI_PASSWORD: bot.envVars?.['WEBUI_PASSWORD'] || '',
    BOT_MANAGER_API: `${refScheme}://${refDomain}:${refPort}`,
    BOT_MANAGER_INTERNAL_URL: env.BOT_MANAGER_INTERNAL_URL || `http://discordbotmanagerapp:${env.PORT || '8080'}`,

    // User/group
    PUID: puid,
    PGID: pgid,

    // REF variables
    REF_DOMAIN: refDomain,
    REF_SCHEME: refScheme,
    REF_PORT: refPort,
    REF_SEPARATOR: refSeparator,
    REF_NET: refNet,
    REF_DEFAULT_PORT: env.REF_DEFAULT_PORT || '80',

    // Data and system
    DATA_ROOT: dataRoot,
    TZ: env.TZ || 'UTC',
    USER: env.USER || 'root',

    // APP_* variables (platform standard)
    APP_DEFAULT_PASSWORD: env.APP_DEFAULT_PASSWORD || 'casaos',
    APP_DOMAIN: env.APP_DOMAIN || '',
    APP_PUBLIC_IP_DASH: env.APP_PUBLIC_IP_DASH || '',
    AppID: bot.sanitizedName,

    // SMTP
    SMTP_HOST: env.SMTP_HOST || '',
    SMTP_PORT: env.SMTP_PORT || '',
  };

  // Add bot's env vars as substitution variables
  if (bot.envVars) {
    for (const [key, value] of Object.entries(bot.envVars)) {
      vars[key] = value;
    }
  }

  return vars;
}

// '$$' is compose's escape for '$' and never starts a name.
const REFERENCE = /\$\$|\$\{([^{}$]*)\}|\$([A-Za-z0-9_]+)/g;
const has = (vars: SubstitutionVariables, key: string): boolean => Object.prototype.hasOwnProperty.call(vars, key);

/**
 * Applies variable substitution to a compose file content.
 *
 * Replaces variables in these formats:
 * - $VARIABLE_NAME
 * - ${VARIABLE_NAME}
 *
 * @param compose - Raw docker-compose.yml content
 * @param bot - Bot configuration
 * @returns Processed compose content with variables replaced
 */
export function applyVariableSubstitution(compose: string, bot: BotConfig): string {
  const vars = buildSubstitutionVariables(bot);

  // One pass, so an inserted value is never scanned again
  return compose.replace(REFERENCE, (match, braced, bare) => {
    const key: string | undefined = braced ?? bare;
    if (key === undefined || !has(vars, key)) return match;
    // compose interpolates every string in the file, so a literal '$' is written '$$'
    return String(vars[key] ?? '').replace(/\$/g, '$$$$');
  });
}

const LOGIN_ENTRIES: Record<string, string> = { USER: 'WEBUI_USER', PASSWORD: 'WEBUI_PASSWORD' };

/**
 * The names whose value applyVariableSubstitution puts into this compose. An entry of the app's environment that is
 * exactly `NAME: $NAME` does not count, because every start writes it again, and neither does the login of a gateway,
 * `USER: $WEBUI_USER` or `PASSWORD: $WEBUI_PASSWORD` in the environment of any service.
 */
export function substitutedNames(compose: string, vars: SubstitutionVariables): string[] {
  const found = new Set<string>();
  const read = (text: string) => {
    for (const [, braced, bare] of text.matchAll(REFERENCE)) {
      const key: string | undefined = braced ?? bare;
      if (key !== undefined && has(vars, key)) found.add(key);
    }
  };
  let parsed: any;
  try {
    const doc = parseDocument(compose);
    if (doc.errors.length === 0) parsed = doc.toJSON();
  } catch { /* read as one text below */ }
  if (!parsed || typeof parsed !== 'object') {
    read(compose);
    return [...found];
  }
  const app = getAppServiceName(parsed);
  const appEnv = app ? parsed.services[app]?.environment : undefined;
  const environments = new Set<unknown>(Object.values<any>(parsed.services ?? {}).map(svc => svc?.environment));
  const is = (name: string, value: unknown) => value === `$${name}` || value === `\${${name}}`;
  const writtenAgain = (env: unknown, key: string, value: unknown) => (env === appEnv && is(key, value))
    || (environments.has(env) && has(LOGIN_ENTRIES, key) && is(LOGIN_ENTRIES[key], value));
  const walk = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) {
        const [, key, text] = (environments.has(value) && typeof item === 'string' && /^([^=]+)=(.*)$/s.exec(item)) || [];
        if (key === undefined || !writtenAgain(value, key, text)) walk(item);
      }
    } else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        read(key);
        if (!writtenAgain(value, key, item)) walk(item);
      }
    } else if (typeof value === 'string') read(value);
  };
  walk(parsed);
  return [...found];
}

/** Names taken from a compose before applyVariableSubstitution, as they stand in the compose after it. */
export function substituteVariablesInNames(names: ReadonlySet<string> | undefined, bot: BotConfig): Set<string> | undefined {
  return names && new Set([...names].map(name => applyVariableSubstitution(name, bot)));
}

/**
 * Validates that all required variables are present in the bot config.
 * Returns list of missing required variables.
 */
export function validateRequiredVariables(compose: string, bot: BotConfig): string[] {
  const missing: string[] = [];

  // Check for common required variables that might be in compose
  const requiredPatterns = [
    { pattern: /\$\{?DISCORD_TOKEN\}?/, envKey: 'DISCORD_TOKEN' },
    { pattern: /\$\{?CLIENT_ID\}?/, envKey: 'CLIENT_ID' },
  ];

  for (const { pattern, envKey } of requiredPatterns) {
    if (pattern.test(compose)) {
      if (!bot.envVars?.[envKey]) {
        missing.push(envKey);
      }
    }
  }

  return missing;
}

/**
 * Extracts all variable placeholders from a compose file.
 * Useful for debugging and showing users what variables are expected.
 */
export function extractVariables(compose: string): string[] {
  const variables = new Set<string>();

  // '$$' is compose's escape for one '$' and starts no name, as in applyVariableSubstitution
  for (const match of compose.matchAll(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_])/g)) {
    const name = match[1] ?? match[2];
    if (name !== undefined) variables.add(name);
  }

  return Array.from(variables).sort();
}
