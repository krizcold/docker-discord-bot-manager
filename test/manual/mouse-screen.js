// Shows the clicks and wheel steps that the compiled mouse reader takes out of a real terminal's input.
// Its first argument is the path of the compiled reader; Ink and React are taken from the packages beside it.
// In the manager's container, from a terminal:
//   docker cp test/manual/mouse-screen.js <container>:/tmp/mouse-screen.js
//   docker exec -it <container> node /tmp/mouse-screen.js /app/dist/cli/tui/mouse.js
// In a checkout, after npm run build: node test/manual/mouse-screen.js dist/cli/tui/mouse.js
// Q or Ctrl+C leaves.
'use strict';

const path = require('path');
const { createRequire } = require('module');
const { pathToFileURL } = require('url');

const ENTER = '\x1b[?1049h\x1b[2J\x1b[H';
const LEAVE = '\x1b[?25h\x1b[?1049l';
const ROWS = ['First row', 'Second row', 'Third row'];

async function main() {
  if (!process.argv[2]) throw new Error('Give the path of the compiled reader, such as /app/dist/cli/tui/mouse.js.');
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('This needs a terminal. With docker exec, add -it.');
  const readerPath = path.resolve(process.argv[2]);
  const load = createRequire(readerPath);
  const { MouseReader } = load(readerPath);
  const { createElement: h, useEffect, useState } = load('react');
  const { render, Box, Text, useInput } = await import(pathToFileURL(load.resolve('ink')).href);

  const reader = new MouseReader(process.stdin, (codes) => process.stdout.write(codes));
  let app;
  const leave = () => app.unmount();

  function Screen() {
    const [seen, setSeen] = useState([]);
    useInput((text, key) => {
      if (text === 'q' || text === 'Q' || (key.ctrl && text === 'c')) leave();
    });
    useEffect(() => {
      const add = (report) => setSeen((before) => [...before, report].slice(-5));
      reader.on('mouse', add);
      return () => reader.off('mouse', add);
    }, []);
    return h(Box, { flexDirection: 'column' },
      h(Text, { bold: true }, 'Mouse check. This title is row 1. Q or Ctrl+C leaves.'),
      ...ROWS.map((name, i) => h(Text, { key: name }, `${name}, row ${i + 2} of the terminal`)),
      h(Text, null, ' '),
      h(Text, null, seen.length ? 'The last presses and wheel steps, the newest at the end:' : 'No press and no wheel step yet.'),
      ...seen.map((r, i) => h(Text, { key: `seen${i}` }, `  ${r.action}  row ${r.row}  column ${r.column}`)));
  }

  process.stdout.write(ENTER);
  try {
    app = render(h(Screen), { stdin: reader, exitOnCtrlC: false, patchConsole: false });
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, leave);
    reader.setMouse(true);
    await app.waitUntilExit();
  } finally {
    await reader.settled();
    process.stdout.write(LEAVE);
    process.stdin.pause();
  }
}

main().catch((err) => {
  console.error(`[Error] ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
