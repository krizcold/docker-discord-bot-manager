import { Body, box, freshId, help, question } from './boxes';
import { ButtonItem, buttonRows, scrollText, TextRow, wrapText } from './controls';
import { Ui } from './ui';

export interface FormOptions {
  title: string;
  text?: string;
  /** The rows that the fields need. */
  h: number;
  /**
   * Shows a part of the fields where the window has no room for all of them; else every form has to fit. The form is as high as the window whatever
   * it holds, so that no button moves when an answer brings more fields.
   */
  scrolls?: boolean;
  /** What saving does, such as "The bot is offline while it restarts." */
  effect?: string | TextRow;
  /** Other texts that `effect` can get by an answer. It has the rows of the longest one from the start and scrolls in them when it is longer, so that no button moves then. */
  effectRoom?: string[];
  /** Whether anything differs from when the form opened, a text that is typed and not added yet included. */
  changed: boolean;
  /** Why it cannot be saved now, as a sentence. */
  blocked?: string;
  /** The word on the button that saves. */
  save?: string;
  /** The other words that this button can get by an answer, as `roomFor` of a button. */
  saveRoom?: string[];
  onSave: () => void;
  /** Offers "Keep for later". */
  onKeep?: () => void;
  /** Further buttons, before Cancel. */
  more?: ButtonItem[];
  /** The rows that the buttons have at least, where more of them can come by an answer. */
  leastButtonRows?: number;
  help: { title: string; text: string };
  /** What is asked before a changed form closes, where that is not that all is lost. */
  leave?: { title: string; text: string };
  /** Closes the form without saving. */
  onClose: () => void;
}

const FORM_COLUMNS = 76;
/** The columns that a form takes, its borders included. */
export const formColumns = (ui: Ui) => Math.min(FORM_COLUMNS, ui.columns - 2);
const LEAVE_COLUMNS = 60;
/** From this height on the window has room for an empty row between the fields and the sentences under them. */
const ROOMY_ROWS = 30;
/** The least rows of fields that scroll: one with its name and its line, between the two counts. */
const LEAST_ROWS = 5;
/** The least rows in which a text scrolls. */
const LEAST_EFFECT_ROWS = 3;

/**
 * Opens a form over the screen: `body` draws its fields, and one with an `autofocus` of 2 has the focus first. Forms that
 * can follow each other need different names. What the caller draws over the form comes after it.
 */
export function form(ui: Ui, name: string, o: FormOptions, body: Body): void {
  const w = formColumns(ui);
  const effect = typeof o.effect === 'string' ? { text: o.effect } : o.effect;
  const rowsOf = ({ text, style }: TextRow): TextRow[] => wrapText(text, w - 4).map((row) => ({ text: row, style }));
  // Without a reason its row stays empty, so the box does not move when the first letter is typed.
  const reason = rowsOf({ text: o.blocked ?? '', style: 'warn' });
  const said = effect ? rowsOf(effect) : [];
  const gap = ui.rows < ROOMY_ROWS ? 0 : ui.canvas.gap;
  for (const { key, label } of o.more ?? []) if (key?.length === 1) ui.problem(`the button "${label}" of a form has a letter as its key`);

  const items: ButtonItem[] = [
    { id: 'form save', label: o.save ?? 'Save', key: 'f5', main: true, roomFor: o.saveRoom, disabled: o.blocked, onPress: o.onSave },
    ...(o.onKeep ? [{ id: 'form keep', label: 'Keep for later', key: 'f6', disabled: o.blocked, onPress: o.onKeep }] : []),
    ...(o.more ?? []),
    { id: 'form cancel', label: 'Cancel', key: 'esc', safe: true, onPress: () => { if (o.changed) m.over = 'leave'; else o.onClose(); } },
    { id: 'form help', label: 'Help', key: 'f1', onPress: () => { m.over = 'help'; } },
  ];
  // The borders and the row over the buttons take three.
  const free = ui.rows - 3 - Math.max(o.leastButtonRows ?? 0, buttonRows(items, w - 4)) - (o.text ? wrapText(o.text, w - 4).length : 0) - gap - reason.length;
  const held = o.effectRoom && Math.max(LEAST_EFFECT_ROWS, ...o.effectRoom.map((text) => rowsOf({ text }).length));
  // Where the window has fewer rows free, the form fills it, and a longer answer takes its rows from the text at the top.
  const effectRows = held ? Math.min(held, Math.max(said.length, free - o.h)) : said.length;
  const h = o.scrolls ? Math.max(LEAST_ROWS, free - effectRows) : o.h;

  box(ui, name, { title: o.title, text: o.text, w, h: h + gap + effectRows + reason.length, buttons: items, leastButtonRows: o.leastButtonRows }, (x, y, inner) => {
    if (o.scrolls) ui.scroll('fields', x, y, inner, h, o.h, (at) => body(x, at, inner, o.h));
    else body(x, y, inner, o.h);
    const at = y + h + gap;
    if (said.length > effectRows) scrollText(ui, freshId(ui, 'effect', effect!.text), x, at, inner, effectRows, { lines: [effect!] });
    else said.forEach((row, i) => ui.canvas.text(x, at + i, row.text, row.style, inner));
    reason.forEach((row, i) => ui.canvas.text(x, at + effectRows + i, row.text, row.style, inner));
  });
  ui.answer((k) => {
    if (k !== 'enter') return false;
    ui.move(1);
    return true;
  });

  const m = ui.memory('what stands over the form', { over: '' as '' | 'leave' | 'help', frame: 0 });
  if (ui.frame - m.frame > 1) m.over = '';
  m.frame = ui.frame;
  // What would be lost can be saved while the question stands.
  if (m.over === 'leave' && !o.changed) m.over = '';
  const back = () => { m.over = ''; };
  if (m.over === 'help') help(ui, `help of ${name}`, { ...o.help, onClose: back });
  if (m.over === 'leave') {
    question(ui, `leave ${name}`, {
      title: o.leave?.title ?? 'Leave without saving?', text: o.leave?.text ?? 'If you leave, what you typed is lost.', yes: 'Leave', no: 'Keep editing', w: LEAVE_COLUMNS,
      onYes: () => { back(); o.onClose(); }, onNo: back,
    });
  }
}
