import "./helpers/env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { claimableFilter } from "../src/services/shipping/createShipment.js";

/**
 * The booking-claim query, built by the REAL supabase-js client (not the
 * in-memory fake): asserts the exact PostgREST request it sends. The fetch
 * is captured locally; nothing leaves the process.
 */

test("claimBooking's PostgREST request: quoted timestamp inside or=(...)", async () => {
  const cap: { req?: { url: string; method: string; body: string } } = {};
  const client = createClient("https://local.invalid", "anon", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: (async (url: string, init?: RequestInit) => {
        cap.req = { url: String(url), method: String(init?.method), body: String(init?.body ?? "") };
        return new Response("null", { status: 200, headers: { "Content-Type": "application/json" } });
      }) as typeof fetch,
    },
  });

  const stale = "2026-10-25T10:15:30.123Z";
  await client
    .from("shipments")
    .update({ stage: "booking", booking_started_at: "2026-10-25T10:20:30.123Z", provider: "shiprocket" })
    .eq("id", "abc")
    .or(claimableFilter(stale))
    .select("id")
    .maybeSingle();

  assert.ok(cap.req, "request captured");
  const url = new URL(cap.req.url);
  assert.equal(cap.req.method, "PATCH");
  assert.equal(url.pathname, "/rest/v1/shipments");
  assert.equal(url.searchParams.get("id"), "eq.abc");
  assert.equal(
    url.searchParams.get("or"),
    `(stage.is.null,stage.neq.booking,booking_started_at.lt."${stale}")`,
    "timestamp quoted: PostgREST treats ':' and '.' as reserved inside or=()",
  );
});
