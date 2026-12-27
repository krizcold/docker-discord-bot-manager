import { textCells } from './canvas';
import { keyLabel, Ui } from './ui';

export interface CheckOptions {
  checked: boolean;
  onChange: (checked: boolean) => void;
  key?: string;
  /** Let Enter flip it too; else Enter is left to the screen or the box. */
  enter?: boolean;
  autofocus?: number;
}

/** Draws a check box of one row, in at most `room` cells, and returns the cells it took. */
export function check(ui: Ui, id: string, x: number, y: number, label: string, o: CheckOptions, room = ui.columns - x): number {
  const text = `[${o.checked ? 'x' : ' '}] ${label}${o.key ? ` (${keyLabel(o.key)})` : ''}`;
  const wanted = textCells(text) + 2;
  const w = Math.min(wanted, room);
  if (w < wanted) ui.problem(`the check box "${label}" does not fit its place`);
  const flip = () => o.onChange(!o.checked);
  const on = ui.control(id, {
    x, y, w, h: 1, onClick: flip, autofocus: o.autofocus,
    onKey: (k) => {
      if (k !== ' ' && !(k === 'enter' && o.enter)) return false;
      flip();
      return true;
    },
  });
  if (o.key) ui.key(o.key, flip);
  ui.canvas.text(x, y, (on ? '> ' : '  ') + text, on ? 'focus' : 'text', w);
  return w;
}
