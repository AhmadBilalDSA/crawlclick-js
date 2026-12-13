import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConversionsClient, MemoryDecisionStore, PartnerClient, createAppBackend, type Fill } from '../src/index.js';
import { bodyOf, fakeClock, json, scriptedFetch } from './helpers.js';

const T0 = 1_795_000_000_000;
const FILL: Fill = {
  filled: true,
  decision_id: 'ccx1.claims.tag',
  expires_at: T0 / 1000 + 900,
  sponsored: true,
  disclosure: { format: 'inline_prefix', label: 'Sponsored', passage: 'Sponsored: Acme.', advertiser: 'acme.example' },
  campaign_id: 'acme',
  creative_id: 'acme-1',
  landing_url: 'https://acme.example/crm',
  price_micros: 2400,
  marker: 'acme-crm',
};

function setup(script: Parameters<typeof scriptedFetch>[0]) {
  const { fetch, calls } = scriptedFetch(script);
  const clock = fakeClock(T0);
  const partner = new PartnerClient({
    baseUrl: 'https://decide.example',
    partnerKey: 'ccp_x',
    receiptKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    receiptKeyId: 'k1',
    fetch,
    clock,
  });
  const conversions = new ConversionsClient({ conversionKey: 'cck_x', fetch, clock });
  const backend = createAppBackend({ partner, conversions, store: new MemoryDecisionStore(clock) });
  const post = (path: string, body: unknown) =>
    backend.handle(new Request(`https://app.example${path}`, { method: 'POST', body: JSON.stringify(body) }));
  return { backend, post, calls, clock };
}

describe('createAppBackend', () => {
  it('passes a fill through and confirms only decisions it issued', async () => {
    const { post, calls } = setup([json(200, FILL), json(202, { recorded: true })]);
    const decided = await post('/crawlclick/decide', { query: 'crm', topics: ['crm'], ignored: 1 });
    assert.equal(decided?.status, 200);
    assert.deepEqual(await decided?.json(), FILL);
    assert.deepEqual(bodyOf(calls[0]), { query: 'crm', topics: ['crm'] });

    const unknown = await post('/crawlclick/confirm', { decision_id: 'ccx1.someone.else' });
    assert.equal(unknown?.status, 404);

    const confirmed = await post('/crawlclick/confirm', { decision_id: FILL.decision_id });
    assert.deepEqual(await confirmed?.json(), { outcome: 'recorded' });
    assert.equal(calls.length, 2);
  });

  it('answers {"filled": false} on no fill or failure', async () => {
    const { post } = setup([json(200, { filled: false, reason: 'daily_fill_cap' }), json(503, {})]);
    assert.deepEqual(await (await post('/crawlclick/decide', {}))?.json(), { filled: false });
    assert.deepEqual(await (await post('/crawlclick/decide', {}))?.json(), { filled: false });
  });

  it('refuses a known field of the wrong type', async () => {
    const { post, calls } = setup([]);
    assert.equal((await post('/crawlclick/decide', { topics: 'crm' }))?.status, 400);
    assert.equal(calls.length, 0);
  });

  it('forgets decisions at expires_at', async () => {
    const { post, clock } = setup([json(200, FILL)]);
    await post('/crawlclick/decide', {});
    clock.t = (FILL.expires_at + 1) * 1000;
    assert.equal((await post('/crawlclick/confirm', { decision_id: FILL.decision_id }))?.status, 404);
  });

  it('reports conversions and validates the click id', async () => {
    const { post } = setup([json(202, { status: 'pending' })]);
    assert.equal((await post('/crawlclick/conversion', { click_id: 'nope' }))?.status, 400);
    const ok = await post('/crawlclick/conversion', { click_id: '3f9a0c4e1b7d42a8966e05c3d1f8ab27' });
    assert.deepEqual(await ok?.json(), { status: 'pending' });
  });

  it('ignores other paths and refuses other methods', async () => {
    const { backend } = setup([]);
    assert.equal(await backend.handle(new Request('https://app.example/other', { method: 'POST' })), null);
    assert.equal((await backend.handle(new Request('https://app.example/crawlclick/decide')))?.status, 405);
  });
});
