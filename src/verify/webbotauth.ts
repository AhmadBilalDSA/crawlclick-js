/**
 * Web Bot Auth (RFC 9421 HTTP Message Signatures, Ed25519) verification with the same rules, in the
 * same order, as CrawlClick's verifier (https://docs.crawlclick.com/verification/web-bot-auth/):
 *
 * 1. Parse the first `Signature-Input` member. 2. Take its `keyid` (or one anywhere in the header).
 * 3. A key you do not hold is NO EVIDENCE (the vendor may have rotated), not a refutation.
 * 4. `alg`, if present, must be `ed25519`. 5. `@method`, `@authority` and `@path` must be covered.
 * 6. `created` and `expires` are required; window ≤ 3 600 s; ≤ 60 s clock skew either side.
 * 7. The `Signature` member with the same label must decode to 64 bytes. 8. Build the signature base
 * (unsupported or missing components fail). 9. Verify Ed25519. 10. The key must belong to the
 * vendor of the claimed agent.
 *
 * Not checked, as in CrawlClick: `nonce`, `tag`, replay, and the binding between `Signature-Agent`
 * and the directory a key came from (the binding is key → vendor). Only the first member is verified.
 */
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { defaultFetch, isRecord, type FetchLike } from '../internal.js';
import { claimedAgent, headerValue, type HeaderSource, type Registry, type RegistryAgent } from './registry.js';

const MAX_SKEW_SECS = 60;
const MAX_VALIDITY_SECS = 3600;
const REQUIRED = ['@method', '@authority', '@path'] as const;
const B64URL = /^[A-Za-z0-9_\-+/]*$/;

export interface HeldKey {
  key: KeyObject;
  /** The registry vendor of the entry that named the directory: the only vendor it vouches for. */
  vendor: string;
}

/** Key id → key. Fill it with `addKeyDirectory` / `loadKeyDirectory`. */
export type KeyStore = Map<string, HeldKey>;

/** RFC 7638 JWK thumbprint of an Ed25519 public key: the `keyid` the Web Bot Auth draft uses. */
export function jwkThumbprint(x: string): string {
  return createHash('sha256').update(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`).digest('base64url');
}

/**
 * Add the usable keys of a parsed key directory (`{"keys": [JWK…]}`) to `keys`, under their
 * thumbprint and, when different, their explicit `kid`. Only `OKP`/`Ed25519` keys whose `x` decodes
 * to 32 bytes are kept. Throws when the directory has no usable key (keep your previous keys).
 */
export function addKeyDirectory(doc: unknown, vendor: string, keys: KeyStore = new Map()): KeyStore {
  let added = 0;
  const list = isRecord(doc) && Array.isArray(doc.keys) ? doc.keys : [];
  for (const jwk of list) {
    if (!isRecord(jwk) || jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string') continue;
    const x = jwk.x.trim().replace(/=+$/, '');
    if (!B64URL.test(x) || Buffer.from(x, 'base64url').length !== 32) continue;
    let key: KeyObject;
    try {
      key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });
    } catch {
      continue;
    }
    const entry = { vendor, key };
    if (typeof jwk.kid === 'string' && jwk.kid) keys.set(jwk.kid, entry);
    keys.set(jwkThumbprint(x), entry);
    added += 1;
  }
  if (added === 0) throw new Error('key directory has no usable Ed25519 keys');
  return keys;
}

/** Fetch one key directory (`/.well-known/http-message-signatures-directory`) into `keys`. */
export async function loadKeyDirectory(
  url: string,
  vendor: string,
  options: { keys?: KeyStore; fetch?: FetchLike; timeoutMs?: number } = {},
): Promise<KeyStore> {
  const fetchImpl = options.fetch ?? defaultFetch();
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(options.timeoutMs ?? 10_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  try {
    return addKeyDirectory(await res.json(), vendor, options.keys ?? new Map());
  } catch (error) {
    throw new Error(`${url}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Load every `key_directory` the registry names. A failing directory is reported and skipped. */
export async function loadAllKeyDirectories(
  registry: Registry,
  options: { fetch?: FetchLike; onError?: (url: string, error: Error) => void; previous?: KeyStore } = {},
): Promise<KeyStore> {
  const keys: KeyStore = new Map();
  for (const agent of registry.agents) {
    if (!agent.key_directory) continue;
    const scratch: KeyStore = new Map();
    try {
      await loadKeyDirectory(agent.key_directory, agent.vendor, { keys: scratch, fetch: options.fetch });
    } catch (error) {
      options.onError?.(agent.key_directory, error instanceof Error ? error : new Error(String(error)));
      // Keep the previously held keys for this vendor rather than losing them.
      for (const [kid, held] of options.previous ?? []) if (held.vendor === agent.vendor) scratch.set(kid, held);
    }
    for (const [kid, held] of scratch) keys.set(kid, held);
  }
  return keys;
}

export interface SignatureInput {
  label: string;
  /** Covered components, lower-cased and unquoted, in declared order. */
  components: string[];
  /** The member's value after `label=`, exactly as sent: the `@signature-params` value. */
  paramsValue: string;
  keyid?: string;
  alg?: string;
  created?: number;
  expires?: number;
}

const unquote = (s: string) => s.replace(/^"+|"+$/g, '');
const seconds = (s: string) => (/^\+?\d+$/.test(s) ? Number(s) : undefined);

/** The first member of `Signature-Input`, or null when it does not parse. */
export function parseSignatureInput(header: string): SignatureInput | null {
  const eq = header.indexOf('=');
  if (eq < 0) return null;
  const label = header.slice(0, eq).trim();
  const value = header.slice(eq + 1).trim();
  const close = value.indexOf(')');
  if (close < 1 || !value.startsWith('(')) return null;
  const comma = value.indexOf(',', close);
  const paramsValue = value.slice(0, comma < 0 ? value.length : comma).trim();
  const components = value
    .slice(1, close)
    .split(/\s+/)
    .filter(Boolean)
    .map((c) => unquote(c).toLowerCase());
  const input: SignatureInput = { label, components, paramsValue };
  for (const param of paramsValue.slice(close + 1).split(';')) {
    const at = param.indexOf('=');
    if (at < 0) continue;
    const name = param.slice(0, at).trim();
    const raw = unquote(param.slice(at + 1).trim());
    if (name === 'keyid') input.keyid = raw;
    else if (name === 'alg') input.alg = raw.toLowerCase();
    else if (name === 'created') input.created = seconds(raw);
    else if (name === 'expires') input.expires = seconds(raw);
  }
  return input;
}

/** The request as signed: `path` without the query string; `@authority` comes from `Host`. */
export interface SignedRequest {
  method?: string;
  path?: string;
  headers: HeaderSource;
}

/** The RFC 9421 signature base, or null when a component is unsupported or missing. */
export function signatureBase(req: SignedRequest, input: SignatureInput): string | null {
  const lines: string[] = [];
  for (const c of input.components) {
    let value: string | undefined;
    if (c === '@method') value = (req.method ?? 'GET').toUpperCase();
    else if (c === '@authority') value = headerValue(req.headers, 'host')?.toLowerCase();
    else if (c === '@path') value = req.path ?? '/';
    else if (c.startsWith('@')) return null; // @query, @target-uri and the rest are not supported
    else value = headerValue(req.headers, c)?.trim();
    if (value === undefined) return null;
    lines.push(`"${c}": ${value}`);
  }
  lines.push(`"@signature-params": ${input.paramsValue}`);
  return lines.join('\n');
}

function signatureBytes(header: string, label: string): Buffer | null {
  for (const member of header.split(',')) {
    const eq = member.indexOf('=');
    if (eq < 0 || member.slice(0, eq).trim() !== label) continue;
    const value = member.slice(eq + 1).trim();
    if (value.length < 2 || !value.startsWith(':') || !value.endsWith(':')) return null;
    const b64 = value.slice(1, -1).replace(/[=\s]/g, '');
    return /^[A-Za-z0-9+/]*$/.test(b64) ? Buffer.from(b64, 'base64') : null;
  }
  return null;
}

function anyKeyid(header: string): string | undefined {
  return header.match(/keyid="*([^";,]+)/)?.[1];
}

/**
 * - `verified`: a fresh, valid signature by a key registered to `vendor`.
 * - `refuted`: a failure involving a key you hold, or a malformed signature: treat as a spoof.
 * - `no-evidence`: unsigned, or signed by a key you do not hold: neither proof nor disproof.
 */
export type SignatureOutcome = 'verified' | 'refuted' | 'no-evidence';

export interface SignatureVerdict {
  outcome: SignatureOutcome;
  keyid?: string;
  reason: string;
}

/** Verify one request's signature for the claimed agent's `vendor`. `now` is Unix seconds. */
export function verifySignedRequest(
  req: SignedRequest,
  keys: KeyStore,
  vendor: string,
  now: number = Math.floor(Date.now() / 1000),
): SignatureVerdict {
  const refuted = (reason: string, keyid?: string): SignatureVerdict => ({ outcome: 'refuted', keyid, reason });
  const sigInput = headerValue(req.headers, 'signature-input');
  const sigHeader = headerValue(req.headers, 'signature');
  if (!sigInput || !sigHeader) return { outcome: 'no-evidence', reason: 'request is not signed' };
  const input = parseSignatureInput(sigInput);
  if (!input) return refuted('unparseable Signature-Input');
  const keyid = input.keyid ?? anyKeyid(sigInput);
  if (!keyid) return refuted('no keyid');
  const held = keys.get(keyid);
  if (!held) return { outcome: 'no-evidence', keyid, reason: 'key not held' };
  if (input.alg !== undefined && input.alg !== 'ed25519') return refuted(`alg ${input.alg}`, keyid);
  for (const c of REQUIRED) if (!input.components.includes(c)) return refuted(`${c} not covered`, keyid);
  const { created, expires } = input;
  if (created === undefined || expires === undefined) return refuted('created and expires are required', keyid);
  if (expires <= created || expires - created > MAX_VALIDITY_SECS) return refuted('validity window', keyid);
  if (created > now + MAX_SKEW_SECS || now > expires + MAX_SKEW_SECS) return refuted('outside validity window', keyid);
  const sig = signatureBytes(sigHeader, input.label);
  if (!sig || sig.length !== 64) return refuted('no usable signature for this label', keyid);
  const base = signatureBase(req, input);
  if (base === null) return refuted('a covered component is unsupported or absent', keyid);
  if (!verify(null, Buffer.from(base, 'utf8'), held.key, sig)) return refuted('bad signature', keyid);
  if (held.vendor.toLowerCase() !== vendor.toLowerCase()) return refuted(`key is registered to ${held.vendor}`, keyid);
  return { outcome: 'verified', keyid, reason: 'signature verified' };
}

/**
 * Identify the claimed agent from the registry (User-Agent first, then `Signature-Agent` for a
 * signed request) and verify its signature.
 */
export function verifyWebBotAuth(
  registry: Registry,
  keys: KeyStore,
  req: SignedRequest,
  now?: number,
): SignatureVerdict & { agent: RegistryAgent | null } {
  const agent = claimedAgent(registry, req.headers) ?? null;
  if (!agent) return { agent: null, outcome: 'no-evidence', reason: 'no registry agent claimed' };
  return { agent, ...verifySignedRequest(req, keys, agent.vendor, now) };
}
