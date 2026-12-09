// lib/authToken.js
// ─────────────────────────────────────────────────────────────────────────────
// The ONE place that signs and verifies user JWTs. Used by authMiddleware,
// optionalAuth, the Socket.IO handshake, /auth/refresh and logout.
//
// What it adds over plain jwt.verify:
//   • tokenVersion ("tv")  — bumped on password reset / change. Every token
//                            issued before the bump stops working at once,
//                            on every device. (Old tokens without "tv" count
//                            as version 0, so this deploy logs nobody out.)
//   • jti + blacklist      — logout revokes the exact access token used.
//   • typ                  — an access token can't be used as a refresh
//                            token and vice versa; marketer tokens (no userId)
//                            are rejected for user routes.
// ─────────────────────────────────────────────────────────────────────────────

import crypto from "crypto";
import jwt from "jsonwebtoken";
import User from "../models/user.js";
import { blacklistToken, isTokenBlacklisted, safeRedis, KEYS } from "./redis.js";

// ── Session policy ──────────────────────────────────────────────────────────
// Access tokens are short; every API call re-checks tokenVersion, so
// "sign out everywhere", a password reset or a ban take effect within ~30 s.
//
// A session (one sign-in) now ends in two ways — before Phase 7 it never did,
// because each refresh issued a brand-new 30-day token:
//   IDLE  — not used for this long → signed out (refresh token expiry)
//   MAX   — this long after signing in → signed out, however active
// Admins get much shorter limits. Override with env vars (days).
const ACCESS_TTL = "1h";
const DAY = 86_400_000;
const envDays = (k, d) => {
  const n = Number(process.env[k]);
  return Number.isFinite(n) && n > 0 ? n : d;
};
export function sessionPolicy(role) {
  if (role === "admin") {
    return { idleMs: envDays("ADMIN_SESSION_IDLE_DAYS", 1) * DAY, maxMs: envDays("ADMIN_SESSION_MAX_DAYS", 7) * DAY };
  }
  return { idleMs: envDays("SESSION_IDLE_DAYS", 7) * DAY, maxMs: envDays("SESSION_MAX_DAYS", 30) * DAY };
}

const accessSecret = () => process.env.JWT_ACCESS_SECRET;
const refreshSecret = () => process.env.JWT_REFRESH_SECRET;

// ── tokenVersion cache ─────────────────────────────────────────────────────
// One indexed _id lookup per user per 30 s instead of per request.
const TV_TTL_MS = 30_000;
const tvCache = new Map(); // userId → { tv, at }

async function currentTokenVersion(userId) {
  const hit = tvCache.get(userId);
  if (hit && Date.now() - hit.at < TV_TTL_MS) return hit.tv;

  const u = await User.findById(userId).select("tokenVersion isActive").lean();
  // A deleted or deactivated account has no valid version
  const tv = !u || u.isActive === false ? -1 : (u.tokenVersion ?? 0);
  tvCache.set(userId, { tv, at: Date.now() });
  if (tvCache.size > 50_000) tvCache.clear(); // crude bound, single instance
  return tv;
}

/** Call after bumping tokenVersion so this process stops accepting old tokens now. */
export function forgetTokenVersion(userId) {
  tvCache.delete(String(userId));
}

// ── Sign ───────────────────────────────────────────────────────────────────
export function signAccessToken(user) {
  return jwt.sign(
    {
      typ: "access",
      userId: String(user._id),
      role: user.role,
      isSubscribed: !!user.isSubscribed,
      tv: user.tokenVersion ?? 0,
      jti: crypto.randomUUID(),
    },
    accessSecret(),
    { expiresIn: ACCESS_TTL },
  );
}

/**
 * ast = when this sign-in happened (epoch ms). It is copied, never reset,
 * on every refresh, so a session can't be stretched forever.
 */
export function signRefreshToken(user, { ast = Date.now() } = {}) {
  const { idleMs, maxMs } = sessionPolicy(user.role);
  // Never outlive the session's hard limit
  const ttlMs = Math.max(60_000, Math.min(idleMs, ast + maxMs - Date.now()));
  return jwt.sign(
    {
      typ: "refresh",
      userId: String(user._id),
      tv: user.tokenVersion ?? 0,
      ast,
      jti: crypto.randomUUID(),
    },
    refreshSecret(),
    { expiresIn: Math.floor(ttlMs / 1000) },
  );
}

/** Cookie lifetime that matches a refresh token's own expiry. */
export function refreshCookieMs(user, ast = Date.now()) {
  const { idleMs, maxMs } = sessionPolicy(user.role);
  return Math.max(60_000, Math.min(idleMs, ast + maxMs - Date.now()));
}

// ── Verify ─────────────────────────────────────────────────────────────────
class AuthError extends Error {}

async function checkCommon(decoded) {
  if (!decoded?.userId) throw new AuthError("no user"); // e.g. marketer token
  const tv = await currentTokenVersion(String(decoded.userId));
  if (tv < 0 || (decoded.tv ?? 0) !== tv) throw new AuthError("revoked");
}

/** Returns the decoded payload with userId normalised, or throws. */
export async function verifyAccessToken(raw) {
  if (!raw || typeof raw !== "string") throw new AuthError("missing");
  const decoded = jwt.verify(raw, accessSecret());
  if (decoded.typ && decoded.typ !== "access") throw new AuthError("wrong type");
  decoded.userId = String(decoded.userId ?? decoded.id ?? decoded._id ?? "");
  await checkCommon(decoded);
  if (decoded.jti && (await isTokenBlacklisted(decoded.jti))) {
    throw new AuthError("logged out");
  }
  return decoded;
}

export async function verifyRefreshToken(raw) {
  if (!raw || typeof raw !== "string") throw new AuthError("missing");
  const decoded = jwt.verify(raw, refreshSecret());
  if (decoded.typ && decoded.typ !== "refresh") throw new AuthError("wrong type");
  decoded.userId = String(decoded.userId ?? "");
  // Tokens from before Phase 7 have no session start, no version and no id —
  // they can't be revoked or aged, so they're refused (one fresh sign-in).
  if (!decoded.ast || !decoded.jti) throw new AuthError("legacy session");
  await checkCommon(decoded);
  if (decoded.jti) {
    const v = await safeRedis((c) => c.get(KEYS.tokenBlacklist(decoded.jti)));
    // "1" = hard revoke (logout). A number = rotated at that time; still
    // accepted for ROTATION_GRACE_MS so two tabs / a retried request that
    // refresh at the same moment don't log the user out.
    if (v === "1") throw new AuthError("revoked");
    if (v && Date.now() > Number(v)) throw new AuthError("rotated");
  }
  return decoded;
}

const ROTATION_GRACE_MS = 60_000;

/** Mark a refresh token as used by rotation (soft revoke with grace). */
export async function retireRefreshToken(decoded) {
  if (!decoded?.jti || !decoded?.exp) return;
  const ttl = decoded.exp - Math.floor(Date.now() / 1000);
  if (ttl <= 0) return;
  await safeRedis((c) =>
    c.setEx(
      KEYS.tokenBlacklist(decoded.jti),
      Math.ceil(ttl),
      String(Date.now() + ROTATION_GRACE_MS),
    ),
  );
}

/** Revoke one token until it would have expired anyway. Best effort. */
export async function revokeToken(decoded) {
  if (!decoded?.jti || !decoded?.exp) return;
  const ttl = decoded.exp - Math.floor(Date.now() / 1000);
  if (ttl > 0) await blacklistToken(decoded.jti, ttl);
}

/** Where a request's access token lives: header first, then cookie. */
export function readAccessToken(req) {
  const h = req.headers?.authorization ?? "";
  if (h.startsWith("Bearer ")) {
    const t = h.slice(7).trim();
    if (t && t !== "undefined" && t !== "null") return t;
  }
  return req.cookies?.accessToken ?? null;
}

/** Same, but from a raw Cookie header (Socket.IO handshake has no cookie-parser). */
export function readCookie(cookieHeader = "", name) {
  const m = String(cookieHeader).match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? decodeURIComponent(m[1]) : null;
}

/** Mobile clients send X-Client: app and get the refresh token in the JSON body. */
export function isAppClient(req) {
  return String(req.headers?.["x-client"] ?? "").toLowerCase() === "app";
}

// ── 2FA login challenge ────────────────────────────────────────────────────
// After a correct password for an account with 2FA on, the client gets this
// instead of a session. It's worth nothing on its own: 5 minutes, one
// purpose, and it carries tokenVersion so a password reset kills it too.
export function signTwoFactorChallenge(user, extra = {}) {
  return jwt.sign(
    { typ: "2fa", userId: String(user._id), tv: user.tokenVersion ?? 0, ...extra },
    accessSecret(),
    { expiresIn: "5m" },
  );
}

export async function verifyTwoFactorChallenge(raw) {
  if (!raw || typeof raw !== "string") throw new AuthError("missing");
  const decoded = jwt.verify(raw, accessSecret());
  if (decoded.typ !== "2fa") throw new AuthError("wrong type");
  await checkCommon(decoded);
  return decoded;
}
