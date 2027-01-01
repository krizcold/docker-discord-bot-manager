import { findAppCapabilities } from '../../../config/appCapabilities';
import { NO_WEB_PAGES, siteAnswersText } from '../../../instance/devSite';
import { Bot, botName, setDevSiteChoice, tryDevSite } from '../api';
import { page, PageLine } from '../boxes';
import type { Style } from '../canvas';
import { radio } from '../fields';
import type { Session } from '../session';
import type { Ui } from '../ui';
import { formHelp, refusedFor, Settings, SITE, SiteChoice, siteOf, ValueField } from './settings';
import type { Views } from './view';
import { capital, End, findText, named, NO_REASON, sentence } from './words';
import type { Works } from './work';

/** How often the address is tried by itself, and for how long: a first certificate takes a while. */
export const SITE_TIMES = { everyMs: 10_000, forMs: 180_000 };
const TRY_MS = 20_000;
const CHOICE_MS = 15_000;

const CHOICES: Array<{ value: SiteChoice; label: string }> = [{ value: 'on', label: 'on' }, { value: 'off', label: 'off' }, { value: 'none', label: 'this bot needs no dev site' }];

/** Said of the choice alone: whether the site answers is another matter. */
const ALREADY: Record<SiteChoice, string> = {
  on: 'The dev site is turned on for this bot already.', off: 'The dev site is turned off for this bot already.', none: 'This bot is marked as needing no dev site already.',
};

/** Whether the site has an address in use that neither a choice nor a missing value takes away. */
const stands = ({ devSite: site, devSiteChoice }: Bot) => site?.place === 'served' && !!site.url && !devSiteChoice && !site.missing.length;

const hasAddress = ({ devSite }: Bot) => !!(devSite?.url ?? devSite?.next);

/** Why no form of the dev site can be opened for the bot; null when one can. */
function noSite(bot: Bot): string | null {
  const site = bot.devSite;
  if (!site) return `${botName(bot)} has no dev site.`;
  if (site.place === 'casaos') return 'The manager serves no dev site on CasaOS.';
  if (site.place === 'no-web-pages') return `The dev site needs web pages, and ${NO_WEB_PAGES}`;
  return site.place === null ? "Can't confirm whether a dev site can stand here: the manager could not tell how this machine runs its bots." : null;
}

/** The dev site of the bots: its form, the choice that is only stored, and the page with its two addresses. */
export class Site {
  /** The bot whose page a person opened. */
  private opened: string | null = null;
  /** The bots whose site was turned on from here, until the page showed how that ended. */
  private readonly turnedOn = new Set<string>();
  private trying: { botId: string; until: number; text: string; busy: boolean; timer?: NodeJS.Timeout } | null = null;
  private shows = false;

  constructor(private readonly session: Session, private readonly views: Views, private readonly works: () => Works, private readonly settings: () => Settings, private readonly say: (text: string, style: Style) => void, private readonly changed: () => void) {}

  /** What D does: the page of a site that stands, else the form that turns it on. */
  press(bot: Bot): void {
    if (stands(bot)) {
      this.opened = bot.id;
      this.follow();
    } else this.openForm(bot, 'on');
  }

  /** Takes the site out of the needs: only stored while no site stands, else with the form that says what it does. */
  notNeeded(bot: Bot): void {
    if (bot.devSite?.url) this.openForm(bot, 'none');
    else void this.store(bot, 'none').then((no) => { if (no) this.say(no, 'warn'); });
  }

  openForm(bot: Bot, first?: SiteChoice): void {
    const settings = this.settings();
    const env = settings.env(bot);
    const no = noSite(bot) ?? this.works().taken(bot) ?? (env ? null : `The settings of ${botName(bot)} are not read now.`);
    if (no) return this.say(no, 'warn');
    const site = bot.devSite!;
    /** What holds already; null for a site that is off without anybody having chosen that, which the next build turns on. */
    const now: SiteChoice | null = bot.devSiteChoice ?? (stands(bot) ? 'on' : null);
    const before = settings.keptOf(bot.id);
    let choice = siteOf(before) ?? first ?? now ?? 'off';
    const opened = choice;
    const needs = findAppCapabilities(bot.sourceUrl)?.devSite?.needs ?? [];
    const wanted = site.missing.map((name) => ({ name, key: needs.find((n) => n.name === name)?.key })).filter(({ key }) => !key || before.get(key)?.value == null);
    const unknown = wanted.filter((n) => !n.key).map((n) => n.name);
    const fields = wanted.flatMap(({ key }) => {
      if (!key) return [];
      const v = env!.vars?.find((x) => x.key === key) ?? { key, sensitive: true };
      // A list is one line here, so that three fields have room in a small window.
      return [new ValueField({ ...v, list: false, inactive: undefined }, named(v, env!.tokenVarName)[0], undefined, settings.touched)];
    });
    const on = () => choice === 'on';
    const stored = () => !on() && !site.url && settings.count(bot) === Number(before.has(SITE));
    const hints: Record<string, string> = { DEVS: 'Discord user ids, with a comma between two', CLIENT_ID: 'on the page General Information of that application' };
    const secret = fields.some((x) => x.label === 'Discord client secret');
    settings.show({
      id: 'site', key: () => SITE, botId: bot.id, title: `The dev site of ${botName(bot)}`, about: 'the dev site',
      text: [
        'The dev site is a web page of the bot for its admins, who sign in with Discord.', site.unread ? `Can't confirm what it needs: ${sentence(site.unread)}` : '', secret ? `It needs the Discord client secret. ${findText('Discord client secret')}` : '',
      ].filter(Boolean).join('\n'),
      help: formHelp('Off and "this bot needs no dev site" both take the site away and keep the Discord client secret, so it can be turned on again without typing it. With "needs no dev site" the program does not remind you of it any more.'),
      rows: () => CHOICES.length + (on() ? fields.length * 3 : 0),
      draw(ui, x, y, w) {
        radio(ui, 'site', x, y, w, { values: CHOICES, value: choice, autofocus: 1, onChange: (value) => { choice = value; settings.touched(); } });
        if (!on()) return;
        fields.forEach((value, i) => {
          const at = y + CHOICES.length + i * 3;
          const refused = this.wrong?.includes(value.v.key) ? this.refused?.get(value.v.key) : undefined;
          const problem = refused && settings.isSame(bot.id, value.v.key, refused.value, value.text()) ? refusedFor(refused) : undefined;
          ui.canvas.text(x, at, problem ? `${value.label}: ${problem}` : `${value.label}${hints[value.v.key] ? `, ${hints[value.v.key]}` : ''}:`, problem ? 'warn' : 'title', w);
          value.draw(ui, `value ${value.v.key}`, x, at + 1, w, i === 0 ? 2 : undefined);
        });
      },
      changed: () => choice !== opened || fields.some((x) => x.changed()),
      blocked: () => {
        if (now && choice === now && !before.has(SITE)) return ALREADY[now];
        if (!on()) return undefined;
        if (unknown.length) return `It also needs ${unknown.join(' and ')}. Fill that in in the settings first.`;
        const empty = fields.find((x) => !x.text().trim());
        return empty ? `${empty.v.sensitive ? 'Paste' : 'Fill in'} the ${empty.label} first.` : undefined;
      },
      put: (kept) => {
        const next = on() ? fields.reduce((all, x) => settings.change(bot.id, env!.vars ?? [], all, x.v.key, x.text(), x.hides, x.picked), kept) : kept;
        return settings.choose(bot.id, next, choice, now);
      },
      clear: (key) => {
        for (const x of fields) if (x.v.key === key) {
          x.picked = false;
          x.put('');
        }
      },
      secretField: (ui) => (on() ? fields.find((x) => ui.focused === `value ${x.v.key}` && x.v.sensitive) ?? fields.find((x) => x.v.sensitive) ?? null : null),
      alone: () => (stored() ? { text: 'Only this choice is stored. The bot goes on as it is.', save: () => this.store(bot, choice as 'off' | 'none') } : null),
    });
  }

  /** Stores a choice by which no site has to go or come; gives back why it was not stored. */
  private async store(bot: Bot, choice: 'off' | 'none'): Promise<string | null> {
    const no = noSite(bot) ?? this.session.sendBlock(bot.id);
    if (no) return no;
    const name = botName(bot);
    const r = await setDevSiteChoice(this.session.client, bot.id, choice, CHOICE_MS);
    if (this.session.isStopped) return null;
    this.session.reread();
    if (r.ok === true) this.settings().dropSite(bot.id);
    if (r.ok === true) this.say(choice === 'none' ? `${name} is marked as needing no dev site. D has the choice again.` : `The dev site of ${name} stays off.`, 'good');
    return r.ok === true ? null : r.ok === null ? `Can't confirm that this was saved: the manager did not answer (${r.text}).` : `Not saved: ${sentence(r.text)}`;
  }

  // The page

  sent(bot: Bot): void {
    this.turnedOn.add(bot.id);
  }

  /** The good end of a save that turned the site on. */
  private endOf(bot: Bot): End | null {
    const end = this.turnedOn.has(bot.id) ? this.works().end(bot) : null;
    return end?.kind === 'changes' && end.outcome === 'good' && stands(bot) && !this.works().running(bot) ? end : null;
  }

  /** Whether the page of this bot shows. */
  isOpen(bot: Bot): boolean {
    return (this.opened === bot.id && hasAddress(bot)) || !!this.endOf(bot);
  }

  private close(bot: Bot): void {
    if (this.endOf(bot) && !this.works().closeEnd(bot)) return;
    this.opened = null;
    this.turnedOn.delete(bot.id);
    this.follow();
  }

  attach(): void {
    this.shows = true;
  }

  detach(): void {
    this.shows = false;
    this.follow();
  }

  /** Begins to try the address while its page shows, and ends that when it does not. */
  follow(): void {
    const bot = this.views.bot();
    if (bot && (this.opened !== bot.id || !hasAddress(bot))) this.opened = null;
    const botId = this.shows && bot && this.isOpen(bot) ? bot.id : null;
    if (botId === (this.trying?.botId ?? null)) return;
    clearTimeout(this.trying?.timer);
    this.trying = botId ? { botId, until: Date.now() + SITE_TIMES.forMs, text: '', busy: false } : null;
    if (botId) void this.tryOnce();
  }

  private async tryOnce(): Promise<void> {
    const { trying } = this;
    if (!trying || trying.busy) return;
    clearTimeout(trying.timer);
    trying.busy = true;
    const bot = this.session.bot(trying.botId);
    const r = await tryDevSite(this.session.client, trying.botId, TRY_MS);
    if (this.trying !== trying) return;
    trying.busy = false;
    trying.text = r.ok === true ? r.value.text : r.ok === false ? sentence(r.text || NO_REASON) : `Can't confirm that the dev site of ${bot ? botName(bot) : 'the bot'} opens: the manager did not answer (${r.text}).`;
    if (Date.now() < trying.until && r.ok !== false && !(r.ok === true && r.value.state === 'login')) {
      trying.timer = setTimeout(() => void this.tryOnce(), SITE_TIMES.everyMs);
      trying.timer.unref?.();
    }
    this.changed();
  }

  /** Draws the page over the whole width: each address stands alone on its row, so that it can be marked and copied. */
  draw(ui: Ui, bot: Bot, y: number, h: number): void {
    const site = bot.devSite!;
    const end = this.endOf(bot);
    if (end) ui.hold(end.id);
    const url = site.url ?? site.next ?? '';
    // The manager names the return address of the next address, which can differ from the one in use.
    const back = site.returnAddress && site.next ? site.returnAddress.replace(site.next, url) : site.returnAddress ?? '';
    const { trying } = this;
    const lines: PageLine[] = [
      ...(end ? [{ text: capital(end.text), style: 'good' as const }] : []),
      'Three things are left for you. The program cannot see whether they are done.',
      "1. Tell Discord the return address. In the Discord developer portal, open the bot's application, then OAuth2. Under Redirects, add this address, then press Save Changes:",
      { address: back },
      '2. Open the dev site in your browser. The login page of the server comes first: sign in there with the account devs.',
      { address: url },
      '3. Then sign in with Discord, as one of the admins of the bot.',
      { text: trying?.busy && !trying.text ? 'Trying the address.' : trying?.text ?? '', style: 'accent', room: [siteAnswersText(botName(bot), url)] },
      { text: 'F4 pauses the mouse, so that you can mark an address and copy it.', style: 'muted' },
    ];
    page(ui, `dev site ${bot.id}`, y, h, {
      title: `The dev site of ${botName(bot)}`, lines,
      buttons: [
        { label: end ? 'Done' : 'Close', key: 'esc', main: true, safe: true, onPress: () => this.close(bot) },
        { label: 'Check again', key: 'f9', onPress: () => { void this.tryOnce(); } },
        ...(end ? [] : [{ label: 'Change it', key: 'c', onPress: () => { this.opened = null; this.follow(); this.openForm(bot); } }]),
      ],
    });
  }
}
