/**
 * Network guard for tests. Replaces global fetch: loopback requests (the app
 * under test) pass through; registered hosts go to in-test handlers; anything
 * else FAILS the test — so no test can ever reach Razorpay, Delhivery,
 * Shiprocket, Supabase, Meta or anything real.
 */

export interface StubRequest {
  method: string;
  url: URL;
  headers: Headers;
  body: string;
}

type Handler = (req: StubRequest) => Response | Promise<Response>;

const realFetch = globalThis.fetch.bind(globalThis);
const handlers = new Map<string, Handler>();
export const outbound: StubRequest[] = [];
export const blocked: string[] = [];

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return realFetch(input, init);
  const handler = handlers.get(url.host);
  if (!handler) {
    blocked.push(url.href);
    throw new Error(`Blocked network call in tests: ${url.href}`);
  }
  const req: StubRequest = {
    method: (init?.method ?? "GET").toUpperCase(),
    url,
    headers: new Headers(init?.headers),
    body: typeof init?.body === "string" ? init.body : init?.body ? String(init.body) : "",
  };
  outbound.push(req);
  return handler(req);
}) as typeof fetch;

export function stubHost(host: string, handler: Handler): void {
  handlers.set(host, handler);
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export function resetNet(): void {
  outbound.length = 0;
  blocked.length = 0;
}
