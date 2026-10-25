import { env } from "../../../../config/env.js";
import { createShiprocketMock, type ShiprocketMock } from "./mock.js";

/**
 * How the Shiprocket provider reaches the API. Three implementations:
 *   live — HTTPS to SHIPROCKET_API_URL with a cached login token
 *   mock — an in-process fake of the endpoints used (SHIPROCKET_MODE=mock)
 *   test — anything a test installs with __setShiprocketTransportForTests
 */

export interface SrRequest {
  method: "GET" | "POST" | "PATCH";
  path: string;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
}

export interface SrResponse<T = unknown> {
  status: number;
  body: T;
}

export type SrTransport = <T = unknown>(req: SrRequest) => Promise<SrResponse<T>>;

/** Network-level failure (timeout, DNS, reset) — always retryable. */
export class ShiprocketNetworkError extends Error {}

const REQUEST_TIMEOUT_MS = 20_000;
/** Tokens are valid for 10 days (Shiprocket docs); renew a day early. */
const TOKEN_TTL_MS = 9 * 24 * 3_600_000;

let cachedToken: { token: string; expiresAt: number } | null = null;

async function rawFetch(req: SrRequest, token?: string): Promise<SrResponse> {
  const url = new URL(req.path, env.SHIPROCKET_API_URL);
  for (const [k, v] of Object.entries(req.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
  let res: Response;
  try {
    res = await fetch(url.toString(), {
      method: req.method,
      headers: {
        Accept: "application/json",
        ...(req.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new ShiprocketNetworkError(err instanceof Error ? err.message : String(err));
  }
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text.slice(0, 500) };
  }
  return { status: res.status, body };
}

async function login(): Promise<string> {
  if (!env.SHIPROCKET_API_EMAIL || !env.SHIPROCKET_API_PASSWORD) {
    throw new Error("Shiprocket API user is not configured (SHIPROCKET_API_EMAIL/PASSWORD).");
  }
  const res = await rawFetch({
    method: "POST",
    path: "/v1/external/auth/login",
    body: { email: env.SHIPROCKET_API_EMAIL, password: env.SHIPROCKET_API_PASSWORD },
  });
  const token = (res.body as { token?: string } | null)?.token;
  if (res.status !== 200 || !token) throw new Error(`Shiprocket login failed (HTTP ${res.status}).`);
  cachedToken = { token, expiresAt: Date.now() + TOKEN_TTL_MS };
  return token;
}

/**
 * Live transport. The token is cached per process (serverless cold starts log
 * in again — acceptable at CONROY's volume) and refreshed once on a 401.
 */
const liveTransport: SrTransport = async <T>(req: SrRequest): Promise<SrResponse<T>> => {
  const token = cachedToken && cachedToken.expiresAt > Date.now() ? cachedToken.token : await login();
  const first = await rawFetch(req, token);
  if (first.status !== 401) return first as SrResponse<T>;
  cachedToken = null;
  return (await rawFetch(req, await login())) as SrResponse<T>;
};

let mock: ShiprocketMock | null = null;
let override: SrTransport | null = null;

/** The in-process fake used when SHIPROCKET_MODE=mock (shared by the tests). */
export function getShiprocketMock(): ShiprocketMock {
  if (!mock) mock = createShiprocketMock();
  return mock;
}

export function activeTransport(): SrTransport | null {
  if (override) return override;
  if (env.SHIPROCKET_MODE === "mock") return getShiprocketMock().transport;
  if (env.SHIPROCKET_MODE === "live") return liveTransport;
  return null;
}

/** Test-only: installs a transport regardless of SHIPROCKET_MODE. */
export function __setShiprocketTransportForTests(t: SrTransport | null): void {
  if (env.NODE_ENV !== "test") throw new Error("Only available in tests.");
  override = t;
}

export function __resetShiprocketTokenForTests(): void {
  cachedToken = null;
}
