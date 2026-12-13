// Reproduce the console's publisher integration check from your machine.
// Run: node examples/check-integration.ts www.example.com /
import { integrationCheck } from '@crawlclick/sdk';

const result = await integrationCheck(process.argv[2] ?? 'www.example.com', { path: process.argv[3] ?? '/' });
console.log(JSON.stringify(result, null, 2));
process.exitCode = result.ready ? 0 : 1;
