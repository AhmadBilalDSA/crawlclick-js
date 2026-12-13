import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ReverseDnsCache, verifyReverseDns, type DnsResolver } from '../src/index.js';

const dnsError = (code: string) => Object.assign(new Error(code), { code });

function resolver(
  ptr: Record<string, string[] | string>,
  a: Record<string, string[] | string>,
  aaaa: Record<string, string[] | string> = {},
): DnsResolver & { calls: string[] } {
  const calls: string[] = [];
  const lookup = (table: Record<string, string[] | string>, kind: string) => async (key: string) => {
    calls.push(`${kind} ${key}`);
    const v = table[key];
    if (v === undefined) throw dnsError('ENOTFOUND');
    if (typeof v === 'string') throw dnsError(v);
    return v;
  };
  return { calls, reverse: lookup(ptr, 'ptr'), resolve4: lookup(a, 'a'), resolve6: lookup(aaaa, 'aaaa') };
}

const GOOGLE = ['.googlebot.com', '.google.com'];

describe('verifyReverseDns', () => {
  it('confirms a PTR name with an allowed suffix that resolves back', async () => {
    const r = resolver(
      { '66.249.66.1': ['crawl-66-249-66-1.googlebot.com.'] },
      { 'crawl-66-249-66-1.googlebot.com': ['66.249.66.1'] },
    );
    assert.deepEqual(await verifyReverseDns('66.249.66.1', GOOGLE, r), {
      result: 'rdns',
      detail: 'crawl-66-249-66-1.googlebot.com',
    });
  });

  it('unmaps IPv4-mapped IPv6 before the reverse lookup', async () => {
    const r = resolver({ '66.249.66.1': ['crawl.googlebot.com'] }, { 'crawl.googlebot.com': ['66.249.66.1'] });
    assert.equal((await verifyReverseDns('::ffff:66.249.66.1', GOOGLE, r)).result, 'rdns');
    assert.deepEqual(r.calls[0], 'ptr 66.249.66.1');
  });

  it('confirms over IPv6 when only AAAA answers', async () => {
    const r = resolver({ '2001:4860:4801::1': ['x.googlebot.com'] }, { 'x.googlebot.com': 'ENODATA' }, { 'x.googlebot.com': ['2001:4860:4801::1'] });
    assert.equal((await verifyReverseDns('2001:4860:4801::1', GOOGLE, r)).result, 'rdns');
  });

  it('refutes: no PTR, a look-alike suffix, or a forward mismatch', async () => {
    assert.equal((await verifyReverseDns('192.0.2.1', GOOGLE, resolver({}, {}))).result, 'refuted');
    const lookalike = resolver({ '192.0.2.1': ['crawl.evilgooglebot.com'] }, { 'crawl.evilgooglebot.com': ['192.0.2.1'] });
    assert.equal((await verifyReverseDns('192.0.2.1', GOOGLE, lookalike)).result, 'refuted');
    const mismatch = resolver({ '192.0.2.1': ['crawl.googlebot.com'] }, { 'crawl.googlebot.com': ['66.249.66.1'] });
    assert.equal((await verifyReverseDns('192.0.2.1', GOOGLE, mismatch)).result, 'refuted');
    assert.equal((await verifyReverseDns('nope', GOOGLE, resolver({}, {}))).result, 'refuted');
  });

  it('forward-checks only the first name with an allowed suffix', async () => {
    const r = resolver(
      { '192.0.2.1': ['other.example', 'a.googlebot.com', 'b.googlebot.com'] },
      { 'a.googlebot.com': ['198.51.100.1'], 'b.googlebot.com': ['192.0.2.1'] },
    );
    assert.equal((await verifyReverseDns('192.0.2.1', GOOGLE, r)).result, 'refuted');
    assert.ok(!r.calls.includes('a b.googlebot.com'));
  });

  it('treats lookup failures as no evidence, never as a spoof', async () => {
    assert.equal((await verifyReverseDns('192.0.2.1', GOOGLE, resolver({ '192.0.2.1': 'ETIMEOUT' }, {}))).result, 'no-evidence');
    const forwardDown = resolver({ '192.0.2.1': ['a.googlebot.com'] }, { 'a.googlebot.com': 'ESERVFAIL' }, { 'a.googlebot.com': 'ETIMEOUT' });
    assert.equal((await verifyReverseDns('192.0.2.1', GOOGLE, forwardDown)).result, 'no-evidence');
    assert.equal((await verifyReverseDns('192.0.2.1', [], resolver({}, {}))).result, 'no-evidence');
  });
});

describe('ReverseDnsCache', () => {
  it('caches verdicts but not failed lookups', async () => {
    let t = 0;
    const ok = resolver({ '66.249.66.1': ['c.googlebot.com'] }, { 'c.googlebot.com': ['66.249.66.1'] });
    const cache = new ReverseDnsCache(ok, 1000, () => t);
    await cache.verify('66.249.66.1', GOOGLE);
    await cache.verify('66.249.66.1', GOOGLE);
    assert.equal(ok.calls.filter((c) => c.startsWith('ptr')).length, 1);
    t = 2000;
    await cache.verify('66.249.66.1', GOOGLE);
    assert.equal(ok.calls.filter((c) => c.startsWith('ptr')).length, 2);

    const down = resolver({ '192.0.2.1': 'ETIMEOUT' }, {});
    const cache2 = new ReverseDnsCache(down, 1000, () => 0);
    await cache2.verify('192.0.2.1', GOOGLE);
    await cache2.verify('192.0.2.1', GOOGLE);
    assert.equal(down.calls.length, 2);
  });
});
