import { describe, expect, it } from 'vitest';
import { ArchiveCountReader } from '../../src/instance/backupFiles';

const HEAD = '--\n-- PostgreSQL database dump\n--\n\nSET client_encoding = \'UTF8\';\n\n';
const TAIL = '--\n-- PostgreSQL database dump complete\n--\n\n';
const TABLES = 'CREATE TABLE public.a (\n    t text\n);\n\n\n'
  + '--\n-- Data for Name: a; Type: TABLE DATA; Schema: public; Owner: app\n--\n\nCOPY public.a (t) FROM stdin;\nit\'s\n2\n\\.\n\n\n';

const countsAfter = (statement: string) => {
  const reader = new ArchiveCountReader();
  reader.push(`${HEAD}${statement}\n\n\n${TABLES}${TAIL}`);
  return reader.end();
};
const COUNTS = { ok: true, counts: { 'public.a': 2 } };
const fn = (quoted: string) => `CREATE FUNCTION public.f() RETURNS void\n    LANGUAGE plpgsql\n    AS ${quoted};`;

describe('NM231 the quoted text of a dump script that comes before its tables', () => {
  it('a function body between $_X$ quotes, as pg_dump writes a body that holds $_$, is not read as statements of the script', () => {
    expect(countsAfter(fn("$_X$\nBEGIN\n  EXECUTE $_$SELECT 1$_$; -- the user's\nCREATE TABLE public.no (\n    id integer\n);\nEND\n$_X$"))).toEqual(COUNTS);
  });

  it.each([['no character', ''], ['one character', ' ']])('a function body of %s ends at its closing quote, and the tables after it are counted', (_what, body) => {
    expect(countsAfter(fn(`$$${body}$$`))).toEqual(COUNTS);
  });

  it('a minus sign begins no comment: the text that opens after it on its line may hold a line that looks like a COPY', () => {
    const view = "CREATE VIEW public.w AS\n SELECT ((a.id - 1) || 'one\nCOPY public.no (id) FROM stdin;\n'::text) AS t\n   FROM public.b a;";
    expect(countsAfter(view)).toEqual(COUNTS);
  });
});
