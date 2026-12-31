/** One try of a bot's dev site. The server's web entrance is asked, never the bot's own site, so no answer says anything about what the bot shows behind the login. */
import * as https from 'https';
import type { TLSSocket } from 'tls';
import YAML from 'yaml';
import * as containerManager from '../docker/containerManager';
import type { InstanceConfig } from '../types';

/** Where the web entrance is: its container's name, since a container does not always reach the server's public address. Only the tests change it. */
export const ENTRANCE = { host: 'caddy', port: 443 };

const DOCKER_MS = 4_000;
const REQUEST_MS = 10_000;

type Seen = 'login' | 'no-certificate' | 'unreached' | { status: number };

// The TLS alerts (internal error, unrecognized name) by which the entrance ends a handshake for a name it has no certificate for. The error's code names them only sometimes, its message always.
const NO_CERTIFICATE_ALERT = /SSL alert number (80|112)\b/;

/** Whether a `location` leads to another host than the address that was asked. */
function leadsElsewhere(location: string | undefined, url: string): boolean {
  if (!location) return false;
  try {
    const to = new URL(location, url);
    return /^https?:$/.test(to.protocol) && to.hostname !== new URL(url).hostname;
  } catch {
    return false;
  }
}

/** The address in the deployed compose file: null without one, undefined when the file does not read or is damaged. */
function deployedAddress(botId: string, appName: string): string | null | undefined {
  const text = containerManager.readDeployedCompose(botId, appName);
  if (text !== null && YAML.parseDocument(text).errors.length > 0) return undefined;
  const url = containerManager.deployedSite(botId);
  return url === undefined ? undefined : url || null;
}

function askEntrance(url: string): Promise<Seen> {
  const host = new URL(url).hostname;
  return new Promise(resolve => {
    const req = https.request({
      host: ENTRANCE.host, port: ENTRANCE.port, servername: host, path: '/', headers: { Host: host, Accept: 'text/html' },
      agent: false, rejectUnauthorized: true,
    });
    const end = (seen: Seen) => {
      clearTimeout(timer);
      resolve(seen);
      req.destroy();
    };
    const timer = setTimeout(() => end('unreached'), REQUEST_MS);
    req.on('response', res => end(leadsElsewhere(res.headers.location, url) ? 'login' : { status: res.statusCode! }));
    req.on('error', err => {
      const refused = !!(req.socket as TLSSocket | null)?.authorizationError || NO_CERTIFICATE_ALERT.test(err.message);
      end(refused ? 'no-certificate' : 'unreached');
    });
    req.on('close', () => end('unreached'));
    req.end();
  });
}

/** Whether the bot's app runs; undefined when docker did not say so in time. */
async function appRuns(bot: InstanceConfig): Promise<boolean | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), DOCKER_MS); });
  try {
    const app = await Promise.race([containerManager.runningAppContainer(bot), late]);
    return app === undefined ? undefined : app !== null;
  } finally {
    clearTimeout(timer);
  }
}

/** GET /:id/dev-site/try. It ends within 15 s, holds no lock and stores nothing. */
export async function tryDevSite(botId: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const bot = containerManager.getBot(botId);
  if (!bot) return { status: 404, body: { success: false, error: 'Bot not found' } };
  const name = bot.displayName;
  // Whether a site stands is read from the compose file, so the server's mode is not asked: finding it can take longer than a try may.
  const missing = containerManager.devSiteView(bot, 'docker')?.missing ?? [];
  const url = deployedAddress(botId, bot.sanitizedName);
  if (bot.devSiteChoice || missing.length > 0 || url === null) {
    return { status: 409, body: { success: false, error: `The dev site of ${name} is off, so there is no address to try.`, missing } };
  }

  const answer = (state: 'login' | 'unsure', text: string) => ({ status: 200, body: { success: true, state, text } });
  const unsure = (why: string) => answer('unsure', `Can't confirm that the dev site of ${name} opens: ${why}.`);
  if (url === undefined) return unsure("the bot's compose file does not read, so its address is not known");
  const runs = await appRuns(bot);
  if (runs === false) return unsure(`${name} does not run`);
  const seen = runs ? await askEntrance(url) : 'unreached';
  if (seen === 'login') return answer('login', `The address ${url} answers and asks for the server's login. What ${name} shows behind the login was not tried.`);
  if (seen === 'no-certificate') return unsure('the server has no valid certificate for its address yet');
  if (seen === 'unreached') return unsure("the manager could not reach the server's web entrance");
  return unsure(`the server's web entrance answered ${seen.status} and did not ask for the login`);
}
