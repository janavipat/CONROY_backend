import { supabaseAdmin } from "../src/lib/supabase.js";
import { generateOtp, saveOtp, checkOtp } from "../src/lib/otpStore.js";

/**
 * The OTP store, exercised directly against the database.
 *
 * This is the half that used to live in process memory, where a code saved by
 * one serverless instance could not be verified by another. Calling the store
 * functions rather than the API means no WhatsApp message is sent and no real
 * account is touched — the phone below is outside any issued range and every
 * row it creates is removed at the end.
 *
 * Requires supabase/otp-and-rate-limits.sql.
 */

const PHONE = "+919000000951";
const OTHER = "+919000000952";

let passed = 0;
let failed = 0;

function check(name: string, actual: unknown, expected: unknown, detail = "") {
  if (actual === expected) {
    passed++;
    console.log(`  PASS  ${name} → ${String(actual)}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name} → expected ${String(expected)}, got ${String(actual)}  ${detail}`);
  }
}

try {
  const probe = await supabaseAdmin.from("otp_codes").select("phone").limit(1);
  if (probe.error) {
    console.log("MIGRATION NOT APPLIED — run supabase/otp-and-rate-limits.sql first.");
    process.exitCode = 1;
    throw new Error("migration missing");
  }

  console.log("1. A code survives being stored and read back");
  {
    const code = generateOtp();
    check("code is six digits", /^[0-9]{6}$/.test(code), true);
    await saveOtp(PHONE, code);

    // The row another instance would read — proving it is not process memory.
    const { data } = await supabaseAdmin
      .from("otp_codes")
      .select("code_hash")
      .eq("phone", PHONE)
      .maybeSingle();
    const stored = (data as { code_hash: string } | null)?.code_hash ?? "";
    check("persisted", Boolean(stored), true);
    check("not stored in the clear", stored.includes(code), false);

    check("correct code accepted", (await checkOtp(PHONE, code)).ok, true);
  }

  console.log("\n2. A code is single use");
  {
    const code = generateOtp();
    await saveOtp(PHONE, code);
    check("first use", (await checkOtp(PHONE, code)).ok, true);
    const second = await checkOtp(PHONE, code);
    check("second use refused", second.ok, false);
    check("reason names expiry/absence", second.reason?.includes("No code was requested") ?? false, true);
  }

  console.log("\n3. A wrong code is refused and counted");
  {
    const code = generateOtp();
    const wrong = code === "111111" ? "222222" : "111111";
    await saveOtp(PHONE, code);

    const bad = await checkOtp(PHONE, wrong);
    check("refused", bad.ok, false);
    check("reason is 'Invalid code.'", bad.reason, "Invalid code.");

    const { data } = await supabaseAdmin
      .from("otp_codes")
      .select("attempts")
      .eq("phone", PHONE)
      .maybeSingle();
    check("attempt recorded", (data as { attempts: number } | null)?.attempts, 1);

    // The real code still works while attempts remain.
    check("correct code still accepted", (await checkOtp(PHONE, code)).ok, true);
  }

  console.log("\n4. Guessing is capped");
  {
    const code = generateOtp();
    const wrong = code === "111111" ? "222222" : "111111";
    await saveOtp(PHONE, code);
    for (let i = 0; i < 5; i++) await checkOtp(PHONE, wrong);

    const blocked = await checkOtp(PHONE, code);
    check("correct code refused after 5 wrong", blocked.ok, false);
    check("reason names attempts", blocked.reason?.includes("Too many incorrect attempts") ?? false, true);
  }

  console.log("\n5. An expired code is refused");
  {
    const code = generateOtp();
    await saveOtp(PHONE, code);
    await supabaseAdmin
      .from("otp_codes")
      .update({ expires_at: new Date(Date.now() - 1000).toISOString() })
      .eq("phone", PHONE);

    const stale = await checkOtp(PHONE, code);
    check("refused", stale.ok, false);
    check("reason names expiry", stale.reason?.includes("expired") ?? false, true);
  }

  console.log("\n6. Codes do not leak between numbers");
  {
    const mine = generateOtp();
    const theirs = mine === "111111" ? "222222" : "111111";
    await saveOtp(PHONE, mine);
    await saveOtp(OTHER, theirs);

    check("other number's code refused", (await checkOtp(PHONE, theirs)).ok, false);
    check("own code accepted", (await checkOtp(PHONE, mine)).ok, true);
    check("other number unaffected", (await checkOtp(OTHER, theirs)).ok, true);
  }

  console.log("\n7. Requesting again replaces the previous code");
  {
    const first = generateOtp();
    await saveOtp(PHONE, first);
    const second = first === "111111" ? "222222" : "111111";
    await saveOtp(PHONE, second);

    check("superseded code refused", (await checkOtp(PHONE, first)).ok, false);
    await saveOtp(PHONE, second);
    check("latest code accepted", (await checkOtp(PHONE, second)).ok, true);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
} finally {
  await supabaseAdmin.from("otp_codes").delete().in("phone", [PHONE, OTHER]);
  const { count } = await supabaseAdmin
    .from("otp_codes")
    .select("*", { count: "exact", head: true })
    .in("phone", [PHONE, OTHER]);
  console.log(`\ncleanup: test codes removed, ${count ?? 0} left`);
}
