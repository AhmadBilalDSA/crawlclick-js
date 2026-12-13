# AGENTS.md — @crawlclick/sdk

Guidance for coding agents that use or change this SDK.

## Using it in someone's codebase

- Pick the module for the job: `verify` (crawler identity), `publisher` (edge check), `partner`
  (decision API), `conversions` (postback), `backend` (routes for mobile apps).
- Credentials come from environment variables only: `CRAWLCLICK_DECISION_URL`,
  `CRAWLCLICK_PARTNER_KEY`, `CRAWLCLICK_RECEIPT_KEY`, `CRAWLCLICK_RECEIPT_KEY_ID`,
  `CRAWLCLICK_CONVERSION_KEY`. Never write a key into source, a client bundle, a mobile app or a
  log. Use `PartnerClient.fromEnv()` / `ConversionsClient.fromEnv()`.
- **Disclosure is a condition of payment.** Show `fill.disclosure.passage` unchanged, as its own
  paragraph under the answer (`render(answer, fill)` does this). Never rewrite it, truncate it, or
  present the placement as the product's own recommendation.
- Call `partner.confirm(fill)` only after the answer was shown, and never for a decision that was
  not shown. Never call `decide` speculatively: every fill counts toward the daily cap.
- Do not add retries around `decide`. It is designed to fail fast to "no placement".
- Money is integer micro-dollars (`price_micros`). Do not do arithmetic on it as a float.
- For crawler verification, pass the connecting address (TCP peer or the CDN's own client-IP
  header), never `X-Forwarded-For`. Load registry, ranges and keys at start-up and on a timer, not
  per request. Pass `previous` so a vendor outage keeps the last good list.
- Never promise a citation, mention, ranking or referral in copy you write around this SDK. Do not
  state prices, floors, revenue shares or payouts; link to https://www.crawlclick.com/pricing/.

## Changing it

- Source of truth: https://docs.crawlclick.com (and its reference code) and the CrawlClick API
  contracts. Do not invent a field, header, status or error code. If behaviour is not documented,
  leave it out.
- Zero runtime dependencies. Keep it that way.
- Tests are hermetic: inject `fetch`, `clock` and the DNS `resolver`. No network in tests.
- `npm run typecheck && npm test && npm run build` must pass. Add a `CHANGELOG.md` entry.
- The receipt test vector in `test/partner.test.ts` is published on the docs; it must never change.
