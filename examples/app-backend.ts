// The backend your mobile app talks to. CrawlClick keys stay here, never in the app.
// Routes: POST /crawlclick/decide, /crawlclick/confirm, /crawlclick/conversion.
// Run: node --env-file=.env examples/app-backend.ts
import { createServer } from 'node:http';
import { ConversionsClient, PartnerClient, createAppBackend, jsonlServeLog } from '@crawlclick/sdk';

const backend = createAppBackend({
  partner: PartnerClient.fromEnv({ onServeLog: jsonlServeLog() }),
  conversions: process.env.CRAWLCLICK_CONVERSION_KEY ? ConversionsClient.fromEnv() : undefined,
});

createServer(async (req, res) => {
  // Authenticate your own app's user here before handling CrawlClick routes.
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const request = new Request(new URL(req.url ?? '/', 'http://localhost'), {
    method: req.method,
    headers: { 'content-type': 'application/json' },
    body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks),
  });
  const response = (await backend.handle(request)) ?? new Response('not found', { status: 404 });
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(8787);
