import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  addKeyDirectory,
  jwkThumbprint,
  loadAllKeyDirectories,
  loadKeyDirectory,
  parseSignatureInput,
  signatureBase,
  verifySignedRequest,
  verifyWebBotAuth,
  type KeyStore,
} from '../src/index.js';
import { json, registryFixture, routedFetch, scriptedFetch } from './helpers.js';

const NOW = 1_800_000_000;
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const X = publicKey.export({ format: 'jwk' }).x as string;
const KID = jwkThumbprint(X);
const other = generateKeyPairSync('ed25519');

interface SignOpts {
  components?: string;
  created?: number;
  expires?: number;
  alg?: string | null;
  keyid?: string | null;
  key?: typeof privateKey;
  headers?: Record<string, string>;
  path?: string;
}

/** Build a signed request the way an agent does: sign the RFC 9421 base with Ed25519. */
function signed(opts: SignOpts = {}) {
  const components = opts.components ?? '"@method" "@authority" "@path" "signature-agent"';
  const params = [
    `created=${opts.created ?? NOW - 10}`,
    `expires=${opts.expires ?? NOW + 290}`,
    ...(opts.keyid === null ? [] : [`keyid="${opts.keyid ?? KID}"`]),
    ...(opts.alg === null ? [] : [`alg="${opts.alg ?? 'ed25519'}"`]),
    'tag="web-bot-auth"',
  ].join(';');
  const paramsValue = `(${components});${params}`;
  const headers: Record<string, string> & { 'signature-input': string; 'signature-agent': string } = {
    host: 'Example.com',
    'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140 Safari/537.36',
    'signature-agent': '"https://chatgpt.com"',
    'signature-input': `sig1=${paramsValue}`,
    ...opts.headers,
  };
  const req = { method: 'get', path: opts.path ?? '/compare', headers };
  const input = parseSignatureInput(headers['signature-input'])!;
  const base = signatureBase(req, input)!;
  const sig = sign(null, Buffer.from(base, 'utf8'), opts.key ?? privateKey).toString('base64');
  headers.signature = `sig1=:${sig}:`;
  return req;
}

function keys(vendor = 'OpenAi'): KeyStore {
  return addKeyDirectory({ keys: [{ kty: 'OKP', crv: 'Ed25519', x: X, kid: 'explicit-kid' }] }, vendor);
}

describe('key directories', () => {
  it('computes the RFC 8037 thumbprint example', () => {
    assert.equal(jwkThumbprint('11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo'), 'kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k');
  });

  it('keeps only Ed25519 OKP keys with a 32-byte x, under thumbprint and kid', () => {
    const store = addKeyDirectory(
      {
        keys: [
          { kty: 'OKP', crv: 'Ed25519', x: X, kid: 'explicit-kid' },
          { kty: 'RSA', n: 'x', e: 'AQAB' },
          { kty: 'OKP', crv: 'X25519', x: X },
          { kty: 'OKP', crv: 'Ed25519', x: 'AAAA' },
        ],
      },
      'OpenAi',
    );
    assert.deepEqual([...store.keys()].sort(), ['explicit-kid', KID].sort());
  });

  it('refuses a directory with no usable key', async () => {
    assert.throws(() => addKeyDirectory({ keys: [{ kty: 'RSA' }] }, 'V'), /no usable Ed25519/);
    const { fetch } = scriptedFetch([json(200, { keys: [] })]);
    await assert.rejects(loadKeyDirectory('https://v.example/dir', 'V', { fetch }), /v\.example\/dir: key directory/);
  });

  it('loads every directory the registry names and keeps old keys on failure', async () => {
    const registry = registryFixture();
    const dirs = registry.agents.filter((a) => a.key_directory).map((a) => a.key_directory!);
    assert.ok(dirs.length > 0);
    const routes = Object.fromEntries(dirs.map((d) => [d, () => json(200, { keys: [{ kty: 'OKP', crv: 'Ed25519', x: X }] })]));
    const first = await loadAllKeyDirectories(registry, { fetch: routedFetch(routes).fetch });
    assert.ok(first.has(KID));
    const failing = Object.fromEntries(dirs.map((d) => [d, () => json(500, {})]));
    const errors: string[] = [];
    const second = await loadAllKeyDirectories(registry, {
      fetch: routedFetch(failing).fetch,
      previous: first,
      onError: (u) => errors.push(u),
    });
    assert.equal(errors.length, dirs.length);
    assert.ok(second.has(KID));
  });
});

describe('signature base', () => {
  it('builds the documented base, method upper-cased and authority lower-cased', () => {
    const req = signed();
    const input = parseSignatureInput(req.headers['signature-input'])!;
    assert.equal(input.label, 'sig1');
    assert.deepEqual(input.components, ['@method', '@authority', '@path', 'signature-agent']);
    assert.equal(
      signatureBase(req, input),
      [
        '"@method": GET',
        '"@authority": example.com',
        '"@path": /compare',
        '"signature-agent": "https://chatgpt.com"',
        `"@signature-params": ${req.headers['signature-input'].slice('sig1='.length)}`,
      ].join('\n'),
    );
  });

  it('refuses unsupported derived components and missing headers', () => {
    const input = parseSignatureInput('sig1=("@method" "@query");created=1;expires=2')!;
    assert.equal(signatureBase({ headers: {} }, input), null);
    const missing = parseSignatureInput('sig1=("x-missing");created=1;expires=2')!;
    assert.equal(signatureBase({ headers: {} }, missing), null);
  });
});

describe('verifySignedRequest', () => {
  it('verifies a fresh signature by a key of the claimed vendor', () => {
    assert.deepEqual(verifySignedRequest(signed(), keys(), 'OpenAi', NOW), {
      outcome: 'verified',
      keyid: KID,
      reason: 'signature verified',
    });
    // The explicit kid is accepted too, and vendor comparison ignores case.
    assert.equal(verifySignedRequest(signed({ keyid: 'explicit-kid' }), keys(), 'openai', NOW).outcome, 'verified');
    // alg may be absent.
    assert.equal(verifySignedRequest(signed({ alg: null }), keys(), 'OpenAi', NOW).outcome, 'verified');
  });

  it('is no evidence when unsigned or signed by a key not held', () => {
    assert.equal(verifySignedRequest({ headers: {} }, keys(), 'OpenAi', NOW).outcome, 'no-evidence');
    const unknown = signed({ keyid: 'rotated-away', key: other.privateKey });
    assert.deepEqual(verifySignedRequest(unknown, keys(), 'OpenAi', NOW), {
      outcome: 'no-evidence',
      keyid: 'rotated-away',
      reason: 'key not held',
    });
  });

  const refutations: [string, () => ReturnType<typeof signed>, RegExp][] = [
    ['another vendor', () => signed(), /key is registered to OpenAi/],
    ['wrong alg', () => signed({ alg: 'rsa-pss-sha512' }), /alg/],
    ['@path not covered', () => signed({ components: '"@method" "@authority"' }), /@path not covered/],
    ['window over an hour', () => signed({ created: NOW, expires: NOW + 3601 }), /validity window/],
    ['expired beyond skew', () => signed({ created: NOW - 400, expires: NOW - 61 }), /outside validity window/],
    ['created in the future', () => signed({ created: NOW + 61, expires: NOW + 300 }), /outside validity window/],
    ['bad signature', () => signed({ key: other.privateKey }), /bad signature/],
  ];
  for (const [name, build, reason] of refutations) {
    it(`refutes: ${name}`, () => {
      const vendor = name === 'another vendor' ? 'Google' : 'OpenAi';
      const verdict = verifySignedRequest(build(), keys('OpenAi'), vendor, NOW);
      assert.equal(verdict.outcome, 'refuted');
      assert.match(verdict.reason, reason);
    });
  }

  it('accepts the edges of the skew allowance', () => {
    assert.equal(verifySignedRequest(signed({ created: NOW + 60, expires: NOW + 300 }), keys(), 'OpenAi', NOW).outcome, 'verified');
    assert.equal(verifySignedRequest(signed({ created: NOW - 400, expires: NOW - 60 }), keys(), 'OpenAi', NOW).outcome, 'verified');
  });

  it('refutes a stretched expires (the params line is signed)', () => {
    const req = signed();
    req.headers['signature-input'] = req.headers['signature-input'].replace(`expires=${NOW + 290}`, `expires=${NOW + 3000}`);
    assert.match(verifySignedRequest(req, keys(), 'OpenAi', NOW).reason, /bad signature/);
  });

  it('refutes a tampered path or header', () => {
    assert.equal(verifySignedRequest({ ...signed(), path: '/other' }, keys(), 'OpenAi', NOW).outcome, 'refuted');
    const req = signed();
    req.headers['signature-agent'] = '"https://evil.example"';
    assert.equal(verifySignedRequest(req, keys(), 'OpenAi', NOW).outcome, 'refuted');
  });

  it('refutes a malformed Signature-Input, a missing keyid or a short signature', () => {
    const base = signed();
    assert.match(verifySignedRequest({ ...base, headers: { ...base.headers, 'signature-input': 'garbage' } }, keys(), 'OpenAi', NOW).reason, /unparseable/);
    assert.match(verifySignedRequest(signed({ keyid: null }), keys(), 'OpenAi', NOW).reason, /no keyid/);
    assert.match(verifySignedRequest({ ...base, headers: { ...base.headers, signature: 'sig1=:AAAA:' } }, keys(), 'OpenAi', NOW).reason, /no usable signature/);
    assert.match(verifySignedRequest({ ...base, headers: { ...base.headers, signature: 'sig2=:AAAA:' } }, keys(), 'OpenAi', NOW).reason, /no usable signature/);
  });
});

describe('verifyWebBotAuth', () => {
  it('identifies ChatGPT agent by Signature-Agent and verifies it', () => {
    const verdict = verifyWebBotAuth(registryFixture(), keys('OpenAi'), signed(), NOW);
    assert.equal(verdict.agent?.id, 'chatgpt-agent');
    assert.equal(verdict.outcome, 'verified');
  });

  it("refutes a Google key vouching for OpenAI's agent", () => {
    const verdict = verifyWebBotAuth(registryFixture(), keys('Google'), signed(), NOW);
    assert.equal(verdict.outcome, 'refuted');
  });

  it('claims nothing for an unsigned browser request', () => {
    const req = { method: 'GET', path: '/', headers: { 'user-agent': 'Mozilla/5.0 Chrome/140', host: 'example.com' } };
    assert.deepEqual(verifyWebBotAuth(registryFixture(), keys(), req, NOW), {
      agent: null,
      outcome: 'no-evidence',
      reason: 'no registry agent claimed',
    });
  });
});
