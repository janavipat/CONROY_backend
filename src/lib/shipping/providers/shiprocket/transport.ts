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

/** The API user can't log in (wrong/missing credentials, user disabled) — not retryable. */
export class ShiprocketAuthError extends Error {}

/** A write was refused because live booking is disabled — not retryable. */
export class ShiprocketWriteBlockedError extends Error {}

/** Creates the Shiprocket order record (no AWB, pickup or label). */
export const CREATE_ORDER_PATH = "/v1/external/orders/create/adhoc";
/** Cancels Shiprocket orders by id (before pickup). */
export const CANCEL_ORDER_PATH = "/v1/external/orders/cancel";

const REQUEST_TIMEOUT_MS = 20_000;
/** Tokens are valid for 10 days (Shiprocket docs); renew a day early. */
const TOKEN_TTL_MS = 9 * 24 * 3_600_000;
/** Renew this long before the token's own expiry claim, when it has one. */
const TOKEN_SAFETY_MS = 60 * 60_000;
/** Read-only calls are retried this many times on 429/5xx/network errors. */
const GET_RETRIES = 2;

/** Expiry from the JWT's exp claim, if present and sane; never throws. */
export function tokenExpiry(token: string, now = Date.now()): number {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { exp?: number };
    if (typeof payload.exp === "number") {
      const exp = payload.exp * 1000 - TOKEN_SAFETY_MS;
      if (exp > now) return Math.min(exp, now + TOKEN_TTL_MS);
      return now; // already (nearly) expired → re-login on next use
    }
  } catch {
    /* not a JWT we can read */
  }
  return now + TOKEN_TTL_MS;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
    // Malformed (non-JSON) reply: keep a bounded excerpt for the error log.
    body = { malformed: true, raw: text.slice(0, 500) };
  }
  const retryAfter = res.headers.get("retry-after");
  if (retryAfter && body && typeof body === "object") (body as Record<string, unknown>).retry_after = Number(retryAfter);
  return { status: res.status, body };
}

async function login(): Promise<string> {
  if (!env.SHIPROCKET_API_EMAIL || !env.SHIPROCKET_API_PASSWORD) {
    throw new ShiprocketAuthError("Shiprocket API user is not configured (SHIPROCKET_API_EMAIL/PASSWORD).");
  }
  const res = await rawFetch({
    method: "POST",
    path: "/v1/external/auth/login",
    body: { email: env.SHIPROCKET_API_EMAIL, password: env.SHIPROCKET_API_PASSWORD },
  });
  const token = (res.body as { token?: string } | null)?.token;
  if (res.status === 429 || res.status >= 500) throw new ShiprocketNetworkError(`Shiprocket login unavailable (HTTP ${res.status}).`);
  if (res.status !== 200 || !token) throw new ShiprocketAuthError(`Shiprocket login failed (HTTP ${res.status}).`);
  cachedToken = { token, expiresAt: tokenExpiry(token) };
  return token;
}

async function authed(req: SrRequest): Promise<SrResponse> {
  const token = cachedToken && cachedToken.expiresAt > Date.now() ? cachedToken.token : await login();
  const first = await rawFetch(req, token);
  if (first.status !== 401) return first;
  // Expired or revoked token: log in once more and retry this request once.
  cachedToken = null;
  return rawFetch(req, await login());
}

/**
 * Live transport. The token is cached per process (serverless cold starts log
 * in again — acceptable at CONROY's volume) and refreshed once on a 401.
 *
 * Only read-only GETs are retried here (429/5xx/network, short backoff that
 * honours Retry-After up to 2 s). Writes are never retried in-call: a write
 * whose reply was lost may have happened, and the booking flow recovers that
 * through findExisting rather than by blindly repeating it.
 */
const liveTransport: SrTransport = async <T>(req: SrRequest): Promise<SrResponse<T>> => {
  // Read-only until booking is explicitly enabled: no write ever reaches the
  // real account by any path — not just the ones bookingBlockedReason guards.
  // (The login is not affected: it goes through rawFetch directly.)
  // The one exception: the order record itself, when order-only creation is
  // enabled (SHIPROCKET_LIVE_ORDER_CREATE_ENABLED) — never the AWB, label,
  // pickup, manifest or a cancel.
  // …and cancelling such an order when the customer cancels it.
  const orderRecordOnly =
    req.method === "POST" && (req.path === CREATE_ORDER_PATH || req.path === CANCEL_ORDER_PATH) && env.shiprocketLiveOrderCreateAllowed;
  if (req.method !== "GET" && !env.shiprocketLiveBookingAllowed && !orderRecordOnly) {
    throw new ShiprocketWriteBlockedError(`${req.method} ${req.path} refused: live Shiprocket booking is disabled (read-only).`);
  }
  const attempts = req.method === "GET" ? GET_RETRIES + 1 : 1;
  for (let i = 1; ; i++) {
    try {
      const res = await authed(req);
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || i >= attempts) return res as SrResponse<T>;
      const after = Number((res.body as { retry_after?: number } | null)?.retry_after);
      await sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 2000) : 300 * i);
    } catch (err) {
      if (!(err instanceof ShiprocketNetworkError) || i >= attempts) throw err;
      await sleep(300 * i);
    }
  }
};

let mock: ShiprocketMock | null = null;
let override: SrTransport | null = null;

/** The in-process fake used when SHIPROCKET_MODE=mock (shared by the tests). */
export function getShiprocketMock(): ShiprocketMock {
  if (!mock) mock = createShiprocketMock();
  return mock;
}

/**
 * The transport for this environment, or null when Shiprocket must not be
 * reached at all. Live is returned only where it is approved (production, or
 * SHIPROCKET_NONPROD_LIVE_APPROVED=true) — Shiprocket has no sandbox, so any
 * live call touches the real account.
 */
export function activeTransport(): SrTransport | null {
  if (override) return override;
  // Production never talks to the fake — not even for reads: simulated
  // tracking or lookups must never reach a real order.
  if (env.SHIPROCKET_MODE === "mock") return env.shiprocketMockBlocked ? null : getShiprocketMock().transport;
  if (env.SHIPROCKET_MODE === "live" && env.shiprocketLiveApproved) return liveTransport;
  return null;
}

/** Test-only: the live transport (to exercise login/expiry/retry over a stubbed fetch). */
export function __liveTransportForTests(): SrTransport {
  if (env.NODE_ENV !== "test") throw new Error("Only available in tests.");
  return liveTransport;
}

/** Test-only: installs a transport regardless of SHIPROCKET_MODE. */
export function __setShiprocketTransportForTests(t: SrTransport | null): void {
  if (env.NODE_ENV !== "test") throw new Error("Only available in tests.");
  override = t;
}

export function __resetShiprocketTokenForTests(): void {
  cachedToken = null;
}
