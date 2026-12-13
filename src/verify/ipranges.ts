/**
 * Published IP ranges: the vendor range files the registry names in `ip_range_source`, checked the
 * way CrawlClick's parser and fetch job do (https://docs.crawlclick.com/verification/ip-ranges/):
 *
 * - The Google-style shape `{"prefixes": [{"ipv4Prefix": …}, {"ipv6Prefix": …}]}`; Amazon's HTML
 *   page with the object embedded and its quotes entity-encoded; bare addresses as one-host prefixes.
 * - Unreadable entries are skipped, not fatal. A body that is not a range list is an error; a valid
 *   document with no prefixes is an empty list.
 * - An empty or failed fetch never replaces a good list: the previous load's list is kept.
 * - Use the connecting address, never `X-Forwarded-For`; IPv4-mapped IPv6 is unmapped first.
 * - Only a held, non-empty list can refute a claim.
 */
import { BlockList, isIP } from 'node:net';
import { defaultFetch, isRecord, type FetchLike } from '../internal.js';
import { matchUserAgent, type Registry, type RegistryAgent } from './registry.js';

/** Amazon embeds the published object in an HTML page with its quotes written as entities. */
function embedded(page: string): { prefixes: unknown[] } | null {
  const text = page
    .replaceAll('&quot;', '"')
    .replaceAll('&#34;', '"')
    .replaceAll('&#x22;', '"')
    .replaceAll('&amp;', '&');
  const at = text.indexOf('"prefixes"');
  const start = at < 0 ? -1 : text.lastIndexOf('{', at);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i += 1;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth += 1;
    else if (c === '}' && --depth === 0) {
      try {
        const doc: unknown = JSON.parse(text.slice(start, i + 1));
        return isRecord(doc) && Array.isArray(doc.prefixes) && doc.prefixes.length > 0
          ? (doc as { prefixes: unknown[] })
          : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** Parse a published range file into CIDR strings. Throws when the body is not a range list. */
export function parsePublishedRanges(body: string): string[] {
  let doc: unknown;
  try {
    doc = JSON.parse(body);
  } catch {
    doc = embedded(body);
    if (!doc) throw new Error('not a published range list');
  }
  if (!isRecord(doc)) throw new Error('not a published range list');
  const cidrs: string[] = [];
  const prefixes = Array.isArray(doc.prefixes) ? doc.prefixes : [];
  for (const p of prefixes) {
    if (!isRecord(p)) continue;
    const s = String(p.ipv4Prefix ?? p.ipv6Prefix ?? '').trim();
    if (!s) continue;
    // A bare address (Amazon lists hosts) is a one-host prefix.
    cidrs.push(s.includes('/') ? s : s.includes(':') ? `${s}/128` : `${s}/32`);
  }
  return cidrs;
}

/** Strip an IPv4-mapped IPv6 prefix (`::ffff:203.0.113.9` → `203.0.113.9`). */
export function unmapIp(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip.trim());
  return mapped?.[1] ?? ip.trim();
}

/** A set of CIDR prefixes. Unparseable entries are dropped; the rest are kept. */
export class IpRanges {
  readonly #list = new BlockList();
  /** The prefixes that parsed. */
  readonly cidrs: readonly string[];

  constructor(cidrs: Iterable<string>) {
    const kept: string[] = [];
    for (const cidr of cidrs) {
      const [net, bits, extra] = cidr.trim().split('/');
      if (net === undefined || bits === undefined || extra !== undefined || !/^\d{1,3}$/.test(bits)) continue;
      const family = isIP(net);
      if (family === 0) continue;
      try {
        this.#list.addSubnet(net, Number(bits), family === 6 ? 'ipv6' : 'ipv4');
        kept.push(cidr.trim());
      } catch {
        // an out-of-range prefix length: skip it
      }
    }
    this.cidrs = kept;
  }

  static parse(body: string): IpRanges {
    return new IpRanges(parsePublishedRanges(body));
  }

  get size(): number {
    return this.cidrs.length;
  }

  /** Whether the address is in the set. IPv4-mapped IPv6 is unmapped first. */
  contains(ip: string): boolean {
    const addr = unmapIp(ip);
    const family = isIP(addr);
    if (family === 0) return false;
    return this.#list.check(addr, family === 6 ? 'ipv6' : 'ipv4');
  }
}

/** Loaded ranges, keyed by agent id. Pass it back as `previous` on the next load. */
export interface RangeState {
  registry: Registry;
  ranges: Map<string, IpRanges>;
}

export interface LoadRangesOptions {
  previous?: RangeState;
  fetch?: FetchLike;
  /** Called for each range file that failed or came back empty. Default: ignore. */
  onError?: (url: string, error: Error) => void;
  /** Per-file timeout. Default 15 000 ms. */
  timeoutMs?: number;
}

/**
 * Fetch every `ip_range_source` in the registry once (several agents share files). A file that
 * fails or comes back empty keeps the previous load's list for each agent that names it. Load at
 * start-up and refresh on a slow timer (hourly or slower); never fetch on the request path.
 */
export async function loadRanges(registry: Registry, options: LoadRangesOptions = {}): Promise<RangeState> {
  const fetchImpl = options.fetch ?? defaultFetch();
  const byUrl = new Map<string, IpRanges | null>();
  const ranges = new Map<string, IpRanges>();
  for (const agent of registry.agents) {
    const url = agent.ip_range_source;
    if (!url) continue;
    if (!byUrl.has(url)) {
      try {
        // Redirects are followed: vendors have moved these files behind 301s.
        const res = await fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(options.timeoutMs ?? 15_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const parsed = IpRanges.parse(await res.text());
        if (parsed.size === 0) throw new Error('empty list');
        byUrl.set(url, parsed);
      } catch (error) {
        options.onError?.(url, error instanceof Error ? error : new Error(String(error)));
        byUrl.set(url, null);
      }
    }
    const list = byUrl.get(url) ?? options.previous?.ranges.get(agent.id);
    if (list) ranges.set(agent.id, list);
  }
  return { registry, ranges };
}

/**
 * - `ip_range`: the address is in the vendor's list (verified).
 * - `refuted`: the vendor publishes a list and the address is not in it (treat as a spoof).
 * - `no-evidence`: no list is held for this agent.
 * - `not-claimed`: the User-Agent names no registry agent.
 */
export type RangeResult = 'ip_range' | 'refuted' | 'no-evidence' | 'not-claimed';

/** Check an address against one agent's held list. */
export function checkAgentIp(state: RangeState, agent: RegistryAgent, ip: string): Exclude<RangeResult, 'not-claimed'> {
  const list = state.ranges.get(agent.id);
  if (!list) return 'no-evidence';
  return list.contains(ip) ? 'ip_range' : 'refuted';
}

/**
 * The claimed agent and the range verdict for one request. `ip` must be the connecting address
 * (TCP peer, or your CDN's own client-IP header), never `X-Forwarded-For`.
 */
export function checkIp(
  state: RangeState,
  userAgent: string | null | undefined,
  ip: string,
): { agent: RegistryAgent | null; result: RangeResult } {
  const agent = matchUserAgent(state.registry, userAgent);
  if (!agent) return { agent: null, result: 'not-claimed' };
  return { agent, result: checkAgentIp(state, agent, ip) };
}
