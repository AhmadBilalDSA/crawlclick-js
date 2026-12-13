// A server that tells each request which AI agent it claims to be and whether that claim verifies,
// by published IP range and by Web Bot Auth signature. Loads once, refreshes hourly, keeps the last
// good lists when a vendor is down. Run: node examples/verify-crawlers.ts, then curl -A GPTBot localhost:8080
import { createServer } from 'node:http';
import {
  checkIp,
  loadAllKeyDirectories,
  loadRanges,
  loadRegistry,
  verifyWebBotAuth,
  type KeyStore,
  type RangeState,
} from '@crawlclick/sdk';

const onError = (url: string, error: Error) => console.error(`refresh ${url}: ${error.message}`);
let ranges: RangeState;
let keys: KeyStore;

async function refresh(): Promise<void> {
  const registry = await loadRegistry();
  ranges = await loadRanges(registry, { previous: ranges, onError });
  keys = await loadAllKeyDirectories(registry, { previous: keys, onError });
}
await refresh();
setInterval(() => refresh().catch((e) => console.error('refresh failed, keeping the last load', e)), 3_600_000);

createServer((req, res) => {
  // Use the connecting address. Behind a CDN, use the CDN's own client-IP header, never X-Forwarded-For.
  const ip = req.socket.remoteAddress ?? '';
  const range = checkIp(ranges, req.headers['user-agent'], ip);
  const signature = verifyWebBotAuth(ranges.registry, keys, {
    method: req.method,
    path: (req.url ?? '/').split('?')[0],
    headers: req.headers,
  });
  res.setHeader('content-type', 'application/json');
  res.end(
    JSON.stringify({
      claimed: range.agent?.id ?? signature.agent?.id ?? null,
      ip_range: range.result,
      signature: signature.outcome,
      reason: signature.reason,
    }) + '\n',
  );
}).listen(8080);
