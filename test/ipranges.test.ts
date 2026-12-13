import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { IpRanges, checkIp, loadRanges, parsePublishedRanges, unmapIp, type Registry } from '../src/index.js';
import { json, routedFetch, text } from './helpers.js';

describe('parsePublishedRanges', () => {
  it('reads the Google-style shape', () => {
    const body = JSON.stringify({
      creationTime: '2026-07-01T00:00:00Z',
      prefixes: [{ ipv4Prefix: '23.102.140.112/28' }, { ipv6Prefix: '2a01:111:2054::/48' }],
    });
    assert.deepEqual(parsePublishedRanges(body), ['23.102.140.112/28', '2a01:111:2054::/48']);
  });

  it("reads Amazon's entity-encoded HTML with bare host addresses", () => {
    const page = `<html><body><pre>{&quot;creationTime&quot;:&quot;x&quot;,&quot;prefixes&quot;:[{&quot;ipv4Prefix&quot;:&quot;52.70.240.171&quot;},{&quot;ipv6Prefix&quot;:&quot;2600:1f18::1&quot;}]}</pre></body></html>`;
    assert.deepEqual(parsePublishedRanges(page), ['52.70.240.171/32', '2600:1f18::1/128']);
  });

  it('skips unreadable entries and keeps the rest', () => {
    const body = JSON.stringify({ prefixes: [{ ipv4Prefix: '10.0.0.0/8' }, { other: 'x' }, { ipv4Prefix: '  ' }, 'junk'] });
    assert.deepEqual(parsePublishedRanges(body), ['10.0.0.0/8']);
  });

  it('distinguishes malformed from empty', () => {
    assert.throws(() => parsePublishedRanges('<html>no list</html>'), /not a published range list/);
    assert.throws(() => parsePublishedRanges('<pre>{"prefixes": []}</pre>'), /not a published range list/);
    assert.deepEqual(parsePublishedRanges('{"prefixes": []}'), []);
  });
});

describe('IpRanges', () => {
  const ranges = new IpRanges(['23.102.140.112/28', '2a01:111:2054::/48', '203.0.113.9/32', 'not-a-cidr', '10.0.0.0/33', '1.2.3.4/x']);

  it('drops unparseable prefixes', () => {
    assert.deepEqual(ranges.cidrs, ['23.102.140.112/28', '2a01:111:2054::/48', '203.0.113.9/32']);
  });

  it('checks IPv4 boundaries exactly', () => {
    assert.ok(!ranges.contains('23.102.140.111'));
    assert.ok(ranges.contains('23.102.140.112'));
    assert.ok(ranges.contains('23.102.140.127'));
    assert.ok(!ranges.contains('23.102.140.128'));
    assert.ok(ranges.contains('203.0.113.9'));
    assert.ok(!ranges.contains('203.0.113.10'));
  });

  it('checks IPv6 boundaries exactly', () => {
    assert.ok(ranges.contains('2a01:111:2054::1'));
    assert.ok(ranges.contains('2a01:111:2054:ffff:ffff:ffff:ffff:ffff'));
    assert.ok(!ranges.contains('2a01:111:2055::'));
    assert.ok(!ranges.contains('2a01:111:2053:ffff::1'));
  });

  it('unmaps IPv4-mapped IPv6 and refuses garbage', () => {
    assert.equal(unmapIp('::ffff:203.0.113.9'), '203.0.113.9');
    assert.equal(unmapIp('::FFFF:203.0.113.9'), '203.0.113.9');
    assert.ok(ranges.contains('::ffff:23.102.140.120'));
    assert.ok(!ranges.contains('not an ip'));
    assert.ok(!ranges.contains(''));
  });
});

const agent = (id: string, ua: string, source: string | null) => ({
  id,
  vendor: 'V',
  product: id,
  phase: 'search_index' as const,
  ad_eligible: true,
  ua_match: [ua],
  rdns_suffixes: [],
  ip_range_source: source,
  supports_signature: false,
  signature_agent: null,
  key_directory: null,
  docs: 'https://v.example/docs',
});

const registry: Registry = {
  last_reviewed: '2026-11-23',
  agents: [
    agent('a-user', 'a-user', 'https://v.example/a.json'),
    agent('a-bot', 'a-bot', 'https://v.example/a.json'),
    agent('b-bot', 'b-bot', 'https://v.example/b.json'),
    agent('c-bot', 'c-bot', null),
  ],
};

describe('loadRanges and checkIp', () => {
  it('fetches each shared file once and checks requests', async () => {
    const { fetch, calls } = routedFetch({
      'https://v.example/a.json': () => json(200, { prefixes: [{ ipv4Prefix: '192.0.2.0/24' }] }),
      'https://v.example/b.json': () => json(200, { prefixes: [{ ipv6Prefix: '2001:db8::/32' }] }),
    });
    const state = await loadRanges(registry, { fetch });
    assert.deepEqual(calls, ['https://v.example/a.json', 'https://v.example/b.json']);
    assert.equal(checkIp(state, 'Mozilla a-bot/1.0', '192.0.2.7').result, 'ip_range');
    assert.equal(checkIp(state, 'A-User', '198.51.100.1').result, 'refuted');
    assert.equal(checkIp(state, 'b-bot', '2001:db8::1').result, 'ip_range');
    assert.equal(checkIp(state, 'c-bot', '192.0.2.7').result, 'no-evidence');
    assert.deepEqual(checkIp(state, 'Chrome', '192.0.2.7'), { agent: null, result: 'not-claimed' });
  });

  it('keeps the previous list when a file fails or comes back empty', async () => {
    const good = routedFetch({
      'https://v.example/a.json': () => json(200, { prefixes: [{ ipv4Prefix: '192.0.2.0/24' }] }),
      'https://v.example/b.json': () => json(200, { prefixes: [{ ipv4Prefix: '198.51.100.0/24' }] }),
    });
    const first = await loadRanges(registry, { fetch: good.fetch });
    const errors: string[] = [];
    const bad = routedFetch({
      'https://v.example/a.json': () => json(200, { prefixes: [] }),
      'https://v.example/b.json': () => text(500, 'down'),
    });
    const second = await loadRanges(registry, { fetch: bad.fetch, previous: first, onError: (url) => errors.push(url) });
    assert.deepEqual(errors, ['https://v.example/a.json', 'https://v.example/b.json']);
    assert.equal(checkIp(second, 'a-bot', '192.0.2.7').result, 'ip_range');
    assert.equal(checkIp(second, 'b-bot', '198.51.100.7').result, 'ip_range');
  });

  it('holds nothing (no evidence) when the first load fails', async () => {
    const { fetch } = routedFetch({
      'https://v.example/a.json': () => new Error('ECONNREFUSED'),
      'https://v.example/b.json': () => text(404, ''),
    });
    const state = await loadRanges(registry, { fetch });
    assert.equal(checkIp(state, 'a-bot', '192.0.2.7').result, 'no-evidence');
  });
});
