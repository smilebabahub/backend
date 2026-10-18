// lib/totp.js
// ─────────────────────────────────────────────────────────────────────────────
// Google Authenticator 2FA — RFC 6238 TOTP (SHA-1, 6 digits, 30 s), the exact
// algorithm Google Authenticator, Microsoft Authenticator, Authy and 1Password
// implement. No third-party TOTP library: it's ~40 lines and auditable here.
//
// Secrets are encrypted at rest with AES-256-GCM. A database leak alone is
// not enough to generate anyone's codes.
//
// Required env:
//   TWOFA_ENCRYPTION_KEY   32 random bytes, base64.  Generate with:
//                          openssl rand -base64 32
//   (Changing it later makes every enrolled user's 2FA unusable — they'd
//    need their backup codes. Treat it like a database password.)
// Optional:
//   TWOFA_ISSUER           Name shown in the authenticator app (default "SmileBaba Hub")
// ─────────────────────────────────────────────────────────────────────────────

import crypto from "crypto";

const STEP_SECONDS = 30;
const DIGITS = 6;
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

// ── Base32 (RFC 4648, no padding) ──────────────────────────────────────────
export function base32Encode(buf) {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  const clean = String(str).toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

// ── TOTP ───────────────────────────────────────────────────────────────────
export function generateSecret() {
  return base32Encode(crypto.randomBytes(20)); // 160-bit, as RFC 4226 recommends
}

function hotp(secretB32, counter) {
  const key = base32Decode(secretB32);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac("sha1", key).update(msg).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin =
    ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** DIGITS).padStart(DIGITS, "0");
}

export const currentStep = (now = Date.now()) => Math.floor(now / 1000 / STEP_SECONDS);

export function totp(secretB32, step = currentStep()) {
  return hotp(secretB32, step);
}

/**
 * Check a 6-digit code, allowing one step of clock drift either way
 * (phones are often 10–20 s off).
 *
 * @param {number} lastUsedStep  steps at or before this are refused, so a
 *                               code someone shoulder-surfed can't be replayed
 * @returns {number|null}        the matching step, or null
 */
export function verifyTotp(secretB32, code, { lastUsedStep = -1, window = 1, now = Date.now() } = {}) {
  const c = String(code ?? "").replace(/\s+/g, "");
  if (!/^\d{6}$/.test(c)) return null;
  const step = currentStep(now);
  for (let d = -window; d <= window; d++) {
    const s = step + d;
    if (s <= lastUsedStep) continue;
    const expect = totp(secretB32, s);
    if (crypto.timingSafeEqual(Buffer.from(expect), Buffer.from(c))) return s;
  }
  return null;
}

export function otpauthUrl({ secret, account, issuer = process.env.TWOFA_ISSUER || "SmileBaba Hub" }) {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: "SHA1",
    digits: String(DIGITS),
    period: String(STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

// ── Encryption at rest (AES-256-GCM) ───────────────────────────────────────
function key() {
  const raw = process.env.TWOFA_ENCRYPTION_KEY;
  if (!raw) return null;
  const k = Buffer.from(raw, "base64");
  return k.length === 32 ? k : null;
}

export const twoFactorConfigured = () => key() !== null;

export function encryptSecret(plain) {
  const k = key();
  if (!k) throw new Error("TWOFA_ENCRYPTION_KEY missing or not 32 bytes (base64)");
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", k, iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `v1:${iv.toString("base64")}:${c.getAuthTag().toString("base64")}:${enc.toString("base64")}`;
}

export function decryptSecret(blob) {
  const k = key();
  if (!k) throw new Error("TWOFA_ENCRYPTION_KEY missing or not 32 bytes (base64)");
  const [v, iv, tag, enc] = String(blob).split(":");
  if (v !== "v1") throw new Error("Unknown 2FA secret format");
  const d = crypto.createDecipheriv("aes-256-gcm", k, Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(enc, "base64")), d.final()]).toString("utf8");
}

// ── Backup codes ───────────────────────────────────────────────────────────
// 10 single-use codes like "7KQ4-9MZP". Shown once; stored as SHA-256.
const BACKUP_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // no 0/O/1/I
export function generateBackupCodes(n = 10) {
  return Array.from({ length: n }, () => {
    const bytes = crypto.randomBytes(8);
    const s = Array.from(bytes, (b) => BACKUP_ALPHABET[b % 32]).join("");
    return `${s.slice(0, 4)}-${s.slice(4, 8)}`;
  });
}
export const hashBackupCode = (code) =>
  crypto
    .createHash("sha256")
    .update(String(code).toUpperCase().replace(/[^A-Z0-9]/g, ""))
    .digest("hex");
