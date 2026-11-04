// lib/smsService.js
// SMS notifications via Termii (supports Ghana + Nigeria).
// Termii is a leading African SMS gateway — works for both GH and NG numbers.
//
// Required env vars:
//   TERMII_API_KEY   — from https://termii.com
//   TERMII_SENDER_ID — your approved sender ID e.g. "SmileBaba" (max 11 chars)
//
// Fallback: if TERMII_API_KEY is not set, SMS is logged to console only
// so the app never crashes due to missing SMS config.

import { normalizePhone } from "./phone.js";

const TERMII_URL = "https://api.ng.termii.com/api/sms/send";
const SENDER_ID = process.env.TERMII_SENDER_ID || "SmileBaba";

// One normaliser for the whole backend (lib/phone.js) — handles spaces,
// dashes, 00-prefix and "+233 0…" mistakes the old regexes missed.
function toE164(phone) {
  return normalizePhone(phone);
}

/**
 * Send an SMS via Termii.
 * @param {string} to   — recipient phone number (any format)
 * @param {string} body — message text (max 160 chars for single SMS)
 * @returns {Promise<void>}
 */
export async function sendSMS(to, body) {
  const apiKey = process.env.TERMII_API_KEY;

  if (!apiKey) {
    // No SMS key configured — log and skip (never crash the app)
    // Never log message bodies (they can hold OTP codes) or full numbers
    console.log(`[SMS - not configured] would send ${body.length} chars to ••••${String(to).slice(-4)}`);
    return;
  }

  const number = toE164(to);
  if (!number) {
    console.warn("[SMS] skipped — not a valid phone number");
    return;
  }

  const payload = {
    to: number.replace(/^\+/, ""), // Termii wants 233…/234… without "+"
    from: SENDER_ID,
    sms: body.slice(0, 160), // keep within single SMS
    type: "plain",
    channel: "generic",
    api_key: apiKey,
  };

  const res = await fetch(TERMII_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Termii SMS failed ${res.status}: ${text}`);
  }

  const data = await res.json().catch(() => ({}));
  console.log(`[SMS] Sent to ••••${number.slice(-4)}: ${data.message || "ok"}`);
}
