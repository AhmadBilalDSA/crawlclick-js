// An advertiser landing page that keeps `cc_click` and reports the conversion from the server.
// Run: CRAWLCLICK_CONVERSION_KEY=cck_… node examples/conversion-postback.ts, then open
// http://localhost:3000/?cc_click=3f9a0c4e1b7d42a8966e05c3d1f8ab27 and POST /orders.
import { createServer } from 'node:http';
import { CLICK_PARAM, ConversionsClient, captureClickId, isClickId } from '@crawlclick/sdk';

const conversions = ConversionsClient.fromEnv();
const COOKIE = 'cc_click';

function cookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const click = captureClickId(url);
  if (click) {
    // A first-party, HttpOnly cookie for as long as your attribution window (30 days here).
    res.setHeader('set-cookie', `${COOKIE}=${click}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000`);
  }
  if (req.method === 'POST' && url.pathname === '/orders') {
    // ... create the order ...
    const stored = cookie(req.headers.cookie, COOKIE);
    if (isClickId(stored)) {
      // In production, send this from a job queue so a slow call never delays the customer.
      conversions
        .report(stored)
        .then((status) => console.log('crawlclick conversion', status))
        .catch((error) => console.error('crawlclick conversion failed', error));
      res.setHeader('set-cookie', `${COOKIE}=; Path=/; Max-Age=0`);
    }
    res.writeHead(201, { 'content-type': 'application/json' }).end('{"ok":true}');
    return;
  }
  res.writeHead(200, { 'content-type': 'text/plain' }).end(`landing page; ${CLICK_PARAM} kept: ${Boolean(click)}\n`);
}).listen(3000);
