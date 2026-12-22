// routes/authRoutes.js
import { resolveClientIP } from "../lib/resolveIp.js";
import express from "express";
import crypto from "crypto";
import rateLimit from "express-rate-limit";
import { ipKeyGenerator } from "express-rate-limit";
import {
  register,
  login,
  getCurrentUser,
  refresh,
  logout,
  forgotPassword,
  resetPassword,
  getGuestCountry,
  adminSwitchCountry,
  updateProfile,
  changePassword,
  updateNotifications,
  updatePaymentDetails,
  updateShipping,
  submitPromotion,
  resendOTP,
  verifyOTP,
  logoutAll,
  secureAccount,
  getSecurity,
  createHandoff,
  redeemHandoff,
} from "../controllers/authController.js";
import { authenticate } from "../middleware/authMiddleWare.js";
import { googleLogin, facebookLogin } from "../controllers/oauthController.js";
import { registerPushToken, removePushToken, setPushEnabled } from "../controllers/pushController.js";
import {
  twoFactorStatus,
  twoFactorSetup,
  twoFactorEnable,
  twoFactorDisable,
  twoFactorRegenerateBackupCodes,
  twoFactorVerifyLogin,
} from "../controllers/twoFactorController.js";

const router = express.Router();

// ── IP resolver (inlined — no separate file) ──────────────────────────────

// ── Tight rate limiters for sensitive auth endpoints ──────────────────────
// Login / register: 10 attempts per 15 min per IP — prevents brute force
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { message: "Too many attempts. Please try again in 15 minutes." },
  keyGenerator: (req) => {
    const ip = resolveClientIP(req) || req.ip || "127.0.0.1";
    try {
      return ipKeyGenerator(ip);
    } catch {
      return ip;
    }
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Password reset: 5 per hour — prevents email flooding
const resetLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  message: {
    message: "Too many password reset requests. Try again in 1 hour.",
  },
  keyGenerator: (req) => {
    const ip = resolveClientIP(req) || req.ip || "127.0.0.1";
    try {
      return ipKeyGenerator(ip);
    } catch {
      return ip;
    }
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Token refresh: 60 per 15 min — legitimate apps refresh frequently.
// Keyed by the session (refresh token), not the IP: web refreshes come
// through the website's own server, so every web visitor shares one IP and
// an IP limit would sign everyone out at once.
const refreshLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  keyGenerator: (req) => {
    const rt = req.body?.refreshToken ?? req.cookies?.refreshToken;
    if (typeof rt === "string" && rt.length > 20) {
      return "rt:" + crypto.createHash("sha256").update(rt).digest("hex").slice(0, 32);
    }
    const ip = resolveClientIP(req) || req.ip || "127.0.0.1";
    try {
      return ipKeyGenerator(ip);
    } catch {
      return ip;
    }
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// ── Public ────────────────────────────────────────────────────────────────
router.post("/register", authLimiter, register);
router.post("/login", authLimiter, login);
router.post("/refresh", refreshLimiter, refresh);
router.post("/forgot-password", resetLimiter, forgotPassword);
router.post("/reset-password", resetLimiter, resetPassword);

// ── Phone OTP verification (optional — post-registration phone verify) ────
// Tight rate limit: 5 OTP sends per 15 min to prevent SMS flooding
const otpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: { message: "Too many OTP requests. Try again in 15 minutes." },
  keyGenerator: (req) => {
    const ip = resolveClientIP(req) || req.ip || "127.0.0.1";
    try {
      return ipKeyGenerator(ip);
    } catch {
      return ip;
    }
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Signed-in only: verifies YOUR phone (they used to accept any number)
router.post("/resend-otp", authenticate, otpLimiter, resendOTP);
router.post("/verify-otp", authenticate, otpLimiter, verifyOTP);

// Guest country detection — low impact, no sensitive data
router.get("/guest-country", getGuestCountry);

// ── Protected ─────────────────────────────────────────────────────────────
router.get("/me", authenticate, getCurrentUser);
router.post("/logout", authenticate, logout);
// Account-takeover tools: sign out every device; "wasn't me" email link
router.post("/logout-all", authenticate, logoutAll);
router.get("/security", authenticate, getSecurity);
// App → website sign-in hand-off (one-time, 60 s)
router.post("/handoff", authenticate, authLimiter, createHandoff);
router.post("/handoff/redeem", authLimiter, redeemHandoff);
router.post("/secure-account", resetLimiter, secureAccount);

// ── OAuth ─────────────────────────────────────────────────────────────────
// Token is verified server-side — no redirect needed.
// Use authLimiter to prevent brute force.
router.post("/oauth/google", authLimiter, googleLogin);
router.post("/oauth/facebook", authLimiter, facebookLogin);
router.patch("/admin/country", authenticate, adminSwitchCountry);

// ── Vendor settings ────────────────────────────────────────────────────────
router.patch("/profile", authenticate, updateProfile);
router.patch("/password", authenticate, changePassword);
router.patch("/notifications", authenticate, updateNotifications);
router.patch("/payment-details", authenticate, updatePaymentDetails);
router.patch("/shipping", authenticate, updateShipping);
router.post("/promotion", authenticate, submitPromotion);
router.post("/push-token",     authenticate, registerPushToken);
router.delete("/push-token",   authenticate, removePushToken);
router.patch("/push-settings", authenticate, setPushEnabled);

// ── Two-factor (Google Authenticator) ─────────────────────────────────────
// verify-login is public (the user has no session yet) — rate limited per IP
// here, and locked per account after 5 wrong codes in the controller.
const twoFactorLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: { message: "Too many attempts. Try again in 15 minutes." },
  keyGenerator: (req) => {
    const ip = resolveClientIP(req) || req.ip || "127.0.0.1";
    try {
      return ipKeyGenerator(ip);
    } catch {
      return ip;
    }
  },
  standardHeaders: true,
  legacyHeaders: false,
});
router.post("/2fa/verify-login", twoFactorLimiter, twoFactorVerifyLogin);
router.get("/2fa/status", authenticate, twoFactorStatus);
router.post("/2fa/setup", authenticate, twoFactorLimiter, twoFactorSetup);
router.post("/2fa/enable", authenticate, twoFactorLimiter, twoFactorEnable);
router.post("/2fa/disable", authenticate, twoFactorLimiter, twoFactorDisable);
router.post("/2fa/backup-codes", authenticate, twoFactorLimiter, twoFactorRegenerateBackupCodes);

export default router;
