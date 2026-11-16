// lib/accountSecurity.js
//
// Protection against account takeover (someone trying to get into another
// person's account).
//
//   1. PER-ACCOUNT LOCKOUT. The IP limit (10 tries / 15 min) stops one
//      computer guessing, but attackers rotate IPs. Here every account
//      counts its own wrong passwords: after 5 in a row sign-in pauses
//      15 min, then 30, 60… up to 24 h. The owner gets an email with a
//      reset link the first time it locks.
//   2. NEW-DEVICE ALERT. A sign-in from a device/browser we haven't seen
//      for this account emails the owner, with a one-tap "Secure my
//      account" link that signs everyone out at once.
//   3. SIGN OUT EVERYWHERE. One call ends every session (bumps
//      tokenVersion, which every access and refresh token carries).
//   4. COMMON PASSWORDS. The 100 most-used passwords are refused.
//
// Nothing here changes what a wrong password looks like to the person
// typing it, so it doesn't reveal which emails have accounts.

import crypto from "crypto";
import User from "../models/user.js";
import { forgetTokenVersion } from "./authToken.js";

const MAX_FAILS = 5;
const BASE_LOCK_MIN = 15;
const MAX_LOCK_MIN = 24 * 60;
const KNOWN_DEVICES = 15;

const SITE = () => (process.env.FRONTEND_URL || "https://www.smilebabahub.com").replace(/\/+$/, "");
const secret = () => process.env.SECURE_LINK_SECRET || process.env.JWT_ACCESS_SECRET || "dev-only";

// ── 1. Lockout ────────────────────────────────────────────────────────────
/** null if sign-in is allowed, else minutes left. */
export function lockedMinutes(user) {
  const until = user?.security?.lockUntil ? new Date(user.security.lockUntil) : null;
  if (!until || until <= new Date()) return null;
  return Math.max(1, Math.ceil((until - Date.now()) / 60000));
}

/** Record a wrong password. Returns { locked, minutes, firstLock }. */
export async function recordFailedLogin(user) {
  const fails = (user.security?.failedLogins ?? 0) + 1;
  const set = { "security.failedLogins": fails, "security.lastFailedAt": new Date() };
  let locked = false, minutes = 0, firstLock = false;
  if (fails >= MAX_FAILS) {
    const lockCount = (user.security?.lockCount ?? 0) + 1;
    minutes = Math.min(BASE_LOCK_MIN * 2 ** (lockCount - 1), MAX_LOCK_MIN);
    set["security.lockUntil"] = new Date(Date.now() + minutes * 60000);
    set["security.lockCount"] = lockCount;
    set["security.failedLogins"] = 0;
    locked = true;
    firstLock = lockCount === 1 || !user.security?.lockEmailAt ||
      Date.now() - new Date(user.security.lockEmailAt).getTime() > 6 * 3600_000;
    if (firstLock) set["security.lockEmailAt"] = new Date();
  }
  await User.updateOne({ _id: user._id }, { $set: set }).catch(() => {});
  return { locked, minutes, firstLock };
}

/** Successful sign-in: clear counters (lockCount decays after a clean login). */
export async function clearFailedLogins(userId) {
  await User.updateOne(
    { _id: userId },
    { $set: { "security.failedLogins": 0, "security.lockUntil": null, "security.lockCount": 0 } },
  ).catch(() => {});
}

// ── 2. Devices ────────────────────────────────────────────────────────────
/** Coarse, stable device label + key: browser/OS family, not the full UA. */
export function describeDevice(req) {
  const ua = String(req.headers["user-agent"] ?? "");
  const isApp = String(req.headers["x-client"] ?? "") === "app";
  const os =
    /iphone|ipad|ios/i.test(ua) ? "iPhone/iPad"
    : /android/i.test(ua) ? "Android"
    : /windows/i.test(ua) ? "Windows"
    : /mac os|macintosh/i.test(ua) ? "Mac"
    : /linux/i.test(ua) ? "Linux"
    : "Unknown device";
  const browser = isApp
    ? "SmileBaba app"
    : /edg\//i.test(ua) ? "Edge"
    : /chrome|crios/i.test(ua) ? "Chrome"
    : /firefox|fxios/i.test(ua) ? "Firefox"
    : /safari/i.test(ua) ? "Safari"
    : /okhttp|expo|reactnative|cfnetwork/i.test(ua) ? "SmileBaba app"
    : "Browser";
  const label = `${browser} on ${os}`;
  const key = crypto.createHash("sha256").update(label).digest("hex").slice(0, 16);
  return { key, label };
}

/**
 * Remembers this device; returns true if it's new for the account.
 * The very first sign-in after this feature ships just records devices
 * (no alert), so existing users aren't flooded.
 */
export async function rememberDevice(user, req, place) {
  const { key, label } = describeDevice(req);
  const known = Array.isArray(user.security?.devices) ? user.security.devices : [];
  const seenBefore = known.some((d) => d.key === key);
  const firstEver = known.length === 0;
  const now = new Date();
  const next = [
    { key, label, place: String(place ?? "").slice(0, 80), lastSeenAt: now },
    ...known.filter((d) => d.key !== key),
  ].slice(0, KNOWN_DEVICES);
  await User.updateOne({ _id: user._id }, { $set: { "security.devices": next } }).catch(() => {});
  return { isNew: !seenBefore && !firstEver, label };
}

// ── 3. "Secure my account" links ──────────────────────────────────────────
// Signed, 7 days, bound to the user's current tokenVersion so it works once.
export function secureAccountToken(user) {
  const payload = `${user._id}.${user.tokenVersion ?? 0}.${Date.now() + 7 * 86400_000}`;
  const sig = crypto.createHmac("sha256", secret()).update(payload).digest("hex").slice(0, 32);
  return Buffer.from(`${payload}.${sig}`).toString("base64url");
}
export function secureAccountUrl(user) {
  return `${SITE()}/auth/secure-account?token=${secureAccountToken(user)}`;
}
export function readSecureAccountToken(token) {
  try {
    const [id, tv, exp, sig] = Buffer.from(String(token), "base64url").toString().split(".");
    const expect = crypto.createHmac("sha256", secret()).update(`${id}.${tv}.${exp}`).digest("hex").slice(0, 32);
    if (!sig || sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
    if (Number(exp) < Date.now()) return null;
    return { userId: id, tokenVersion: Number(tv) };
  } catch {
    return null;
  }
}

/** End every session for this user, everywhere. */
export async function signOutEverywhere(userId) {
  await User.updateOne({ _id: userId }, { $inc: { tokenVersion: 1 }, $set: { refreshToken: null } });
  forgetTokenVersion(userId);
  try {
    const { disconnectUser } = await import("./socketHandler.js");
    disconnectUser(userId);
  } catch {}
}

// ── 4. Passwords ──────────────────────────────────────────────────────────
const COMMON = new Set(
  "123456 123456789 12345678 password qwerty123 qwerty 1234567890 1234567 111111 123123 abc123 password1 1q2w3e4r 000000 iloveyou 1234 qwertyuiop 123321 654321 666666 987654321 123 123qwe 7777777 1q2w3e 112233 121212 555555 159753 777777 1111111 11111111 zaq12wsx dragon sunshine princess letmein football monkey charlie 123abc admin admin123 welcome welcome1 passw0rd p@ssw0rd p@ssword password123 password12 qwe123 asdfgh asdfghjkl 1qaz2wsx michael jesus jesus123 god123 ghana123 nigeria123 smilebaba smilebaba123 accra123 lagos123 baby123 love123 mother123 12341234 11223344 abcd1234 a1b2c3d4 trustno1 superman batman shadow master killer hello123 freedom whatever 88888888 99999999 00000000 asdf1234 zxcvbnm zxcvbnm123 computer internet starwars blessed blessing1 favour123 victory123 success123 money123 changeme"
    .split(/\s+/),
);

/** null if acceptable, else a message for the person. */
export function passwordProblem(password, { email, username } = {}) {
  const p = String(password ?? "");
  if (p.length < 8) return "Use at least 8 characters.";
  if (p.length > 200) return "That password is too long.";
  const lower = p.toLowerCase();
  if (COMMON.has(lower)) return "That password is too common — attackers try it first. Choose something less obvious.";
  if (/^(.)\1+$/.test(p)) return "Don't use the same character over and over.";
  const local = String(email ?? "").split("@")[0].toLowerCase();
  if (local.length >= 4 && lower.includes(local)) return "Don't use your email in your password.";
  const u = String(username ?? "").toLowerCase().replace(/\s+/g, "");
  if (u.length >= 4 && lower.replace(/\s+/g, "").includes(u)) return "Don't use your name in your password.";
  return null;
}

// ── 5. One hook for every successful sign-in ──────────────────────────────
// Called after password login, 2FA verify and Google/Facebook. Never throws,
// never delays the response (callers don't await it).
export async function afterSignIn(user, req, place = "") {
  try {
    await clearFailedLogins(user._id);
    // loginHistory used to grow forever — keep the latest 20
    await User.updateOne({ _id: user._id }, { $push: { loginHistory: { $each: [], $slice: -20 } } }).catch(() => {});
    const { isNew, label } = await rememberDevice(user, req, place);
    if (!isNew || !user.email) return;
    const { sendNewSignInEmail } = await import("./emailService.js");
    const fresh = await User.findById(user._id).select("tokenVersion email username").lean();
    await sendNewSignInEmail({
      email: fresh.email,
      username: fresh.username,
      device: label,
      place: place || "Unknown location",
      at: new Date().toUTCString(),
      secureUrl: secureAccountUrl(fresh),
    });
  } catch (e) {
    console.warn("[afterSignIn]", e.message);
  }
}

/** Wrong password on an existing account: count it and email on lock. */
export async function afterFailedPassword(user) {
  try {
    const r = await recordFailedLogin(user);
    if (r.locked && r.firstLock && user.email) {
      const { sendAccountLockedEmail } = await import("./emailService.js");
      await sendAccountLockedEmail({
        email: user.email,
        username: user.username,
        minutes: r.minutes,
        resetUrl: `${SITE()}/auth/forgot-password`,
      });
    }
    return r;
  } catch (e) {
    console.warn("[afterFailedPassword]", e.message);
    return { locked: false };
  }
}
