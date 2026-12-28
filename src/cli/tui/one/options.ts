import { Client } from '../../client';
import { readTerminalOptions, saveTerminalOptions, TerminalOptions } from '../api';
import { box } from '../boxes';
import { wrapText } from '../controls';
import { choice } from '../fields';
import { Ui } from '../ui';

const LIMIT_MS = 5_000;
const BOX_COLUMNS = 76;
const LABEL_COLUMNS = 26;
const HINT_ROWS = 2;

interface Words {
  label: string;
  /** What each value is called, and what it does. */
  values: Record<string, [label: string, hint: string] | undefined>;
}

/** An option or a value that has no words here is shown by its name. */
const WORDS: Record<string, Words | undefined> = {
  colours: { label: 'Colours', values: {
    on: ['on', 'Colours mark what is chosen, what is well and what is wrong.'],
    off: ['off', 'Only bold and reversed text. Use it when colours are hard to read.'],
  } },
  borders: { label: 'Borders', values: {
    lines: ['drawn lines', 'Boxes have real lines. If you see odd characters, change this.'],
    ascii: ['plain characters', 'Boxes are drawn with + - and |. This works in every window.'],
  } },
  spacing: { label: 'Spacing', values: {
    roomy: ['roomy', 'Empty lines between the parts of a screen.'],
    compact: ['compact', 'No empty lines, so more fits in a small window.'],
  } },
  pasting: { label: 'Pasting in a field', values: {
    mouse: ['the mouse stays on', 'To paste, hold Shift and right-click.'],
    pause: ['the mouse pauses', 'To paste, right-click. Clicks work again when you leave the field with Tab.'],
  } },
  newScreen: { label: 'From the next start', values: {
    off: ['the present screen', 'The program opens on the present screen the next time it starts.'],
    on: ['the new screen', 'The program opens on this screen the next time it starts.'],
  } },
};

const idOf = (name: string) => `option ${name}`;

/** The options of the program: what the manager keeps of them, and the box that changes them. */
export class Options {
  open = false;
  private table: TerminalOptions['options'] = [];
  private values: Record<string, string> = {};
  /** What the manager last said that it keeps. */
  private kept: Record<string, string> = {};
  private reading = false;
  private failedOnce = false;
  private saves = Promise.resolve();
  private waiting = 0;

  /** `apply` puts the values into use; `say` shows a line; both draw. */
  constructor(private readonly client: Client, private readonly apply: (values: Record<string, string>) => void, private readonly say: (text: string) => void) {}

  /** Reads the options unless they were read before. */
  async load(): Promise<void> {
    if (this.reading || this.table.length) return;
    this.reading = true;
    const r = await readTerminalOptions(this.client, LIMIT_MS);
    this.reading = false;
    if (r.ok === true) {
      this.table = r.value.options;
      this.values = { ...r.value.values };
      this.kept = { ...r.value.values };
      if (r.value.problems.length) this.say(r.value.problems[0]);
    } else if (!this.failedOnce) {
      this.failedOnce = true;
      this.say('The manager did not give the options, so each has its default.');
    }
    this.apply(this.values);
  }

  toggle(): void {
    this.open = !this.open;
    if (this.open) void this.load();
  }

  draw(ui: Ui): void {
    const buttons = [{ label: 'Close', key: 'esc', onPress: () => { this.open = false; } }];
    if (!this.table.length) {
      const text = this.reading ? 'Reading the options.' : 'The manager did not give the options, so each has its default and none can be changed now. Close this and open it again to try again.';
      return box(ui, 'options', { title: 'Options', w: BOX_COLUMNS, text, buttons });
    }
    box(ui, 'options', { title: 'Options', w: BOX_COLUMNS, h: this.table.length + 1 + HINT_ROWS, buttons }, (x, y, w) => {
      this.table.forEach(({ name, values }, i) => choice(ui, idOf(name), x, y + i, w, {
        label: WORDS[name]?.label ?? name, labelWidth: LABEL_COLUMNS, value: this.values[name],
        values: values.map((value) => ({ value, label: WORDS[name]?.values[value]?.[0] ?? value })),
        onChange: (value) => this.change(name, value),
      }));
      const chosen = this.table.find(({ name }) => idOf(name) === ui.focused);
      const hint = chosen ? WORDS[chosen.name]?.values[this.values[chosen.name]]?.[1] ?? '' : 'Click a line to change it, or go to it with Tab and press Enter.';
      wrapText(hint, w).slice(0, HINT_ROWS).forEach((row, i) => ui.canvas.text(x, y + this.table.length + 1 + i, row, 'muted', w));
    });
  }

  private change(name: string, value: string): void {
    this.values = { ...this.values, [name]: value };
    this.apply(this.values);
    this.waiting++;
    // One after the other, so that the manager keeps the last of two quick changes.
    this.saves = this.saves.then(() => this.save(name, value));
  }

  private async save(name: string, value: string): Promise<void> {
    const r = await saveTerminalOptions(this.client, { [name]: value }, LIMIT_MS);
    this.waiting--;
    if (r.ok === true) this.kept = { ...r.value };
    if (r.ok === null) this.say('The manager did not answer. Can\'t confirm that this was saved.');
    if (r.ok === false) {
      this.say(r.text);
      // A later change of the same option that still waits is sent all the same and stands.
      if (this.values[name] === value) this.values = { ...this.values, [name]: this.kept[name] };
    }
    if (!this.waiting) this.apply(this.values);
  }
}
