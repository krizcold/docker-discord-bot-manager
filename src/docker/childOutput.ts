import type { ChildProcess } from 'child_process';

const STDOUT_KEEP = 1_000_000;
const STDERR_HEAD = 8000;
const STDERR_TAIL = 4000;
/** A cut falls on a line break up to this far from it, else on a blank inside the line. */
const LINE_REACH = 2000;

interface Part { text: string; kept: number }

/** `head` up to a line break or a blank, so no password is cut in two: redactSecrets finds whole ones only. */
function firstPart(head: string): Part {
  const line = head.lastIndexOf('\n');
  if (line >= head.length - LINE_REACH) return { text: head.slice(0, line), kept: line };
  let blank = head.length - 1;
  while (blank >= 0 && !/\s/.test(head[blank])) blank--;
  return blank < 0 ? { text: '', kept: 0 } : { text: `${head.slice(0, blank)}${head[blank] === '\n' ? '' : '...'}`, kept: blank };
}

/** `tail` from after a line break or a blank; the dots keep the rest of a cut line from reading as a line of its own. */
function lastPart(tail: string): Part {
  const line = tail.indexOf('\n');
  const cut = line >= 0 && line < LINE_REACH ? line : tail.search(/\s/);
  if (cut < 0) return { text: '', kept: 0 };
  return { text: `${tail[cut] === '\n' ? '' : '...'}${tail.slice(cut + 1)}`, kept: tail.length - cut - 1 };
}

/**
 * What a child prints, collected while it runs. Of stdout, the chunk that reaches 1,000,000 characters is the last one
 * kept. Of stderr, up to 12,000 characters are kept whole; of more, the first 8000 and the last 4000, each cut at a
 * line break or a blank, with a line between them that says how many characters are left out.
 */
export function keepOutput(child: ChildProcess): { stdout: string; stderr: string } {
  let head = '';
  let tail = '';
  let size = 0;
  const out = {
    stdout: '',
    get stderr(): string {
      if (size <= STDERR_HEAD + STDERR_TAIL) return head + tail;
      const first = firstPart(head);
      const last = lastPart(tail);
      // Worded as a NOTICE: the readers that look for the reason of a failure pass over those lines.
      const cut = `NOTICE: the manager left out ${size - first.kept - last.kept} characters of this output here`;
      return [first.text, cut, last.text].filter(Boolean).join('\n');
    },
  };
  child.stdout?.on('data', d => { if (out.stdout.length < STDOUT_KEEP) out.stdout += d; });
  child.stderr?.on('data', d => {
    const text = String(d);
    size += text.length;
    const room = STDERR_HEAD - head.length;
    head += text.slice(0, room);
    tail = (tail + text.slice(room)).slice(-STDERR_TAIL);
  });
  return out;
}
