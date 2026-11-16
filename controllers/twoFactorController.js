// controllers/twoFactorController.js
// ─────────────────────────────────────────────────────────────────────────────
// Google Authenticator two-factor authentication.
//
//   GET    /auth/2fa/status          → { enabled, backupCodesLeft, configured }
//   POST   /auth/2fa/setup           → { secret, otpauthUrl, qrDataUrl }        (step 1)
//   POST   /auth/2fa/enable  {code}  → { backupCodes, accessToken, user }       (step 2)
//   POST   /auth/2fa/disable {code, password?}
//   POST   /auth/2fa/backup-codes {code} → new set of backup codes
//   POST   /auth/2fa/verify-login {challengeToken, code}  (public, rate-limited)
//
// Login flow when 2FA is on:
//   POST /auth/login → { requires2FA: true, challengeToken }   (NO cookies, NO tokens)
//   POST /auth/2fa/verify-login → normal login response (cookies + tokens + user)
// ─────────────────────────────────────────────────────────────────────────────

import bcrypt from "bcryptjs";
import QRCode from "qrcode";
import User from "../models/user.js";
import {
  generateSecret,
  verifyTotp,
  otpauthUrl,
  encryptSecret,
  decryptSecret,
  generateBackupCodes,
  hashBackupCode,
  twoFactorConfigured,
} from "../lib/totp.js";
import {
  verifyTwoFactorChallenge,
  forgetTokenVersion,
} from "../lib/authToken.js";
import { issueSession, serializeUser } from "./authController.js";
import { afterSignIn } from "../lib/accountSecurity.js";
import { cancelDeletionOnLogin } from "./supportController.js";

const SETUP_TTL_MS = 15 * 60 * 1000;
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;

const SECRET_FIELDS =
  "+twoFactor.secretEnc +twoFactor.pendingSecretEnc +twoFactor.pendingCreatedAt " +
  "+twoFactor.backupCodes +twoFactor.lastUsedStep +twoFactor.failedAttempts +twoFactor.lockedUntil";

const notConfigured = (res) =>
  res.status(503).json({
    message: "Two-factor authentication isn't available yet. Please try again later.",
    code: "TWOFA_NOT_CONFIGURED",
  });

/**
 * Check a 6-digit app code OR a backup code against an enrolled user.
 * Handles lockout, replay protection and single-use backup codes.
 * Mutates `user` — caller saves.
 * @returns {{ ok: boolean, usedBackup?: boolean, locked?: boolean }}
 */
function checkSecondFactor(user, rawCode) {
  const tf = user.twoFactor;
  if (tf.lockedUntil && tf.lockedUntil > new Date()) return { ok: false, locked: true };

  const code = String(rawCode ?? "").trim();
  let ok = false;
  let usedBackup = false;

  if (/^\d{3}\s?\d{3}$/.test(code)) {
    const secret = decryptSecret(tf.secretEnc);
    const step = verifyTotp(secret, code.replace(/\s/g, ""), { lastUsedStep: tf.lastUsedStep ?? -1 });
    if (step !== null) {
      tf.lastUsedStep = step;
      ok = true;
    }
  } else if (code.replace(/[^A-Za-z0-9]/g, "").length === 8) {
    const h = hashBackupCode(code);
    const idx = (tf.backupCodes ?? []).indexOf(h);
    if (idx >= 0) {
      tf.backupCodes.splice(idx, 1); // single use
      ok = true;
      usedBackup = true;
    }
  }

  if (ok) {
    tf.failedAttempts = 0;
    tf.lockedUntil = undefined;
  } else {
    tf.failedAttempts = (tf.failedAttempts ?? 0) + 1;
    if (tf.failedAttempts >= MAX_FAILS) {
      tf.lockedUntil = new Date(Date.now() + LOCK_MS);
      tf.failedAttempts = 0;
    }
  }
  return { ok, usedBackup };
}

// ── GET /auth/2fa/status ───────────────────────────────────────────────────
export const twoFactorStatus = async (req, res) => {
  try {
    const user = await User.findById(req.user.userId).select("twoFactor.enabled +twoFactor.backupCodes").lean();
    if (!user) return res.status(404).json({ message: "User not found" });
    res.json({
      enabled: !!user.twoFactor?.enabled,
      backupCodesLeft: user.twoFactor?.backupCodes?.length ?? 0,
      configured: twoFactorConfigured(),
    });
  } catch (err) {
    console.error("[2fa status]", err);
    res.status(500).json({ message: "Something went wrong. Please try again." });
  }
};

// ── POST /auth/2fa/setup ───────────────────────────────────────────────────
export const twoFactorSetup = async (req, res) => {
  try {
    if (!twoFactorConfigured()) return notConfigured(res);
    const user = await User.findById(req.user.userId).select(`email twoFactor.enabled ${SECRET_FIELDS}`);
    if (!user) return res.status(404).json({ message: "User not found" });
    if (user.twoFactor?.enabled) {
      return res.status(409).json({ message: "Two-factor is already on. Turn it off first to set it up again.", code: "ALREADY_ENABLED" });
    }

    const secret = generateSecret();
    user.twoFactor.pendingSecretEnc = encryptSecret(secret);
    user.twoFactor.pendingCreatedAt = new Date();
    await user.save();

    const url = otpauthUrl({ secret, account: user.email });
    const qrDataUrl = await QRCode.toDataURL(url, { margin: 1, width: 240 });

    res.json({
      secret, // for manual entry ("Enter a setup key")
      secretGrouped: secret.match(/.{1,4}/g).join(" "),
      otpauthUrl: url, // phones: open directly in Google Authenticator
      qrDataUrl, // desktop: scan with the phone
      expiresInMinutes: SETUP_TTL_MS / 60000,
    });
  } catch (err) {
    console.error("[2fa setup]", err);
    res.status(500).json({ message: "Something went wrong. Please try again." });
  }
};

// ── POST /auth/2fa/enable  { code } ────────────────────────────────────────
export const twoFactorEnable = async (req, res) => {
  try {
    if (!twoFactorConfigured()) return notConfigured(res);
    const user = await User.findById(req.user.userId).select(`+password tokenVersion role email ${SECRET_FIELDS}`);
    if (!user) return res.status(404).json({ message: "User not found" });
    const tf = user.twoFactor;
    if (tf?.enabled) return res.status(409).json({ message: "Two-factor is already on.", code: "ALREADY_ENABLED" });
    if (!tf?.pendingSecretEnc || !tf.pendingCreatedAt || Date.now() - tf.pendingCreatedAt.getTime() > SETUP_TTL_MS) {
      return res.status(400).json({ message: "Setup expired. Start again to get a new code.", code: "SETUP_EXPIRED" });
    }

    const secret = decryptSecret(tf.pendingSecretEnc);
    const step = verifyTotp(secret, req.body?.code);
    if (step === null) {
      return res.status(400).json({ message: "That code didn't match. Check the time on your phone and try the newest code.", code: "BAD_CODE" });
    }

    const backupCodes = generateBackupCodes();
    tf.enabled = true;
    tf.enabledAt = new Date();
    tf.secretEnc = tf.pendingSecretEnc;
    tf.pendingSecretEnc = undefined;
    tf.pendingCreatedAt = undefined;
    tf.backupCodes = backupCodes.map(hashBackupCode);
    tf.lastUsedStep = step;
    tf.failedAttempts = 0;
    // Sign out every other device — they logged in without the second factor
    user.tokenVersion = (user.tokenVersion ?? 0) + 1;
    await user.save();
    forgetTokenVersion(user._id);

    const tokens = issueSession(req, res, user);
    const fresh = await User.findById(user._id);
    res.json({
      enabled: true,
      backupCodes, // shown ONCE — only hashes are stored
      ...tokens,
      user: serializeUser(fresh),
    });
  } catch (err) {
    console.error("[2fa enable]", err);
    res.status(500).json({ message: "Something went wrong. Please try again." });
  }
};

// ── POST /auth/2fa/disable  { code, password? } ────────────────────────────
export const twoFactorDisable = async (req, res) => {
  try {
    const user = await User.findById(req.user.userId).select(`+password ${SECRET_FIELDS} twoFactor.enabled`);
    if (!user) return res.status(404).json({ message: "User not found" });
    if (!user.twoFactor?.enabled) return res.json({ enabled: false });

    // Password-based accounts must re-enter it. (Google/Facebook accounts
    // have no password; the authenticator code is their proof.)
    if (user.password) {
      const pw = typeof req.body?.password === "string" ? req.body.password : "";
      if (!pw || !(await bcrypt.compare(pw, user.password))) {
        return res.status(400).json({ message: "Incorrect password", code: "BAD_PASSWORD" });
      }
    }

    const check = checkSecondFactor(user, req.body?.code);
    if (check.locked) {
      return res.status(429).json({ message: "Too many wrong codes. Try again in 15 minutes.", code: "LOCKED" });
    }
    if (!check.ok) {
      await user.save();
      return res.status(400).json({ message: "That code didn't match.", code: "BAD_CODE" });
    }

    user.twoFactor = { enabled: false, lastUsedStep: -1, failedAttempts: 0 };
    await user.save();
    res.json({ enabled: false });
  } catch (err) {
    console.error("[2fa disable]", err);
    res.status(500).json({ message: "Something went wrong. Please try again." });
  }
};

// ── POST /auth/2fa/backup-codes  { code } ──────────────────────────────────
export const twoFactorRegenerateBackupCodes = async (req, res) => {
  try {
    const user = await User.findById(req.user.userId).select(`${SECRET_FIELDS} twoFactor.enabled`);
    if (!user?.twoFactor?.enabled) return res.status(400).json({ message: "Two-factor isn't on." });
    const check = checkSecondFactor(user, req.body?.code);
    if (check.locked) return res.status(429).json({ message: "Too many wrong codes. Try again in 15 minutes.", code: "LOCKED" });
    if (!check.ok || check.usedBackup) {
      await user.save();
      return res.status(400).json({ message: "Enter the 6-digit code from your authenticator app.", code: "BAD_CODE" });
    }
    const backupCodes = generateBackupCodes();
    user.twoFactor.backupCodes = backupCodes.map(hashBackupCode);
    await user.save();
    res.json({ backupCodes });
  } catch (err) {
    console.error("[2fa backup-codes]", err);
    res.status(500).json({ message: "Something went wrong. Please try again." });
  }
};

// ── POST /auth/2fa/verify-login  { challengeToken, code } ──────────────────
export const twoFactorVerifyLogin = async (req, res) => {
  try {
    let challenge;
    try {
      challenge = await verifyTwoFactorChallenge(req.body?.challengeToken);
    } catch {
      return res.status(401).json({ message: "Your sign-in timed out. Please sign in again.", code: "CHALLENGE_EXPIRED" });
    }

    const user = await User.findById(challenge.userId).select(`${SECRET_FIELDS} twoFactor.enabled tokenVersion role isActive email`);
    if (!user || user.isActive === false || !user.twoFactor?.enabled) {
      return res.status(401).json({ message: "Please sign in again.", code: "CHALLENGE_EXPIRED" });
    }

    const check = checkSecondFactor(user, req.body?.code);
    await user.save(); // persists attempt counter / used step / used backup code
    if (check.locked) {
      return res.status(429).json({ message: "Too many wrong codes. Try again in 15 minutes.", code: "LOCKED" });
    }
    if (!check.ok) {
      return res.status(400).json({ message: "That code didn't match. Try the newest code in your app.", code: "BAD_CODE" });
    }

    const fresh = await User.findById(user._id);
    const tokens = issueSession(req, res, fresh);
    res.json({
      message: "Login successful",
      ...tokens,
      user: serializeUser(fresh, challenge.country),
      usedBackupCode: !!check.usedBackup,
    });

    // Same promise as a normal login: signing in cancels a pending deletion
    cancelDeletionOnLogin(fresh._id).catch(() => {});
    afterSignIn(fresh, req, challenge.country ?? "");
  } catch (err) {
    console.error("[2fa verify-login]", err);
    res.status(500).json({ message: "Something went wrong. Please try again." });
  }
};
