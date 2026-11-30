import { describe, expect, it } from 'vitest';

// NM42: the main's pg_hba admits no TCP connection without TLS but from loopback and the kept addresses.
import { pgHbaContent } from '../../src/instance/fleetReplication';

const POOL_TLS_LINE = 'hostssl all             all             172.16.0.0/12           scram-sha-256';

/** Every host line (not hostssl) that admits a connection: [address, method]. */
function plainHostLines(text: string): Array<[string, string]> {
  return text.split('\n').map(l => l.trim().split(/\s+/)).filter(f => f[0] === 'host' && f[4] !== 'reject').map(f => [f[3], f[4]]);
}

describe('the rendered pg_hba', () => {
  it('admits TCP without TLS from loopback only, and 172.16/12 only over TLS', () => {
    const text = pgHbaContent('smdb');
    expect(plainHostLines(text)).toEqual([['127.0.0.1/32', 'trust'], ['::1/128', 'trust']]);
    expect(text.split('\n')).toContain(POOL_TLS_LINE);
    for (const addr of ['172.16.0.0/12', '0.0.0.0/0', '::/0', 'all', 'samenet', 'samehost']) {
      expect(plainHostLines(text).map(([a]) => a)).not.toContain(addr);
    }
  });

  it('renders each kept address as one non-TLS line of its own, before the catch-all hostssl line', () => {
    const text = pgHbaContent('smdb', ['10.1.2.3', '172.19.0.3', 'fd00::4']);
    expect(plainHostLines(text)).toEqual([
      ['127.0.0.1/32', 'trust'], ['::1/128', 'trust'],
      ['10.1.2.3/32', 'scram-sha-256'], ['172.19.0.3/32', 'scram-sha-256'], ['fd00::4/128', 'scram-sha-256'],
    ]);
    expect(text.indexOf('fd00::4/128')).toBeLessThan(text.indexOf('0.0.0.0/0'));
  });
});
