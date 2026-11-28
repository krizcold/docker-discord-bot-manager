import { describe, expect, it } from 'vitest';
import { serializeConfig } from '../../src/config/configSerializer';
import { applyYamlOps } from '../../src/config/yamlOps';

describe('the serializer reports ops it could not apply', () => {
  it('json: a set under a null parent is skipped and named', () => {
    const body = '{\n  "a": null,\n  "b": 1\n}';
    const r = serializeConfig('json', body, [{ path: 'a.x', value: 2 }, { path: 'b', value: 3 }]) as any;
    expect(r.skipped).toEqual(['a.x']);
    expect(JSON.parse(r.body)).toEqual({ a: null, b: 3 });
  });
  it('yaml: a set under a scalar parent is skipped and named', () => {
    const r = serializeConfig('yaml', 'a: 5\nb: 1\n', [{ path: 'a.x', value: 2 }, { path: 'b', value: 3 }]) as any;
    expect(r.skipped).toEqual(['a.x']);
    expect(r.body).toBe('a: 5\nb: 3\n');
  });
  it('yaml: a malformed body skips every op and stays untouched', () => {
    const skipped: string[] = [];
    expect(applyYamlOps('a: [1\n', [{ path: 'a', value: 1 }], { createMissing: true, skipped } as any)).toBe('a: [1\n');
    expect(skipped).toEqual(['a']);
  });
  it('an untouched set reports nothing skipped', () => {
    expect((serializeConfig('json', '{"b":1}', [{ path: 'b', value: 2 }]) as any).skipped).toEqual([]);
  });
});
