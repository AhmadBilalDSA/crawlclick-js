/**
 * The app-backend routes CrawlClick's mobile SDKs (iOS, Android, Flutter) talk to. CrawlClick keys
 * are server secrets and never ship in an app, so a mobile app asks ITS OWN backend, and the backend
 * calls CrawlClick with this SDK:
 *
 * - `POST {prefix}/decide`     body = DecideRequest → the decision (`{"filled": false}` or a Fill)
 * - `POST {prefix}/confirm`    body `{"decision_id"}` → `{"outcome": ReceiptOutcome}`
 * - `POST {prefix}/conversion` body `{"click_id"}`   → `{"status": ConversionStatus}`
 *
 * Framework-neutral: `handle` takes a WHATWG `Request` and returns a `Response`, or `null` when the
 * path is not one of these routes. Put your own authentication in front of it.
 *
 * By default `confirm` only accepts decision ids this backend handed out (kept for 15 minutes in a
 * `DecisionStore`), so a client cannot confirm placements it was never given. With more than one
 * backend instance, supply a shared store.
 */
import { CrawlClickApiError } from './errors.js';
import { isClickId, type ConversionsClient } from './conversions.js';
import { isRecord, systemClock, type Clock } from './internal.js';
import type { DecideRequest, Fill, PartnerClient } from './partner.js';

/** Where issued decisions are remembered until they expire. */
export interface DecisionStore {
  put(fill: Fill): Promise<void> | void;
  get(decisionId: string): Promise<Fill | undefined> | Fill | undefined;
}

/** An in-process store that forgets each decision at its `expires_at`. */
export class MemoryDecisionStore implements DecisionStore {
  readonly #fills = new Map<string, Fill>();
  constructor(readonly clock: Clock = systemClock) {}
  put(fill: Fill): void {
    this.#sweep();
    this.#fills.set(fill.decision_id, fill);
  }
  get(decisionId: string): Fill | undefined {
    this.#sweep();
    return this.#fills.get(decisionId);
  }
  #sweep(): void {
    const nowS = this.clock.now() / 1000;
    for (const [id, fill] of this.#fills) if (fill.expires_at <= nowS) this.#fills.delete(id);
  }
}

export interface AppBackendOptions {
  partner?: PartnerClient;
  conversions?: ConversionsClient;
  /** Default `/crawlclick`. */
  prefix?: string;
  store?: DecisionStore;
  /** Default true: refuse to confirm a decision id this backend did not issue. */
  requireKnownDecision?: boolean;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

const bad = (error: string) => json(400, { error, code: 'bad_request' });

async function readBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Keep only the four documented fields, refusing a known field of the wrong type. */
function decideRequest(body: unknown): DecideRequest | null {
  if (!isRecord(body)) return null;
  const out: DecideRequest = {};
  if (body.query !== undefined) {
    if (typeof body.query !== 'string') return null;
    out.query = body.query;
  }
  if (body.topics !== undefined) {
    if (!Array.isArray(body.topics) || !body.topics.every((t) => typeof t === 'string')) return null;
    out.topics = body.topics as string[];
  }
  if (body.url !== undefined) {
    if (typeof body.url !== 'string') return null;
    out.url = body.url;
  }
  if (body.safe !== undefined) {
    if (typeof body.safe !== 'boolean') return null;
    out.safe = body.safe;
  }
  return out;
}

export function createAppBackend(options: AppBackendOptions) {
  const prefix = (options.prefix ?? '/crawlclick').replace(/\/+$/, '');
  const store = options.store ?? new MemoryDecisionStore();
  const requireKnown = options.requireKnownDecision ?? true;

  async function handle(request: Request): Promise<Response | null> {
    const path = new URL(request.url).pathname.replace(/\/+$/, '');
    const route = path.startsWith(`${prefix}/`) ? path.slice(prefix.length + 1) : null;
    if (route !== 'decide' && route !== 'confirm' && route !== 'conversion') return null;
    if (request.method !== 'POST') return json(405, { error: 'use POST', code: 'method_not_allowed' });
    const body = await readBody(request);

    if (route === 'decide') {
      if (!options.partner) return null;
      const req = decideRequest(body);
      if (!req) return bad('expected {"query"?, "topics"?, "url"?, "safe"?}');
      const fill = await options.partner.decide(req);
      if (!fill) return json(200, { filled: false });
      await store.put(fill);
      return json(200, fill);
    }

    if (route === 'confirm') {
      if (!options.partner) return null;
      if (!isRecord(body) || typeof body.decision_id !== 'string' || !body.decision_id) {
        return bad('expected {"decision_id": "…"}');
      }
      const known = await store.get(body.decision_id);
      if (!known && requireKnown) return json(404, { error: 'unknown decision', code: 'unknown_decision' });
      // Without a stored fill, assume the full 15-minute life; the service answers 410 once expired.
      const fill = known ?? { decision_id: body.decision_id, expires_at: Math.floor(Date.now() / 1000) + 900 };
      if (known) options.partner.logShown(known);
      const outcome = await options.partner.confirm(fill);
      return json(200, { outcome });
    }

    if (!options.conversions) return null;
    if (!isRecord(body) || !isClickId(body.click_id)) return bad('expected {"click_id": "<32 hex>"}');
    try {
      const status = await options.conversions.report(body.click_id.trim());
      return json(200, { status });
    } catch (error) {
      const code = error instanceof CrawlClickApiError ? error.code : undefined;
      return json(502, { error: 'conversion not delivered', code: code ?? 'upstream' });
    }
  }

  return { handle, store };
}
