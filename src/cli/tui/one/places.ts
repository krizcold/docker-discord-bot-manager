import { canBrowseFiles, Screen } from '../app';
import { Bot, botName } from '../api';
import type { Session } from '../session';

/** The present screen that a place opens until this screen draws the place itself. */
export type PresentScreen = Extract<Screen, 'manager' | 'sourceupdates' | 'webauth' | 'settings' | 'files' | 'bot' | 'config' | 'addparts'>;

export interface Place {
  id: 'overview' | 'updates' | 'web' | 'modules' | 'files' | 'more';
  key: string;
  name: string;
  /** Why this bot can never have it, so that it is left out; null when it can. */
  never: (bot: Bot) => string | null;
  /** Why it cannot be opened now; null when it can. */
  closed: (bot: Bot, session: Session) => string | null;
  /** 'here' is drawn by this screen. */
  opens: 'here' | PresentScreen;
}

const no = () => null;

export const PLACES: Place[] = [
  { id: 'overview', key: '2', name: 'Overview', never: no, closed: no, opens: 'here' },
  {
    id: 'updates', key: '5', name: 'Updates', closed: no, opens: 'sourceupdates',
    never: (b) => (b.sourceType === 'docker-image' ? `${botName(b)} runs from a finished image, so it has no code to update from.` : null),
  },
  {
    id: 'web', key: '6', name: 'Web pages', opens: 'webauth',
    never: (b) => (b.publicUrl || b.webOpenUrl || b.hostPort ? null : `${botName(b)} has no web page here.`),
    closed: (b, session) => (session.webAuthBusy.has(b.id) ? `The web login change of ${botName(b)} is still running; waiting for the manager.` : b.publicUrl ? null : b.webOpenUrl ? `Its web page is ${b.webOpenUrl}. Nothing about it can be set here.`
      : `Its web page is on port ${b.hostPort} of this machine. Nothing about it can be set here.`),
  },
  {
    id: 'modules', key: '7', name: 'Modules', opens: 'settings',
    never: (b) => (b.botSettings ? null : `${botName(b)} takes no modules.`),
    closed: (b, session) => (b.status !== 'running' ? `The modules of ${botName(b)} can be seen only while it runs.`
      : b.activeOp || session.busy(b.id) ? `The manager works on ${botName(b)} now. Its modules can be seen after that.` : null),
  },
  {
    id: 'files', key: '8', name: 'Files', never: no, opens: 'files',
    closed: (b) => (canBrowseFiles(b) ? null : `${botName(b)} was never started, so it has no files yet.`),
  },
  { id: 'more', key: '9', name: 'More', never: no, closed: no, opens: 'bot' },
];
