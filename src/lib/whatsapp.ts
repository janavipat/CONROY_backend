import { env } from "../config/env.js";
import { ApiError } from "../middleware/errors.js";
import { supabaseAdmin } from "./supabase.js";

/**
 * The recipient for Meta. Validated as full E.164 ("+" and country code), so
 * a number without its country code is refused rather than guessed. Sent as
 * digits WITHOUT the "+": the format production has always used, and the one
 * Meta delivered (5 Dec 2026: 9/9 authentication messages delivered).
 */
export function whatsappRecipient(toE164: string): string {
  const compact = toE164.replace(/[\s()-]/g, "");
  if (!/^\+[1-9][0-9]{7,14}$/.test(compact)) {
    throw new ApiError(400, "Enter the mobile number with its country code.");
  }
  return compact.slice(1);
}

/** Last 4 digits only — enough to match a delivery report, never the full number. */
export function maskedRecipient(toE164: string): string {
  return `…${toE164.replace(/\D/g, "").slice(-4)}`;
}

/**
 * Records an accepted send (whatsapp-delivery.sql), so the delivery-status
 * webhook can attach "delivered" / "failed" + Meta's error to it. Accepted is
 * NOT delivered: Meta reports delivery later, asynchronously. Best-effort.
 */
export async function recordWhatsappSend(wamid: string, kind: "otp" | "notification", toE164: string, template: string): Promise<void> {
  if (!wamid) return;
  const { error } = await supabaseAdmin.from("whatsapp_message_status").upsert(
    { wamid, kind, template, recipient: maskedRecipient(toE164), status: "accepted", updated_at: new Date().toISOString() },
    { onConflict: "wamid", ignoreDuplicates: true },
  );
  if (error) console.warn("WhatsApp send not recorded (run whatsapp-delivery.sql):", error.message);
}

/**
 * True once the WhatsApp Cloud API is configured: an access token, the sender's
 * phone-number ID, and the name of an approved template.
 *
 * OTP is sent from YOUR WhatsApp Business number (no SMS, so no India DLT is
 * required). Free for up to 1,000 conversations/month on Meta's Cloud API.
 */
export const whatsappConfigured = Boolean(
  env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID && env.WHATSAPP_TEMPLATE_NAME,
);

/**
 * True once a template message can be sent at all — i.e. a token and a sender.
 * Unlike `whatsappConfigured` this does NOT require the OTP template name, so
 * the order/refund notifications work on a deployment that never enabled
 * WhatsApp OTP.
 */
export const whatsappSenderConfigured = Boolean(
  env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID,
);

const GRAPH_VERSION = "v21.0";

/** Network attempts before giving up (Graph API occasionally resets TLS). */
const MAX_ATTEMPTS = 3;
const TIMEOUT_MS = 15_000;

/**
 * POSTs JSON to the Graph API, retrying transient network failures (DNS/TLS
 * resets, timeouts) with a short backoff. Only connection-level errors are
 * retried — an HTTP response (even 4xx) is returned to the caller as-is, since
 * those are deterministic and retrying would just resend.
 */
async function graphPost(url: string, body: unknown): Promise<Response> {
  let lastErr: unknown;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      lastErr = err;
      const code = (err as { cause?: { code?: string } })?.cause?.code ?? (err as Error)?.name;
      console.warn(`WhatsApp send attempt ${attempt}/${MAX_ATTEMPTS} failed: ${code}`);
      if (attempt < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 400 * attempt));
      }
    }
  }

  const cause = (lastErr as { cause?: { code?: string } })?.cause?.code ?? "network error";
  throw new ApiError(
    503,
    `Couldn't reach WhatsApp right now (${cause}). Please try again in a moment.`,
  );
}

/**
 * Sends any approved WhatsApp template to one recipient.
 *
 * This is the single place a template message leaves the server: OTP
 * (authentication category) and the order/refund lifecycle notifications
 * (utility category) both funnel through here, so retry behaviour, error
 * decoding and the Graph version are defined once.
 *
 * @param toE164     recipient in E.164 (e.g. +919876543210)
 * @param name       the approved template's name
 * @param lang       its language code (e.g. "en", "en_US") — must match Meta exactly
 * @param bodyParams the {{1}}, {{2}}, … substitutions, in order
 * @param extra      extra template components (e.g. a button) appended after the body
 * @returns the WhatsApp message id
 */
export async function sendWhatsappTemplate(
  toE164: string,
  name: string,
  lang: string,
  bodyParams: string[] = [],
  extra: Array<Record<string, unknown>> = [],
): Promise<string> {
  const to = whatsappRecipient(toE164);
  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`;

  const components: Array<Record<string, unknown>> = [];
  if (bodyParams.length > 0) {
    components.push({
      type: "body",
      parameters: bodyParams.map((text) => ({ type: "text", text })),
    });
  }
  components.push(...extra);

  const res = await graphPost(url, {
    messaging_product: "whatsapp",
    to,
    type: "template",
    template: {
      name,
      language: { code: lang },
      // Meta rejects an empty `components` array on a template that takes no
      // variables, so omit the key entirely in that case.
      ...(components.length > 0 ? { components } : {}),
    },
  });

  const payload = (await res.json().catch(() => ({}))) as {
    messages?: Array<{ id?: string }>;
    error?: { message?: string; code?: number; error_data?: { details?: string } };
  };

  // One line per send with Meta's verdict. "accepted" is not "delivered" —
  // Meta reports delivery later — but a rejection here is final and was
  // previously never logged. Recipient masked; no token, no message content.
  const masked = `…${to.replace(/\D/g, "").slice(-4)}`;
  if (res.ok) {
    console.log(`whatsapp template=${name} to=${masked} meta=accepted http=${res.status} id=${payload.messages?.[0]?.id ?? "-"}`);
  } else {
    console.warn(
      `whatsapp template=${name} to=${masked} meta=rejected http=${res.status} code=${payload.error?.code ?? "-"} ` +
        `message=${JSON.stringify(payload.error?.error_data?.details ?? payload.error?.message ?? "")}`,
    );
  }

  if (!res.ok) {
    const detail =
      payload.error?.error_data?.details ??
      payload.error?.message ??
      `WhatsApp request failed (HTTP ${res.status})`;
    const waCode = payload.error?.code ? ` [WA ${payload.error.code}]` : "";
    throw new ApiError(502, `${detail}${waCode}`);
  }

  return payload.messages?.[0]?.id ?? "";
}

/**
 * Sends an OTP through a WhatsApp "authentication" template. The code is passed
 * to the template body and (unless disabled) to its copy-code button — the
 * structure Meta requires for authentication-category templates.
 *
 * @param toE164 recipient in E.164 (e.g. +919876543210)
 * @param code   the one-time code
 * @returns the WhatsApp message id
 */
export async function sendWhatsappOtp(toE164: string, code: string): Promise<string> {
  // Authentication templates include a copy-code / one-tap button that also
  // receives the code. Disable with WHATSAPP_OTP_BUTTON=false if your template
  // has no button (a plain utility template).
  const extra =
    env.WHATSAPP_OTP_BUTTON !== "false"
      ? [
          {
            type: "button",
            sub_type: "url",
            index: "0",
            parameters: [{ type: "text", text: code }],
          },
        ]
      : [];

  const wamid = await sendWhatsappTemplate(
    toE164,
    env.WHATSAPP_TEMPLATE_NAME,
    env.WHATSAPP_TEMPLATE_LANG,
    [code],
    extra,
  );
  await recordWhatsappSend(wamid, "otp", toE164, env.WHATSAPP_TEMPLATE_NAME);
  return wamid;
}
