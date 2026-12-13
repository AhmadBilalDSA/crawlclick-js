import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Clock, FetchLike } from '../src/index.js';
import { parseRegistry, type Registry } from '../src/verify/registry.js';

export interface Call {
  url: string;
  init: RequestInit | undefined;
}

export type Scripted = Response | Error | ((url: string, init?: RequestInit) => Response | Error);

/** A fetch that answers from a script, in order, and records every call. */
export function scriptedFetch(script: Scripted[]): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const queue = [...script];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    let next = queue.shift();
    if (next === undefined) throw new Error(`unexpected fetch ${url}`);
    if (typeof next === 'function') next = next(url, init);
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetch, calls };
}

/** A fetch that routes by URL. */
export function routedFetch(routes: Record<string, () => Response | Error>): { fetch: FetchLike; calls: string[] } {
  const calls: string[] = [];
  const fetch: FetchLike = async (url) => {
    calls.push(url);
    const route = routes[url];
    if (!route) throw new Error(`no route for ${url}`);
    const result = route();
    if (result instanceof Error) throw result;
    return result;
  };
  return { fetch, calls };
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export function text(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers });
}

/** A clock whose `sleep` advances time instantly and records each wait. */
export function fakeClock(startMs: number): Clock & { sleeps: number[]; t: number } {
  const clock = {
    t: startMs,
    sleeps: [] as number[],
    now: () => clock.t,
    sleep: async (ms: number) => {
      clock.sleeps.push(ms);
      clock.t += ms;
    },
  };
  return clock;
}

export function bodyOf(call: Call | undefined): unknown {
  return JSON.parse(String(call?.init?.body));
}

export function headersOf(call: Call | undefined): Record<string, string> {
  return (call?.init?.headers ?? {}) as Record<string, string>;
}

const fixtures = fileURLToPath(new URL('../../test/fixtures/', import.meta.url));

/** The real crawlers.json as published on docs.crawlclick.com, copied as a fixture. */
export function registryFixture(): Registry {
  return parseRegistry(JSON.parse(readFileSync(`${fixtures}crawlers.json`, 'utf8')));
}
