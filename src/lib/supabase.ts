import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { env } from "../config/env.js";

/**
 * Admin client — uses the service-role key and BYPASSES Row Level Security.
 * Server-side only. This is the gatekeeper for writes (orders, contacts, …).
 *
 * Declared with `let` so the test suite can swap in an in-memory client
 * (ES module exports are live bindings, so every importer sees the swap).
 * Nothing in the application reassigns it.
 */
export let supabaseAdmin: SupabaseClient = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

/**
 * Anonymous client — uses the public anon key and RESPECTS RLS. Used for
 * auth flows (sign-up / sign-in) where we act on behalf of the end user.
 */
export let supabaseAnon: SupabaseClient = createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

/** Test-only hook: replaces both clients. Refuses to run outside NODE_ENV=test. */
export function __setSupabaseClientsForTests(admin: unknown, anon: unknown = admin): void {
  if (env.NODE_ENV !== "test") throw new Error("__setSupabaseClientsForTests is only available in tests.");
  supabaseAdmin = admin as SupabaseClient;
  supabaseAnon = anon as SupabaseClient;
}
