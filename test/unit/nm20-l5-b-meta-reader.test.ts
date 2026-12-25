import { describe, expect, it, vi } from 'vitest';

// NM20 L5 writer b: MetaRowsReader's line handling, its caps and its exact refusal texts.
vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm20-l5-b-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import { entryHeader, MetaRowsReader, metaRowsSql, parseMetaRows } from '../../src/instance/switchSql';
import { parseAddressRows } from '../../src/instance/fleetJoin';
import { FIXTURE_PEM } from './join-fake';

const check = (row: unknown) => parseAddressRows(JSON.stringify([row]))[0] ?? null;
const parse = (text: string | Uint8Array) => parseMetaRows(text, check);
const problemOf = (text: string) => {
  const r = parse(text);
  expect(r.ok, 'the parse did not refuse').toBe(false);
  return (r as { ok: false; problem: string }).problem;
};
const CAP = 16 * 1024 * 1024;
const PEM = FIXTURE_PEM.trim();
const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\n/g, '\\n').replace(/\r/g, '\\r');
const head = (name: string, type = 'TABLE DATA', schema = 'smdb_manager') => `-- Data for Name: ${name}; Type: ${type}; Schema: ${schema}; Owner: dbm_meta`;
const COPY: Record<string, string> = {
  generation: 'COPY smdb_manager.generation (one_row, machine, generation, since) FROM stdin;',
  handover: 'COPY smdb_manager.handover (one_row, slot, machine, generation, at) FROM stdin;',
  copies: 'COPY smdb_manager.copies (slot, machine, client, seen_at) FROM stdin;',
  addresses: 'COPY smdb_manager.addresses (host, port, slot, cert, machine, updated_at) FROM stdin;',
};
const T = '2026-11-13 10:20:30+00';
const GEN_ROW = `t\tm\t3\t${T}`;
const lines = (...l: string[]) => l.map(x => `${x}\n`).join('');
const addr = (i: number, pad = 0) => `h${i}.example\t${5000 + i}\t\\N\t${esc(pad ? `${PEM}\n${'A'.repeat(pad)}\n${PEM}` : PEM)}\tm${i}\t${T}`;
// An address row of exactly `size` bytes, its certificate padded after its END line.
const addrOf = (i: number, size: number) => {
  const base = Buffer.byteLength(addr(i, 1)) - 1;
  const row = addr(i, size - base);
  expect(Buffer.byteLength(row)).toBe(size);
  return row;
};

describe('an entry header not followed by its COPY line', () => {
  it('at the end of the text refuses with the line and the entry', () => {
    expect(problemOf(lines('--', head('generation'), '--', ''))).toBe('line 4: the table data entry generation in smdb_manager is not followed by its COPY line');
  });

  it('a long entry name is cut to 64 characters', () => {
    expect(problemOf(lines(head('n'.repeat(100)), '--'))).toBe(`line 2: the table data entry ${'n'.repeat(64)} in smdb_manager is not followed by its COPY line`);
  });

  it('a second header right after the first refuses at the second', () => {
    expect(problemOf(lines(head('generation'), head('handover'), COPY.handover, '\\.'))).toBe('line 2: the table data entry generation in smdb_manager is not followed by its COPY line');
  });

  it('a statement line between the header and its COPY line refuses', () => {
    expect(problemOf(lines(head('generation'), 'SET x = 1;', COPY.generation, GEN_ROW, '\\.'))).toBe('line 2: the table data entry generation in smdb_manager is not followed by its COPY line');
  });

  it('a comment line between the header and its COPY line is ignored', () => {
    expect(parse(lines(head('generation'), '-- a comment', COPY.generation, GEN_ROW, '\\.'))).toMatchObject({ ok: true, counts: { generation: 1 } });
  });

  it('a header of another schema is ignored', () => {
    expect(parse(lines(head('t', 'TABLE DATA', 'public'), COPY.generation, GEN_ROW, '\\.'))).toMatchObject({ ok: true, counts: { generation: 1 } });
  });

  it('an entry that is not table data names its entry and type, cut to 64 and 32', () => {
    expect(problemOf(lines(head('n'.repeat(100), 'T'.repeat(50))))).toBe(`line 1: the entry ${'n'.repeat(64)} in smdb_manager is ${'T'.repeat(32)}, not table data`);
  });
});

describe('NM97 an entry header is read in one pass', () => {
  // The pattern the manager read these lines with before: entryHeader gives its answer for every line.
  const ENTRY_RE = /^-- (?:Data for )?Name: (.+?); Type: (.+?); Schema: ([^;]+)(?:;|$)/;
  const byPattern = (line: string) => {
    const m = ENTRY_RE.exec(line);
    return m && { name: m[1], type: m[2], schema: m[3] };
  };

  it.each([
    ['-- Name: smdb_manager; Type: SCHEMA; Schema: -; Owner: dbm_meta', { name: 'smdb_manager', type: 'SCHEMA', schema: '-' }],
    ['-- Name: SCHEMA smdb_data; Type: ACL; Schema: -; Owner: -', { name: 'SCHEMA smdb_data', type: 'ACL', schema: '-' }],
    ['-- Name: note_list_read(text, text); Type: FUNCTION; Schema: smdb_manager; Owner: dbm_meta', { name: 'note_list_read(text, text)', type: 'FUNCTION', schema: 'smdb_manager' }],
    ['-- Name: guild_ownership; Type: TABLE; Schema: smdb_data; Owner: app; Tablespace: fast', { name: 'guild_ownership', type: 'TABLE', schema: 'smdb_data' }],
    ['-- Name: meta id; Type: DEFAULT; Schema: smdb_data; Owner: app', { name: 'meta id', type: 'DEFAULT', schema: 'smdb_data' }],
    ['-- Data for Name: generation; Type: TABLE DATA; Schema: smdb_manager; Owner: dbm_meta', { name: 'generation', type: 'TABLE DATA', schema: 'smdb_manager' }],
    ['-- Data for Name: BLOBS; Type: BLOBS; Schema: -; Owner: -', { name: 'BLOBS', type: 'BLOBS', schema: '-' }],
    ['-- Name: claim_seq; Type: SEQUENCE SET; Schema: smdb_data; Owner: app', { name: 'claim_seq', type: 'SEQUENCE SET', schema: 'smdb_data' }],
    ['-- Name: a; Type: b; Type: TABLE; Schema: public; Owner: app', { name: 'a', type: 'b; Type: TABLE', schema: 'public' }],
    ['-- Dumped from database version 16.11', null],
    ['-- PostgreSQL database dump', null],
    ['--', null],
  ])('%s', (line, want) => {
    expect(entryHeader(line)).toEqual(want);
    expect(byPattern(line)).toEqual(want);
  });

  it('gives the pattern\'s answer for every line made of up to five of these pieces', () => {
    const pieces = ['; Type: ', '; Schema: ', ';', 'a', ' ', '\r', '\u2028', '\u2029'];
    let tails = [''];
    let read = 0;
    const wrong: string[] = [];
    for (let n = 0; n <= 5; n++) {
      for (const tail of tails) {
        for (const lead of ['-- Name: ', '-- Data for Name: ', 'x -- Name: ']) {
          const got = entryHeader(lead + tail);
          if (got) read++;
          if (JSON.stringify(got) !== JSON.stringify(byPattern(lead + tail))) wrong.push(lead + tail);
        }
      }
      tails = tails.flatMap(t => pieces.map(p => t + p));
    }
    expect(wrong.slice(0, 5)).toEqual([]);
    expect(read).toBeGreaterThan(100);
  });

  it.each([
    ['; Type: ', null],
    ['; Type: a; Schema: ;', null],
  ])('a comment line of 16 MB of "%s" is read within a second', (piece, want) => {
    const line = `-- Name: a${piece.repeat(Math.floor((CAP - 20) / piece.length))}`;
    const at = performance.now();
    expect(entryHeader(line)).toBe(want);
    expect(performance.now() - at).toBeLessThan(1000);
    expect(parse(lines(line, head('generation'), COPY.generation, GEN_ROW, '\\.'))).toMatchObject({ ok: true, counts: { generation: 1 } });
  });
});

describe('the COPY line and the rows', () => {
  it('a column of another name refuses with both lists', () => {
    expect(problemOf(lines('COPY smdb_manager.generation (one_row, machine, generation, wrong) FROM stdin;', '\\.')))
      .toBe('line 1: the COPY line of smdb_manager.generation names the columns (one_row, machine, generation, wrong), not (one_row, machine, generation, since)');
  });

  it('generation 1 is kept, and a handover row of generation 0 is kept', () => {
    expect(parse(lines(COPY.generation, `t\tm\t1\t${T}`, '\\.', COPY.handover, `t\tslot_a\tm\t0\t${T}`, '\\.')))
      .toMatchObject({ ok: true, counts: { generation: 1, handover: 1 } });
  });

  it('a second handover row refuses as more than one row', () => {
    expect(problemOf(lines(COPY.handover, `t\tslot_a\tm\t2\t${T}`, `t\tslot_b\tm\t3\t${T}`, '\\.'))).toBe('line 3: smdb_manager.handover has more than one row');
  });

  it('a text whose last line has no newline still reads that line', () => {
    expect(parse(`${lines(COPY.copies, `s\t\\N\t\\N\t${T}`)}\\.`)).toMatchObject({ ok: true, counts: { copies: 1 } });
  });

  it('chunks pushed after a refusal are dropped, not kept', () => {
    const r = new MetaRowsReader(check);
    r.push(Buffer.from('COPY smdb_manager.bogus (a) FROM stdin;\n'));
    r.push(Buffer.alloc(1 << 20, 0x41));
    const fields = r as unknown as { pending: Uint8Array[]; pendingSize: number };
    expect(fields.pending).toHaveLength(0);
    expect(fields.pendingSize).toBe(0);
    expect(r.end()).toEqual({ ok: false, problem: "line 1: a COPY line that is not for one of the manager's five tables in smdb_manager" });
  });

  it('a line counted after a skipped address line keeps its number', () => {
    expect(problemOf(lines(COPY.addresses, 'x'.repeat(70000), '\\.', 'COPY smdb_manager.other (a) FROM stdin;')))
      .toBe("line 4: a COPY line that is not for one of the manager's five tables in smdb_manager");
  });
});

describe('NM161 a long row or COPY line is judged before it is decoded', () => {
  /** What the reader asks of the runtime while it reads: the calls, the bytes given to a decoder, and the trims. */
  function workOf(run: () => void) {
    const work = { buffers: 0, decodes: 0, decoded: 0, trims: 0 };
    const real = { from: Buffer.from, concat: Buffer.concat, decode: TextDecoder.prototype.decode, trim: String.prototype.trim };
    (Buffer as any).from = function (...a: any[]) { work.buffers++; return (real.from as any).apply(this, a); };
    (Buffer as any).concat = function (...a: any[]) { work.buffers++; return (real.concat as any).apply(this, a); };
    TextDecoder.prototype.decode = function (this: unknown, ...a: any[]) { work.decodes++; work.decoded += a[0].byteLength; return (real.decode as any).apply(this, a); };
    String.prototype.trim = function (this: string) { work.trims++; return real.trim.call(this); };
    try { run(); } finally {
      Buffer.from = real.from;
      Buffer.concat = real.concat;
      TextDecoder.prototype.decode = real.decode;
      String.prototype.trim = real.trim;
    }
    return work;
  }
  const workOfLine = (before: string[], line: string) => {
    const reader = new MetaRowsReader(check);
    reader.push(Buffer.from(lines(...before)));
    const bytes = Buffer.from(`${line}\n`);
    return { reader, work: workOf(() => reader.push(bytes)), size: bytes.length - 1 };
  };
  const N = 200_000;

  it('a row of 200,000 tabs is refused by its count with none of its values decoded, as a row that is read past', () => {
    const past = workOfLine(['COPY smdb_manager.save_order (a) FROM stdin;'], '\t'.repeat(N));
    for (const table of ['generation', 'copies']) {
      const { reader, work } = workOfLine([COPY[table]], '\t'.repeat(N));
      expect(reader.end()).toEqual({ ok: false, problem: `line 2: a row of smdb_manager.${table} has 200001 values for 4 columns` });
      expect(work).toEqual(past.work);
    }
    expect(past.work).toMatchObject({ decodes: 1, decoded: N });
  });

  it('an addresses row of 60,000 tabs is skipped with none of its values decoded', () => {
    const { reader, work } = workOfLine([COPY.addresses], '\t'.repeat(60_000));
    expect(work).toMatchObject({ decodes: 1, decoded: 60_000 });
    reader.push(Buffer.from('\\.\n'));
    expect(reader.end()).toMatchObject({ ok: true, counts: { addresses: 0 }, skipped: { check: 1, cap: 0 } });
  });

  it('a value of 200,000 escapes is decoded in one piece', () => {
    const { reader, work } = workOfLine([COPY.copies], `s\t${'\\n\\101\\x42'.repeat(N / 4)}\t\\N\t${T}`);
    expect(work.buffers).toBeLessThan(10);
    expect(work.decodes).toBeLessThan(10);
    reader.push(Buffer.from('\\.\n'));
    const r = reader.end() as { ok: true; script: string };
    expect(r.ok).toBe(true);
    expect(r.script).toBe(metaRowsSql({ generation: [], handover: [], received: [], addresses: [], copies: [{ slot: 's', machine: '\nAB'.repeat(N / 4), client: null, seen_at: T }] }));
  });

  it('the values after the first wrong one are not decoded', () => {
    const { reader, work, size } = workOfLine([COPY.generation], `x\t${'m'.repeat(N)}\t3\t${T}`);
    expect(reader.end()).toEqual({ ok: false, problem: 'line 2: column one_row of smdb_manager.generation is not t or f' });
    expect(work.decoded).toBe(size + 1);
  });

  it('a COPY line of 200,000 commas is refused with its first ten names and the count of the rest', () => {
    const { reader, work } = workOfLine([], `COPY smdb_manager.generation (${'c, '.repeat(N)}c) FROM stdin;`);
    expect(reader.end()).toEqual({ ok: false, problem: 'line 1: the COPY line of smdb_manager.generation names the columns (c, c, c, c, c, c, c, c, c, c and 199991 more), not (one_row, machine, generation, since)' });
    expect(work.trims).toBeLessThan(20);
  });

  it('ten columns are all named, and a long name is cut to 64 characters', () => {
    const named = (list: string) => problemOf(lines(`COPY smdb_manager.generation (${list}) FROM stdin;`));
    expect(named('a, b, c, d, e, f, g, h, i, j')).toBe('line 1: the COPY line of smdb_manager.generation names the columns (a, b, c, d, e, f, g, h, i, j), not (one_row, machine, generation, since)');
    expect(named('a, b, c, d, e, f, g, h, i, j, k')).toMatch(/names the columns \(a, b, c, d, e, f, g, h, i, j and 1 more\), not/);
    expect(named(`one_row, machine, generation, ${'s'.repeat(100_000)}`)).toBe(`line 1: the COPY line of smdb_manager.generation names the columns (one_row, machine, generation, ${'s'.repeat(64)}), not (one_row, machine, generation, since)`);
  });

  // The pattern COPY lines were read with before: the same lines are taken now.
  it('takes the COPY lines the pattern took, for every line made of up to four of these pieces', () => {
    const COPY_RE = /^COPY smdb_manager\.(generation|save_order) \(([a-z_, ]+)\) FROM stdin;$/;
    let tails = [''];
    let taken = 0;
    const wrong: string[] = [];
    for (let n = 0; n <= 4; n++) {
      for (const tail of tails) {
        const line = `COPY smdb_manager.save_order${tail}`;
        const r = parse(`${line}\n`) as { ok: false; problem: string };
        const took = r.problem === 'the dump ends inside the rows of smdb_manager.save_order';
        if (took) taken++;
        if (took !== COPY_RE.test(line)) wrong.push(line);
      }
      tails = tails.flatMap(t => [' (', 'a', ',', ' ', ')', 'A', '\r', '\u2028', ') FROM stdin;', ';'].map(p => t + p));
    }
    expect(wrong.slice(0, 5)).toEqual([]);
    expect(taken).toBeGreaterThan(10);
  });

  // The function the reader split and decoded a row with before: every value is read as it read it.
  type CopyField = { value: string | null } | { problem: string };
  const COPY_ESCAPES: Record<string, number> = { b: 8, f: 12, n: 10, r: 13, t: 9, v: 11 };
  function decodedField(bytes: Buffer): CopyField {
    if (bytes.includes(0)) return { problem: 'holds a NUL character' };
    try {
      return { value: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
    } catch {
      return { problem: 'is not valid UTF-8' };
    }
  }

  function copyFieldsBefore(line: string): CopyField[] {
    const out: CopyField[] = [];
    const special = /[\t\\\r]/g;
    let parts: Buffer[] = [];
    let problem: string | null = null;
    let start = 0;
    const close = (end: number) => {
      const isNull = end - start === 2 && line.startsWith('\\N', start);
      out.push(problem ? { problem } : isNull ? { value: null } : decodedField(Buffer.concat(parts)));
      parts = [];
      problem = null;
      start = end + 1;
    };
    let i = 0;
    for (;;) {
      special.lastIndex = i;
      const j = special.exec(line)?.index ?? line.length;
      if (j > i) parts.push(Buffer.from(line.slice(i, j), 'utf-8'));
      if (j === line.length) break;
      const ch = line[j];
      if (ch === '\t') {
        close(j);
        i = j + 1;
        continue;
      }
      if (ch === '\r') {
        problem ??= 'holds a carriage return that is not escaped';
        i = j + 1;
        continue;
      }
      if (j + 1 >= line.length) {
        problem ??= 'ends with a lone backslash';
        i = j + 1;
        continue;
      }
      const next = String.fromCodePoint(line.codePointAt(j + 1)!);
      const oct = /^[0-7]{1,3}/.exec(line.slice(j + 1, j + 4));
      const hex = next === 'x' ? /^[0-9A-Fa-f]{1,2}/.exec(line.slice(j + 2, j + 4)) : null;
      if (oct) {
        parts.push(Buffer.from([parseInt(oct[0], 8) & 0xff]));
        i = j + 1 + oct[0].length;
      } else if (hex) {
        parts.push(Buffer.from([parseInt(hex[0], 16)]));
        i = j + 2 + hex[0].length;
      } else {
        parts.push(next in COPY_ESCAPES ? Buffer.from([COPY_ESCAPES[next]]) : Buffer.from(next, 'utf-8'));
        i = j + 1 + next.length;
      }
    }
    close(line.length);
    return out;
  }

  it('reads a value as before, for every value made of up to four of these pieces', () => {
    let tails = [''];
    const seen = { kept: 0, refused: 0 };
    const wrong: unknown[] = [];
    for (let n = 0; n <= 4; n++) {
      for (const tail of tails) {
        const row = `s\t${tail}\t\\N\t${T}`;
        const fields = copyFieldsBefore(row);
        const names = ['slot', 'machine', 'client', 'seen_at'];
        const bad = fields.findIndex((f, i) => 'problem' in f || (f.value === null && (i === 0 || i === 3)));
        const want = fields.length !== 4 ? `line 2: a row of smdb_manager.copies has ${fields.length} values for 4 columns`
          : bad >= 0 ? `line 2: column ${names[bad]} of smdb_manager.copies ${(fields[bad] as { problem?: string }).problem ?? 'is NULL'}`
            : metaRowsSql({ generation: [], handover: [], received: [], addresses: [], copies: [Object.fromEntries(fields.map((f, i) => [names[i], (f as { value: string }).value])) as any] });
        const r = parse(lines(COPY.copies, row, '\\.'));
        const got = r.ok ? r.script : r.problem;
        seen[r.ok ? 'kept' : 'refused']++;
        if (got !== want) wrong.push([row, got, want]);
      }
      tails = tails.flatMap(t => ['\\', 'N', 'x', '4', '0', 'a', '\r', '\u00e9', '\u{1F600}', '\t', 'n', '\ufeff'].map(p => t + p));
    }
    expect(wrong.slice(0, 5)).toEqual([]);
    expect(seen.kept).toBeGreaterThan(1000);
    expect(seen.refused).toBeGreaterThan(1000);
  }, 60000);

  it('bytes written as octal escapes past 255 and in both digit cases of hex are read as before', () => {
    const r = parse(lines(COPY.copies, `s\t\\303\\251\\xc3\\xA9\\501\\x4\\1018\\xg\t\\N\t${T}`, '\\.')) as { ok: true; script: string };
    expect(r.ok).toBe(true);
    expect(r.script).toContain("'\u00e9\u00e9A\u0004A8xg'");
  });
});

describe('address lines past 64 KiB', () => {
  it('a valid row of exactly 64 KiB is kept; one of 100000 bytes is skipped', () => {
    expect(parse(lines(COPY.addresses, addrOf(1, 65536), '\\.'))).toMatchObject({ ok: true, counts: { addresses: 1 }, skipped: { check: 0, cap: 0 } });
    expect(parse(lines(COPY.addresses, addrOf(1, 100000), '\\.'))).toMatchObject({ ok: true, counts: { addresses: 0 }, skipped: { check: 1, cap: 0 } });
  });

  it('a line skipped at the end of one chunk stays skipped in the next', () => {
    const reader = new MetaRowsReader(check);
    reader.push(Buffer.from(`${COPY.addresses}\n${'x'.repeat(70000)}`));
    reader.push(Buffer.from(lines(addr(1), '\\.')));
    expect(reader.end()).toMatchObject({ ok: true, counts: { addresses: 0 }, skipped: { check: 1, cap: 0 } });
  });

  it('a short row split after a 40000-byte line is kept', () => {
    const row = addr(1);
    const reader = new MetaRowsReader(check);
    reader.push(Buffer.from(`${COPY.addresses}\n${'x'.repeat(40000)}\n${row.slice(0, 50)}`));
    reader.push(Buffer.from(lines(row.slice(50), '\\.')));
    expect(reader.end()).toMatchObject({ ok: true, counts: { addresses: 1 }, skipped: { check: 1, cap: 0 } });
  });

  it('kept address rows of exactly 4 MiB in all are all kept', () => {
    const rows = Array.from({ length: 128 }, (_, i) => addrOf(i, 32767));
    expect(parse(lines(COPY.addresses, ...rows, '\\.'))).toMatchObject({ ok: true, counts: { addresses: 128 }, skipped: { check: 0, cap: 0 } });
  }, 60000);
});

describe('the 16 MiB caps', () => {
  it('a last line of exactly 16 MiB is read; one byte more refuses with its line number', () => {
    expect(parse(`\n-- ${'x'.repeat(CAP - 3)}`)).toMatchObject({ ok: true });
    expect(problemOf(`\n-- ${'x'.repeat(CAP - 2)}`)).toBe('line 2 is longer than 16 MiB');
  }, 60000);

  it('kept rows of exactly 16 MiB are read; one byte more refuses', () => {
    const text = (total: number) => {
      const d = total - (COPY.copies.length + 1) - 1;
      const pre = `a\t`;
      const post = `\t\\N\t${T}`;
      return lines(COPY.copies, `${pre}${'x'.repeat(d - pre.length - post.length)}${post}`, '\\.');
    };
    expect(parse(text(CAP))).toMatchObject({ ok: true, counts: { copies: 1 } });
    expect(problemOf(text(CAP + 1))).toBe('the smdb_manager rows are larger than 16 MiB');
  }, 60000);
});
