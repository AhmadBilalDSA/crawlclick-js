// One complete partner turn: decide, show the answer with its disclosure, log, confirm.
// Run: node --env-file=.env examples/partner-answer.ts "best crm for a two-person startup"
// Needs CRAWLCLICK_DECISION_URL, CRAWLCLICK_PARTNER_KEY, CRAWLCLICK_RECEIPT_KEY, CRAWLCLICK_RECEIPT_KEY_ID.
import { PartnerClient, jsonlServeLog, render } from '@crawlclick/sdk';

const partner = PartnerClient.fromEnv({ onServeLog: jsonlServeLog('crawlclick-serves.jsonl') });

const question = process.argv[2] ?? 'best crm for a two-person startup';
const answer = 'For two people, pick a CRM with a free tier and a shared inbox.'; // your own answer

const fill = await partner.decide({ query: question, topics: ['crm'], safe: true });
console.log(render(answer, fill)); // where your product shows the answer, disclosure included
if (fill) {
  partner.logShown(fill);
  // Confirm only after the answer has gone out, and only for what you showed.
  console.error('receipt:', await partner.confirm(fill));
}
