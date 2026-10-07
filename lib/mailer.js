// lib/mailer.js
// ─────────────────────────────────────────────────────────────────────────────
// The ONE place that actually delivers email. Every other module
// (lib/emailService.js, services/email.js, chatNotifier) calls deliver().
//
// Why this exists
//   Render blocks outbound SMTP (25/465/587) on free web services since
//   Sept 2025, and on paid instances smtp.gmail.com often resolves to IPv6
//   first → "ENETUNREACH". Both fail silently with plain nodemailer. An HTTPS
//   email API (port 443) is never blocked, so it is the primary transport.
//
// Provider order (first one configured wins):
//   1. RESEND_API_KEY   → https://api.resend.com     (needs verified domain)
//   2. BREVO_API_KEY    → https://api.brevo.com      (needs verified sender)
//   3. EMAIL_USER + EMAIL_PASS → Gmail SMTP over IPv4 (fallback only)
//
// Optional:
//   EMAIL_FROM  e.g. "SmileBaba Hub <noreply@smilebabahub.com>"
//               Must be on the verified domain/sender for Resend/Brevo.
//               Defaults to EMAIL_USER for SMTP.
//
// deliver() NEVER throws. It returns { ok, provider, id?, error? } so callers
// can log the real reason instead of guessing.
// ─────────────────────────────────────────────────────────────────────────────

import dns from "dns/promises";
import nodemailer from "nodemailer";

const SMTP_HOST = process.env.SMTP_HOST || "smtp.gmail.com";

function fromAddress() {
  if (process.env.EMAIL_FROM) return process.env.EMAIL_FROM;
  const name = process.env.EMAIL_APP_NAME || "SmileBaba Hub";
  return `"${name}" <${process.env.EMAIL_USER}>`;
}

// "Name <a@b.com>" → { name, email }
function parseFrom(from) {
  const m = String(from).match(/^\s*"?([^"<]*)"?\s*<([^>]+)>\s*$/);
  return m
    ? { name: m[1].trim() || undefined, email: m[2].trim() }
    : { email: String(from).trim() };
}

export function activeProvider() {
  if (process.env.RESEND_API_KEY) return "resend";
  if (process.env.BREVO_API_KEY) return "brevo";
  if (process.env.EMAIL_USER && process.env.EMAIL_PASS) return "smtp";
  return null;
}

const stripHtml = (html = "") =>
  html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// ── HTTPS providers ─────────────────────────────────────────────────────────
async function viaResend({ to, subject, html, text, replyTo }) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: fromAddress(),
      to: Array.isArray(to) ? to : [to],
      subject,
      html,
      text,
      ...(replyTo ? { reply_to: replyTo } : {}),
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Resend ${res.status}: ${body?.message ?? res.statusText}`);
  return body.id;
}

async function viaBrevo({ to, subject, html, text, replyTo }) {
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      "api-key": process.env.BREVO_API_KEY,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      sender: parseFrom(fromAddress()),
      to: (Array.isArray(to) ? to : [to]).map((email) => ({ email })),
      subject,
      htmlContent: html,
      textContent: text,
      ...(replyTo ? { replyTo: { email: replyTo } } : {}),
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Brevo ${res.status}: ${body?.message ?? res.statusText}`);
  return body.messageId;
}

// ── SMTP fallback (IPv4-pinned) ─────────────────────────────────────────────
let _smtp = null;
async function smtpTransport() {
  if (_smtp) return _smtp;
  // Resolve to IPv4 ourselves — Render has no IPv6 egress, and Gmail's AAAA
  // record is what causes "connect ENETUNREACH 2607:f8b0:...".
  let host = SMTP_HOST;
  try {
    const { address } = await dns.lookup(SMTP_HOST, { family: 4 });
    host = address;
  } catch {
    /* fall back to hostname */
  }
  _smtp = nodemailer.createTransport({
    host,
    port: Number(process.env.SMTP_PORT || 465),
    secure: String(process.env.SMTP_PORT || 465) === "465",
    auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS },
    tls: { servername: SMTP_HOST }, // cert is for the hostname, not the IP
    pool: true,
    maxConnections: 1,
    maxMessages: 50,
    connectionTimeout: 15_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  _smtp.on("error", () => {
    _smtp = null;
  });
  return _smtp;
}

async function viaSmtp({ to, subject, html, text, replyTo }) {
  const t = await smtpTransport();
  try {
    const info = await t.sendMail({ from: fromAddress(), to, subject, html, text, replyTo });
    return info.messageId;
  } catch (err) {
    _smtp = null; // fresh connection next time
    throw err;
  }
}

// ── Public API ──────────────────────────────────────────────────────────────
export async function deliver({ to, subject, html, text, replyTo }) {
  const provider = activeProvider();
  if (!provider) {
    console.error(
      `[mailer] NO EMAIL PROVIDER CONFIGURED — dropped "${subject}" → ${to}. ` +
        `Set RESEND_API_KEY (recommended) or BREVO_API_KEY.`,
    );
    return { ok: false, provider: null, error: "not_configured" };
  }
  if (!to) return { ok: false, provider, error: "missing_recipient" };

  const payload = { to, subject, html, text: text ?? stripHtml(html), replyTo };
  try {
    const id =
      provider === "resend"
        ? await viaResend(payload)
        : provider === "brevo"
          ? await viaBrevo(payload)
          : await viaSmtp(payload);
    console.log(`[mailer] sent via ${provider} → ${to} · "${subject}" · ${id ?? ""}`);
    return { ok: true, provider, id };
  } catch (err) {
    const error = `${err.code ?? ""} ${err.responseCode ?? ""} ${err.message}`.trim();
    console.error(`[mailer] FAILED via ${provider} → ${to} · "${subject}": ${error}`);
    if (provider === "smtp" && /ETIMEDOUT|ECONNREFUSED|ENETUNREACH|ESOCKET/.test(error)) {
      console.error(
        "[mailer] SMTP looks blocked by the host (Render blocks SMTP on free " +
          "instances). Switch to RESEND_API_KEY or BREVO_API_KEY.",
      );
    }
    return { ok: false, provider, error };
  }
}

// Called once at boot so a broken config shows up in the logs immediately,
// not the first time a user asks for a reset link.
export async function verifyMailer() {
  const provider = activeProvider();
  if (!provider) {
    console.error("[mailer] ✗ no email provider configured — no emails will be sent");
    return;
  }
  if (provider !== "smtp") {
    console.log(`[mailer] ✓ using ${provider} (HTTPS) as ${fromAddress()}`);
    return;
  }
  try {
    const t = await smtpTransport();
    await t.verify();
    console.log(`[mailer] ✓ SMTP ready (${SMTP_HOST}) as ${fromAddress()}`);
  } catch (err) {
    _smtp = null;
    console.error(`[mailer] ✗ SMTP verify failed: ${err.code ?? ""} ${err.message}`);
  }
}
