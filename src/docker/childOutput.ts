import type { ChildProcess } from 'child_process';

const STDOUT_KEEP = 1_000_000;
const STDERR_HEAD = 8000;
const STDERR_TAIL = 4000;
const ERROR_KEEP = 2000;
/** A cut falls on a line break up to this far from it, else on a blank inside the line. */
const LINE_REACH = 2000;

interface Part { text: string; kept: number }

/** `head` up to a line break or a blank, so no password is cut in two: redactSecrets finds whole ones only. */
function firstPart(head: string, reach = LINE_REACH): Part {
  const line = head.lastIndexOf('\n');
  if (line >= head.length - reach) return { text: head.slice(0, line), kept: line };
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

/** pg_dump and pg_restore print the statement that failed after their error; its lines are the operator's own SQL. */
export const opensStatement = (line: string): boolean => /^(\S+: )*(Command|Query) was: /.test(line.trim());

/**
 * A line that names an error of psql, pg_dump, pg_restore or the server, with or without the program's name before it.
 * After a line that opensStatement (`inStatement`) only one with the program's name counts.
 */
export function isErrorLine(line: string, inStatement = false): boolean {
  const text = line.trim();
  return (inStatement ? /^\S+: (error|fatal|panic):/i : /^(\S+: )?(error|fatal|panic):/i).test(text) && !/(^|: )(WARNING|NOTICE): /.test(text);
}

// Worded as a NOTICE: the readers that look for the reason of a failure pass over those lines.
const leftOut = (n: number) => `NOTICE: the manager left out ${n} characters of this output here`;

/**
 * What a child prints to stderr, collected while it runs; its stdout is not read. Up to 12,000 characters are kept
 * whole. Of more, the first 8000 and the last 4000 are kept, and the 2000 from the start of the last error line on when
 * those two do not hold them. Each part is cut at a line break or a blank, and a line between two parts says how many
 * characters are left out.
 */
export function keepStderr(child: ChildProcess): { readonly stderr: string } {
  let head = '';
  let tail = '';
  let size = 0;
  let line = { at: 0, text: '' };
  let error: { at: number; text: string } | null = null;
  let inStatement = false;
  child.stderr?.on('data', d => {
    const text = String(d);
    const room = STDERR_HEAD - head.length;
    head += text.slice(0, room);
    tail = (tail + text.slice(room)).slice(-STDERR_TAIL);
    for (let from = 0; from < text.length;) {
      const end = text.indexOf('\n', from) + 1 || text.length;
      const piece = text.slice(from, end);
      // The blanks before a line are no part of it, however many there are.
      const blanks = line.text ? 0 : piece.length - piece.trimStart().length;
      if (!line.text) line.at = size + from + blanks;
      line.text = (line.text + piece.slice(blanks, blanks + ERROR_KEEP)).slice(0, ERROR_KEEP);
      if (error) error.text = (error.text + piece.slice(0, ERROR_KEEP)).slice(0, ERROR_KEEP);
      if (text[end - 1] === '\n') {
        if (isErrorLine(line.text, inStatement)) {
          error = line;
          inStatement = false;
        } else if (opensStatement(line.text)) inStatement = true;
        line = { at: size + end, text: '' };
      }
      from = end;
    }
    size += text.length;
  });
  return {
    get stderr(): string {
      if (size <= STDERR_HEAD + STDERR_TAIL) return head + tail;
      let first = firstPart(head);
      let last = lastPart(tail);
      const found = isErrorLine(line.text, inStatement) ? line : error;
      if (found && found.at < size - last.kept) {
        const beyond = found.at + found.text.length - (size - tail.length);
        const joinsHead = found.at <= first.kept + 1;
        if (beyond >= 0) {
          last = { text: found.text + tail.slice(beyond), kept: size - found.at };
          if (joinsHead) return head.slice(0, found.at) + last.text;
        } else {
          const part = firstPart(found.text, 0);
          if (!joinsHead && part.kept > 0) {
            const after = size - last.kept - found.at - part.kept;
            return [first.text, leftOut(found.at - first.kept), part.text, leftOut(after), last.text].filter(Boolean).join('\n');
          }
          if (joinsHead && part.kept > 0 && found.at + part.kept > first.kept) first = { text: head.slice(0, found.at) + part.text, kept: found.at + part.kept };
        }
      }
      return [first.text, leftOut(size - first.kept - last.kept), last.text].filter(Boolean).join('\n');
    },
  };
}

/** keepStderr with the child's stdout as text: the chunk that reaches 1,000,000 characters is the last one kept. */
export function keepOutput(child: ChildProcess): { stdout: string; readonly stderr: string } {
  const err = keepStderr(child);
  const out = { stdout: '', get stderr(): string { return err.stderr; } };
  child.stdout?.on('data', d => { if (out.stdout.length < STDOUT_KEEP) out.stdout += d; });
  return out;
}
