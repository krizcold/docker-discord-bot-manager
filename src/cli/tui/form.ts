import { Body, box, help, question } from './boxes';
import { ButtonItem, TextRow, wrapText } from './controls';
import { Ui } from './ui';

export interface FormOptions {
  title: string;
  text?: string;
  /** The rows that the fields need. */
  h: number;
  /** What saving does, such as "The bot is offline while it restarts." */
  effect?: string | TextRow;
  /** Whether anything differs from when the form opened, a text that is typed and not added yet included. */
  changed: boolean;
  /** Why it cannot be saved now, as a sentence. */
  blocked?: string;
  /** The word on the button that saves. */
  save?: string;
  onSave: () => void;
  /** Offers "Keep for later". */
  onKeep?: () => void;
  /** Further buttons, before Cancel. */
  more?: ButtonItem[];
  help: { title: string; text: string };
  /** Closes the form without saving. */
  onClose: () => void;
}

const FORM_COLUMNS = 76;
const LEAVE_COLUMNS = 60;
/** From this height on the window has room for an empty row between the fields and the sentences under them. */
const ROOMY_ROWS = 30;

/**
 * Opens a form over the screen: `body` draws its fields, and one with an `autofocus` of 2 has the focus first. Forms that
 * can follow each other need different names. What the caller draws over the form comes after it.
 */
export function form(ui: Ui, name: string, o: FormOptions, body: Body): void {
  const w = Math.min(FORM_COLUMNS, ui.columns - 2);
  const effect = typeof o.effect === 'string' ? { text: o.effect } : o.effect;
  const rowsOf = ({ text, style }: TextRow): TextRow[] => wrapText(text, w - 4).map((row) => ({ text: row, style }));
  // Without a reason its row stays empty, so the box does not move when the first letter is typed.
  const under = [...(effect ? rowsOf(effect) : []), ...rowsOf({ text: o.blocked ?? '', style: 'warn' })];
  const gap = ui.rows < ROOMY_ROWS ? 0 : ui.canvas.gap;
  for (const { key, label } of o.more ?? []) if (key?.length === 1) ui.problem(`the button "${label}" of a form has a letter as its key`);

  box(ui, name, {
    title: o.title, text: o.text, w, h: o.h + gap + under.length,
    buttons: [
      { id: 'form save', label: o.save ?? 'Save', key: 'f5', main: true, disabled: o.blocked, onPress: o.onSave },
      ...(o.onKeep ? [{ id: 'form keep', label: 'Keep for later', key: 'f6', disabled: o.blocked, onPress: o.onKeep }] : []),
      ...(o.more ?? []),
      { id: 'form cancel', label: 'Cancel', key: 'esc', safe: true, onPress: () => { if (o.changed) m.over = 'leave'; else o.onClose(); } },
      { id: 'form help', label: 'Help', key: 'f1', onPress: () => { m.over = 'help'; } },
    ],
  }, (x, y, inner) => {
    body(x, y, inner, o.h);
    under.forEach((row, i) => ui.canvas.text(x, y + o.h + gap + i, row.text, row.style, inner));
  });
  ui.answer((k) => {
    if (k !== 'enter') return false;
    ui.move(1);
    return true;
  });

  const m = ui.memory('what stands over the form', { over: '' as '' | 'leave' | 'help', frame: 0 });
  if (ui.frame - m.frame > 1) m.over = '';
  m.frame = ui.frame;
  const back = () => { m.over = ''; };
  if (m.over === 'help') help(ui, `help of ${name}`, { ...o.help, onClose: back });
  if (m.over === 'leave') {
    question(ui, `leave ${name}`, {
      title: 'Leave without saving?', text: 'If you leave, what you typed is lost.', yes: 'Leave', no: 'Keep editing', w: LEAVE_COLUMNS,
      onYes: () => { back(); o.onClose(); }, onNo: back,
    });
  }
}
