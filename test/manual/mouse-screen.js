// Shows the clicks and wheel steps that the compiled mouse reader takes out of a real terminal's input.
// Its first argument is the path of the compiled reader; Ink and React are taken from the packages beside it.
// In the manager's container, from a terminal:
//   docker cp test/manual/mouse-screen.js <container>:/tmp/mouse-screen.js
//   docker exec -it <container> node /tmp/mouse-screen.js /app/dist/cli/tui/mouse.js
// With the path of the compiled frame writer as the second argument the screen is drawn through it. It then fills the
// window, numbers its rows, shows a line that changes every second and follows a resize:
//   docker exec -it <container> node /tmp/mouse-screen.js /app/dist/cli/tui/mouse.js /app/dist/cli/tui/writer.js
// In a checkout, after npm run build:
//   node test/manual/mouse-screen.js dist/cli/tui/mouse.js
//   node test/manual/mouse-screen.js dist/cli/tui/mouse.js dist/cli/tui/writer.js
// Q or Ctrl+C leaves.
'use strict';

const path = require('path');
const { createRequire } = require('module');
const { pathToFileURL } = require('url');

const ENTER = '\x1b[?1049h\x1b[2J\x1b[H';
const LEAVE = '\x1b[?25h\x1b[?1049l';
const TITLE = 'Mouse check. This title is row 1. Q or Ctrl+C leaves.';
const ROWS = ['First row', 'Second row', 'Third row'];
const SEEN = 5;

async function main() {
  if (!process.argv[2]) throw new Error('Give the path of the compiled reader, such as /app/dist/cli/tui/mouse.js.');
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('This needs a terminal. With docker exec, add -it.');
  const readerPath = path.resolve(process.argv[2]);
  const load = createRequire(readerPath);
  const { MouseReader } = load(readerPath);
  const { FrameWriter } = process.argv[3] ? load(path.resolve(process.argv[3])) : {};
  const { createElement: h, useEffect, useState } = load('react');
  const { render, Box, Text, useInput } = await import(pathToFileURL(load.resolve('ink')).href);

  const reader = new MouseReader(process.stdin, (codes) => process.stdout.write(codes));
  let writer;
  let app;
  const leave = () => app.unmount();

  function useSeen() {
    const [seen, setSeen] = useState([]);
    useInput((text, key) => {
      if (text === 'q' || text === 'Q' || (key.ctrl && text === 'c')) leave();
    });
    useEffect(() => {
      const add = (report) => setSeen((before) => [...before, report].slice(-SEEN));
      reader.on('mouse', add);
      return () => reader.off('mouse', add);
    }, []);
    return {
      head: seen.length ? 'The last presses and wheel steps, the newest at the end:' : 'No press and no wheel step yet.',
      lines: seen.map((r) => `  ${r.action}  row ${r.row}  column ${r.column}`),
    };
  }

  function Screen() {
    const { head, lines } = useSeen();
    return h(Box, { flexDirection: 'column' },
      h(Text, { bold: true }, TITLE),
      ...ROWS.map((name, i) => h(Text, { key: name }, `${name}, row ${i + 2} of the terminal`)),
      h(Text, null, ' '),
      h(Text, null, head),
      ...lines.map((line, i) => h(Text, { key: `seen${i}` }, line)));
  }

  function WholeWindow() {
    const { head, lines } = useSeen();
    const [seconds, setSeconds] = useState(0);
    const [size, setSize] = useState({ columns: writer.columns, rows: writer.rows });
    useEffect(() => {
      const timer = setInterval(() => setSeconds((n) => n + 1), 1000);
      const resized = () => setSize({ columns: writer.columns, rows: writer.rows });
      writer.on('resize', resized);
      return () => {
        clearInterval(timer);
        writer.off('resize', resized);
      };
    }, []);
    const top = [
      TITLE,
      ...ROWS.map((name, i) => `${name}, row ${i + 2} of the terminal`),
      `This row alone changes every second: ${seconds}`,
      `The window has ${size.columns} columns and ${size.rows} rows`,
      head,
      ...Array.from({ length: SEEN }, (_, i) => lines[i] ?? ' '),
    ];
    const all = Array.from({ length: size.rows }, (_, i) => top[i] ?? (i === size.rows - 1 ? `Last row, row ${i + 1}` : `Row ${i + 1}`));
    return h(Box, { flexDirection: 'column' },
      ...all.map((line, i) => h(Text, { key: i, bold: i === 0, wrap: 'truncate' }, line)));
  }

  process.stdout.write(ENTER);
  try {
    if (FrameWriter) writer = new FrameWriter(process.stdout);
    const drawn = writer ? { stdout: writer, debug: true } : {};
    app = render(h(writer ? WholeWindow : Screen), { stdin: reader, exitOnCtrlC: false, patchConsole: false, ...drawn });
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, leave);
    reader.setMouse(true);
    await app.waitUntilExit();
  } finally {
    writer?.end();
    await reader.settled();
    process.stdout.write(LEAVE);
    process.stdin.pause();
  }
}

main().catch((err) => {
  console.error(`[Error] ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
