/**
 * @crawlclick/sdk — CrawlClick's integration SDK for Node.js 22+. Zero runtime dependencies.
 *
 * - `partner`: the decision API for chat apps and agent/search/data APIs (decide, disclose, confirm).
 * - `conversions`: the advertiser conversion postback for CrawlClick Earn clicks (`cc_click`).
 * - `verify`: AI crawler verification: registry, published IP ranges, reverse DNS, Web Bot Auth.
 * - `publisher`: the publisher edge integration check.
 * - `backend`: the app-backend routes the CrawlClick mobile SDKs call.
 */
export * from './errors.js';
export * from './base64url.js';
export type { Clock, FetchLike } from './internal.js';
export { systemClock } from './internal.js';
export * from './partner.js';
export * from './conversions.js';
export * from './publisher.js';
export * from './backend.js';
export * from './verify/index.js';

export const SDK_VERSION = '0.1.0';
