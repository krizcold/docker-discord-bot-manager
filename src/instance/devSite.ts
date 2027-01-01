import { createHmac } from 'crypto';
import type { DevSiteSpec } from '../config/appCapabilities';
import type { DeploymentMode } from '../types';

/** The header Caddy sets on each request to a dev site; the app refuses a request without the right value. */
export const DEV_GATE_HEADER = 'X-Dev-Gate';

export const NO_WEB_PAGES = 'this server has no web pages. Run sudo ./setup.sh to add them.';

/** What a try of the site's address says when the server's login answered. */
export const siteAnswersText = (name: string, url: string) => `The address ${url} answers and asks for the server's login. What ${name} shows behind the login was not tried.`;

/** The app computes the same value from the same token, in lowercase hex. */
export function devGateProof(updateToken: string): string {
  return createHmac('sha256', updateToken).update('dev-site-gate').digest('hex');
}

/** Whether this server can serve a dev site at all, and if not, why. */
export type DevSitePlace = 'served' | 'no-web-pages' | 'casaos';

export function devSitePlace(mode: DeploymentMode): DevSitePlace {
  if (mode === 'casaos') return 'casaos';
  return process.env.BOT_DOMAIN_BASE ? 'served' : 'no-web-pages';
}

export function devSiteHostName(sanitizedName: string): string {
  return `${sanitizedName}.dev.${process.env.BOT_DOMAIN_BASE}`;
}

/** What the site needs and the bot's env does not hold, by the names an operator reads. */
export function devSiteMissing(spec: DevSiteSpec, env: Record<string, string>): string[] {
  return spec.needs.filter(n => !(env[n.key] ?? '').trim()).map(n => n.name);
}

/** What Caddy is told about a dev site. */
export interface DevSiteRoute {
  host: string;
  port: number;
  proof: string;
}

/** The route the manager may write for a bot, or null when the site was turned off for it or anything the site needs is missing. */
export function devSiteRoute(spec: DevSiteSpec, bot: { sanitizedName: string; updateToken?: string; devSiteChoice?: 'off' | 'none' | null }, env: Record<string, string>): DevSiteRoute | null {
  if (bot.devSiteChoice) return null;
  const token = bot.updateToken ?? '';
  if (!process.env.BOT_DOMAIN_BASE || !token.trim() || devSiteMissing(spec, env).length > 0) return null;
  return { host: devSiteHostName(bot.sanitizedName), port: spec.port, proof: devGateProof(token) };
}

/** The dev site as the bot list reports it. */
export interface DevSiteView {
  /** Null when the manager could not tell how this server runs its bots. */
  place: DevSitePlace | null;
  /** The address in the deployed compose. */
  url?: string;
  /** The address a build writes. */
  next?: string;
  /** The redirect address the Discord application needs. */
  returnAddress?: string;
  missing: string[];
  /** Why the manager cannot tell what is missing. */
  unread?: string;
}
