import { resolveClientIP } from "../lib/resolveIp.js";
import HandoffCode from "../models/handoffCode.js";
import { countryCodeForIp } from "../lib/geoCountry.js";
import { isBanned } from "../models/bannedIdentityModel.js";
import { attachReferral } from "../lib/referral.js";
import { normalizePhone } from "../lib/phone.js";
import { logError } from "../lib/errorLog.js";
import User from "../models/user.js";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import {
  sendRegistrationEmails,
  sendPasswordResetEmail,
  sendPasswordChangedEmail,
} from "../lib/emailService.js";
import { validateEmail } from "../lib/validateEmail.js";
import { blacklistToken } from "../lib/redis.js";
import {
  verifyRefreshToken,
  verifyAccessToken,
  revokeToken,
  readAccessToken,
  forgetTokenVersion,
  isAppClient,
  retireRefreshToken,
  signTwoFactorChallenge,
  signAccessToken,
  signRefreshToken,
  refreshCookieMs,
  sessionPolicy,
} from "../lib/authToken.js";
import axios from "axios";
import { cancelDeletionOnLogin } from "./supportController.js";
import {
  lockedMinutes,
  afterSignIn,
  afterFailedPassword,
  passwordProblem,
  readSecureAccountToken,
  signOutEverywhere,
} from "../lib/accountSecurity.js";

// ── Real IP + Country resolution ───────────────────────────────────────────
// Cloudflare sets two headers we can use directly — no Geoapify call needed:
//   cf-connecting-ip  → the real visitor IP
//   cf-ipcountry      → 2-letter ISO country code (e.g. "NG", "GH", "US")
//
// cf-ipcountry is FREE on all Cloudflare plans and is always accurate.
// Using it eliminates the Geoapify dependency for country detection entirely.
// Geoapify is still used for city/location details at registration/login.


// Resolve country directly from Cloudflare's cf-ipcountry header.
// Returns { country, currency, symbol } — no external API call, instant.
function resolveCountryFromCF(req) {
  const code = (req.headers["cf-ipcountry"] ?? "").toUpperCase().trim();

  // Map ISO country codes to our supported markets
  const countryMap = {
    NG: { country: "Nigeria", currency: "NGN", symbol: "₦" },
    GH: { country: "Ghana", currency: "GHS", symbol: "₵" },
  };

  if (countryMap[code]) {
    return { ...countryMap[code], detected: true, detectedFrom: `cf:${code}` };
  }

  // Unknown country (not NG or GH) — default to Ghana
  // detected: false so frontend doesn't cache this as confirmed
  return {
    country: "Ghana",
    currency: "GHS",
    symbol: "₵",
    detected: false,
    detectedFrom: code || "unknown",
  };
}

function isPublicIP(ip) {
  if (!ip) return false;
  if (ip === "::1" || ip === "127.0.0.1") return false;
  if (/^10\./.test(ip)) return false;
  if (/^192\.168\./.test(ip)) return false;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return false;
  return true;
}

// ── Currency helper ────────────────────────────────────────────────────────
// Extend this map as you expand to more countries
const getCurrencyFromCountry = (country = "") => {
  const c = country.toLowerCase();
  if (c.includes("ghana"))
    return { currency: "GHS", symbol: "₵", locale: "en-GH" };
  if (c.includes("nigeria"))
    return { currency: "NGN", symbol: "₦", locale: "en-NG" };
  // Default fallback
  return { currency: "GHS", symbol: "₵", locale: "en-GH" };
};

// ── Shared user serializer ─────────────────────────────────────────────────
// Single place that decides what fields go to the frontend — keeps login,
// refresh, and /me responses consistent so Redux never gets mismatched shapes
// ── Admin email list ───────────────────────────────────────────────────────
// Comma-separated in .env: ADMIN_EMAILS=ceo@smilebabahub.com,admin@smilebabahub.com
const ADMIN_EMAILS = new Set(
  (process.env.ADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
);

const isAdminEmail = (email = "") => ADMIN_EMAILS.has(email.toLowerCase());

/**
 * Thirty minutes.
 *
 * Ten was too short once real email delivery delays are counted, and the
 * pages promised an hour, so links "expired" before people clicked them.
 * If you change this, change the copy on the app + web reset pages too
 * (search for "30 minutes").
 */
const RESET_WINDOW_MS = 30 * 60 * 1000;
 
const SITE = (
  process.env.NEXT_PUBLIC_APP_URL ??
  process.env.FRONTEND_URL ??
  "https://www.smilebabahub.com"
).replace(/\/+$/, "");

// serializeUser — builds the user object sent to the frontend.
// liveCountry: pass the country resolved from cf-ipcountry on this request.
//   This ensures logged-in Nigerian users always get NGN even if their DB
//   loginHistory stored "Ghana" during a previous bad geo detection.
export const serializeUser = (user, liveCountry, force = false) => {
  const obj = user.toObject ? user.toObject() : user;
  const lastLogin = obj.loginHistory?.[obj.loginHistory.length - 1];
  const admin = isAdminEmail(obj.email);

  // Country priority:
  //   forced (admin view switch) > user's own choice > live request
  //   > last login > DB stored > fallback
  // The user's choice used to be ignored entirely — the IP country always
  // won, so the in-app country switch reverted on the next /me.
  const chosen =
    obj.countryLocked && ["Ghana", "Nigeria"].includes(obj.country)
      ? obj.country
      : null;
  const rawCountry =
    (force ? liveCountry : null) ??
    chosen ??
    liveCountry ??
    lastLogin?.country ??
    obj.country ??
    "";
  const country = rawCountry.toLowerCase().includes("nigeria")
    ? "Nigeria"
    : rawCountry.toLowerCase().includes("ghana")
      ? "Ghana"
      : rawCountry || "Ghana";

  const { currency, symbol, locale } = getCurrencyFromCountry(country);

  // Subscription: read from nested object, normalise active status
  const sub = obj.subscription ?? null;
  const subActive = sub?.expiresAt
    ? new Date(sub.expiresAt) > new Date()
    : false;

  return {
    // ── Auth ──────────────────────────────────────────────────────────────
    _id: obj._id,
    username: obj.username,
    email: obj.email,
    phone: obj.phone,
    role: admin ? "admin" : obj.role,
    isAdmin: admin,

    // ── Profile ───────────────────────────────────────────────────────────
    profilePicture: obj.profilePicture ?? "",
    gender: obj.gender ?? "",
    dateOfBirth: obj.dateOfBirth ?? "",
    bio: obj.bio ?? "",
    city: obj.city ?? "",
    state: obj.state ?? "",
    country,
    currency,
    symbol,
    locale,
    detectedCountry: lastLogin?.country ?? "",

    // ── Store ─────────────────────────────────────────────────────────────
    storeName: obj.storeName ?? "",
    storeSlug: obj.storeSlug ?? "",
    storeCategory: obj.storeCategory ?? "",
    storeDescription: obj.storeDescription ?? "",
    storeEmail: obj.storeEmail ?? "",
    storeWebsite: obj.storeWebsite ?? "",
    storePhone: obj.storePhone ?? "",
    storeBanner: obj.storeBanner ?? "",
    storeLogo: obj.storeLogo ?? "",
    businessType: obj.businessType ?? "individual",
    storeAddress: obj.storeAddress ?? "",

    // ── Social ────────────────────────────────────────────────────────────
    instagram: obj.instagram ?? "",
    facebook: obj.facebook ?? "",
    twitter: obj.twitter ?? "",
    tiktok: obj.tiktok ?? "",
    youtube: obj.youtube ?? "",
    whatsapp: obj.whatsapp ?? "",

    // ── Store policies ────────────────────────────────────────────────────
    returnPolicy: obj.returnPolicy ?? "",
    deliveryPolicy: obj.deliveryPolicy ?? "",
    exchangePolicy: obj.exchangePolicy ?? "",

    // ── Operating hours ───────────────────────────────────────────────────
    operatingHours: obj.operatingHours ?? {},

    // ── Subscription ──────────────────────────────────────────────────────
    subscription: sub,
    isSubscribed: subActive,
    vendorServices: obj.vendorServices ?? [],
    vendorSince: obj.vendorSince ?? null,
    commissionAcknowledgedAt: obj.commissionAcknowledgedAt ?? null,

    // ── Payout / payments ─────────────────────────────────────────────────
    payoutMethod: obj.payoutMethod ?? "momo",
    momoDetails: obj.momoDetails ?? {},
    bankDetails: obj.bankDetails ?? {},
    taxInfo: obj.taxInfo ?? {},
    payoutSchedule: obj.payoutSchedule ?? {},

    // ── Shipping ──────────────────────────────────────────────────────────
    deliveryZones: obj.deliveryZones ?? [],
    deliveryPricing: obj.deliveryPricing ?? {},
    dispatchTime: obj.dispatchTime ?? "24",
    packagingNotes: obj.packagingNotes ?? "",

    // ── KYC ───────────────────────────────────────────────────────────────
    kycStatus: obj.kycStatus ?? {},
    kycDocType: obj.kycDocType ?? "",
    kycDocNumber: obj.kycDocNumber ?? "",
    kycDocExpiry: obj.kycDocExpiry ?? "",
    kycFrontUrl: obj.kycFrontUrl ?? "",
    kycBackUrl: obj.kycBackUrl ?? "",
    kycBizUrl: obj.kycBizUrl ?? "",
    kycBizRegNo: obj.kycBizRegNo ?? "",

    // ── Notifications ─────────────────────────────────────────────────────
    notifications: obj.notifications ?? {},

    // ── Misc ──────────────────────────────────────────────────────────────
    cartItems: obj.cartItems ?? [],
  };
};

// ── IP → Geolocation ───────────────────────────────────────────────────────
const getLocationFromIP = async (ip) => {
  try {
    const response = await axios.get(
      `https://api.geoapify.com/v1/ipinfo?ip=${ip}&apiKey=${process.env.GEOAPIFY_API_KEY}`,
      { timeout: 4000 }, // 4s max — never block the response waiting for geo
    );
    return {
      country: response.data.country?.name || "",
      city: response.data.city?.name || "",
      location:
        `${response.data.city?.name}, ${response.data.country?.name}` || "",
    };
  } catch (error) {
    console.log("Geoapify error:", error.message);
    return { country: "", city: "", location: "" };
  }
};

// ── Resolve country for authenticated requests ────────────────────────────
// For logged-in users, priority:
//   1. cf-ipcountry (instant, if behind Cloudflare)
//   2. User's stored country (reliable — set correctly at registration)
//   3. IP-based detection via ip-api.com (free, ~200ms, fallback for Render)
//   4. "Ghana" default
// This is async because of the IP fallback.
async function resolveCountryForUser(req, user) {
  // 0. The user picked a country themselves — respect it, skip detection
  if (user?.countryLocked && ["Ghana", "Nigeria"].includes(user.country)) {
    return user.country;
  }

  // 1. Cloudflare header — instant, zero cost
  const cf = resolveCountryFromCF(req);
  if (cf.detected) return cf.country;

  // 2. User's stored country (most reliable for returning users)
  if (user?.country && ["Ghana", "Nigeria"].includes(user.country)) {
    return user.country;
  }

  // 3. IP-based fallback — used on Render when not behind Cloudflare
  try {
    const ip = resolveClientIP(req);
    const isPrivate =
      !ip ||
      ip === "::1" ||
      ip.startsWith("127.") ||
      ip.startsWith("192.168.") ||
      ip.startsWith("10.");
    if (!isPrivate) {
      const code = await countryCodeForIp(ip);
      if (code === "NG") return "Nigeria";
      if (code === "GH") return "Ghana";
    }
  } catch {
    /* fall through */
  }

  // 4. Default
  return "Ghana";
}

// ── Cookie options helper ──────────────────────────────────────────────────
// isProd detection is robust — NODE_ENV alone is not reliable on Render.
// We also check RENDER (Render sets this) and PORT (all cloud platforms set this).
// SameSite="none" + Secure=true is REQUIRED for cross-domain cookies
// (frontend on smilebabahub.com, backend on smilebababackend.onrender.com).
const cookieOptions = () => {
  const isProd =
    process.env.NODE_ENV === "production" ||
    !!process.env.RENDER || // Render always sets RENDER=true
    (process.env.PORT !== undefined && process.env.PORT !== "3001"); // dev uses 3001, prod uses random port
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? "none" : "lax",
    path: "/",
    // maxAge is set per-call so we don't put it here
  };
};

// ── Session issue ──────────────────────────────────────────────────────────
// Sets both cookies (web) and returns the tokens. Mobile clients send
// `X-Client: app` and also get the refresh token in the JSON body — the
// app has no cookie jar it can rely on, which is why app sessions used to
// die after a day (refresh read the cookie only, and login never returned
// a refresh token in the body).
// A session = one sign-in. `ast` (session start) is carried through every
// refresh, so the session ends after SESSION_MAX_DAYS however active it is,
// and after SESSION_IDLE_DAYS without use (see lib/authToken.js).
export function issueSession(req, res, user, { ast = Date.now() } = {}) {
  const accessToken = signAccessToken(user);
  const refreshToken = signRefreshToken(user, { ast });
  const opts = cookieOptions();
  res.cookie("accessToken", accessToken, { ...opts, maxAge: 60 * 60 * 1000 });
  res.cookie("refreshToken", refreshToken, { ...opts, maxAge: refreshCookieMs(user, ast) });
  // The app always needs the refresh token in the body (it has no cookies)
  return isAppClient(req) || req.body?.refreshToken ? { accessToken, refreshToken } : { accessToken };
}

// ── REGISTER ───────────────────────────────────────────────────────────────
export const register = async (req, res) => {
  try {
    const username = typeof req.body.username === "string" ? req.body.username.trim() : "";
    const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const password = typeof req.body.password === "string" ? req.body.password : "";
    const rawPhone = typeof req.body.phone === "string" ? req.body.phone.trim() : "";
    // Stored in one format (+233…/+234…) however it was typed — spaces,
    // dashes, a leading 0 or the country code all work.
    const phone = rawPhone ? normalizePhone(rawPhone) ?? "" : "";
    if (rawPhone && !phone) {
      return res.status(400).json({ message: "Enter a valid phone number, e.g. 024 123 4567 or +234 803 123 4567.", field: "phone" });
    }

    if (!username || !email || !password || !phone) {
      return res.status(400).json({ message: "All fields are required" });
    }
    const weak = passwordProblem(password, { email, username });
    if (weak) return res.status(400).json({ message: weak, field: "password" });

    // Validate email — format, disposable domain, DNS MX record
    const emailCheck = await validateEmail(email);
    if (!emailCheck.valid) {
      return res.status(400).json({ message: emailCheck.reason });
    }

    // Accounts removed for fraud can't come back with the same email/phone
    if (await isBanned({ email, phone })) {
      return res.status(403).json({
        message: "We can't create an account with these details. Contact support@smilebabahub.com.",
        code: "IDENTITY_BANNED",
      });
    }

    // Block duplicate emails early (before hashing password)
    const existing = await User.findOne({
      email: email.trim().toLowerCase(),
    }).lean();
    if (existing) {
      return res
        .status(409)
        .json({ message: "An account with this email already exists" });
    }

    const ip = resolveClientIP(req);
    const geoData = await getLocationFromIP(ip);
    const hashedPassword = await bcrypt.hash(password, 10);

    const user = await User.create({
      username,
      email,
      password: hashedPassword,
      phone,
      role: isAdminEmail(email) ? "admin" : "guest",
      loginHistory: [
        {
          ip,
          country: geoData.country,
          city: geoData.city,
          location: geoData.location,
          userAgent: req.headers["user-agent"],
        },
      ],
    });

    // Referral link/code captured before signup (web stores it from
    // /r/<code>; the app has a "referral link or code" field). Never blocks
    // signup — an invalid or self-referral is simply ignored.
    const ref = typeof req.body.ref === "string" ? req.body.ref : "";
    if (ref) {
      await attachReferral(user._id, ref, "signup").catch((e) =>
        console.warn("[register] referral not attached:", e.message),
      );
    }

    // Country: CF header first (instant), then IP-detected geo, then default
    const cfResult = resolveCountryFromCF(req);
    const countryForSer = cfResult.detected
      ? cfResult.country
      : geoData?.country || "Ghana";

    // Signed in straight away. The app already expected tokens here and
    // stored `undefined` when none came back, so new users hit 401s
    // until they logged in again.
    const tokens = issueSession(req, res, user);
    res.status(200).json({
      message: "Registration successful",
      ...tokens,
      user: serializeUser(user, countryForSer),
    });

    // Send welcome emails (fire-and-forget — never blocks the response)
    sendRegistrationEmails({
      username: user.username,
      email: user.email,
      country: geoData.country,
      city: geoData.city,
    }).catch((e) => console.error("[register] email error:", e.message));
  } catch (error) {
    console.error("[register]", error);
    if (error?.code === 11000) {
      return res.status(409).json({ message: "An account with this email already exists" });
    }
    res.status(500).json({ message: "Couldn't create your account. Please try again." });
  }
};

// ── LOGIN ──────────────────────────────────────────────────────────────────
export const login = async (req, res) => {
  try {
    // Strings only. A JSON body like {"email":{"$regex":"^a"}} used to go
    // straight into findOne, and the two different error messages told the
    // caller whether the email existed.
    const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const password = typeof req.body.password === "string" ? req.body.password : "";
    // One message for every failure (wrong password, no account, locked),
    // so nobody can tell which emails exist or whether a lock is on.
    const BAD = {
      message: "Incorrect email or password. After several wrong tries sign-in pauses for a while — use \"Forgot password\" if you're stuck.",
    };
    if (!email || !password) return res.status(400).json(BAD);

    // The reason is logged on the server only (Render logs), never sent
    // back — the client always gets the same message so nobody can probe
    // which emails have accounts. "400 41" in the access log is this.
    const fail = (reason) => {
      const masked = email.replace(/^(.{2}).*(@.*)$/, "$1***$2");
      console.warn(`[login] failed (${reason}) for ${masked}`);
      return res.status(400).json(BAD);
    };

    const user = await User.findOne({ email });
    if (!user) return fail("no_account");
    if (!user.password) return fail("no_password_social_signup");

    // Per-account lockout: attackers rotate IPs, so the IP limit alone
    // isn't enough. While locked we don't even check the password, so a
    // lucky guess during the lock can't be confirmed.
    if (lockedMinutes(user)) return fail("locked");

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      const r = await afterFailedPassword(user);
      return fail(r.locked ? `wrong_password_now_locked_${r.minutes}m` : "wrong_password");
    }
    if (user.isSuspended || user.isDeleted) {
      return res.status(403).json({
        message: "This account has been suspended. Contact support@smilebabahub.com.",
        code: "ACCOUNT_SUSPENDED",
      });
    }
    if (user.isActive === false) {
      return res.status(403).json({ message: "This account has been deactivated. Contact support." });
    }

    // ── Two-factor ─────────────────────────────────────────────────────
    // Password was right, but this account needs the authenticator code
    // too. No cookies, no tokens yet — just a 5-minute challenge the
    // client sends back with the code to POST /auth/2fa/verify-login.
    if (user.twoFactor?.enabled) {
      // Password was right — reset the counter; the 2FA step has its own lock
      await User.updateOne({ _id: user._id }, { $set: { "security.failedLogins": 0 } }).catch(() => {});
      const country = await resolveCountryForUser(req, user).catch(() => undefined);
      return res.status(200).json({
        requires2FA: true,
        challengeToken: signTwoFactorChallenge(user, { country }),
        message: "Enter the 6-digit code from Google Authenticator.",
      });
    }

    // The deletion confirmation email promises that signing in cancels
    // a pending request. This is what keeps that promise.
    cancelDeletionOnLogin(user._id).catch(() => {});

    // Resolve country robustly — CF header first, stored country fallback, IP fallback
    const liveCountry = await resolveCountryForUser(req, user);
    const ip = resolveClientIP(req);

    // Sync admin role if needed
    if (isAdminEmail(user.email) && user.role !== "admin") {
      await User.updateOne({ _id: user._id }, { role: "admin" });
    }

    // Push login event — fire geo lookup non-blocking so login is fast
    const geoPromise = getLocationFromIP(ip).catch(() => ({}));

    await User.updateOne(
      { _id: user._id },
      {
        $push: {
          loginHistory: {
            ip,
            country: liveCountry, // use CF country — reliable
            city: "detecting…",
            location: "detecting…",
            userAgent: req.headers["user-agent"],
          },
        },
      },
    );

    // Update city/location after geo resolves (non-blocking, best-effort)
    geoPromise.then(async (geoData) => {
      if (geoData?.city) {
        await User.updateOne(
          { _id: user._id, "loginHistory.ip": ip },
          {
            $set: {
              "loginHistory.$.city": geoData.city || liveCountry,
              "loginHistory.$.location": geoData.location || liveCountry,
            },
          },
        ).catch(() => {});
      }
    });

    const updatedUser = await User.findById(user._id);
    const tokens = issueSession(req, res, updatedUser);

    // Pass liveCountry so Nigerians get NGN even if DB has wrong country stored
    res.status(200).json({
      message: "Login successful",
      ...tokens,
      user: serializeUser(updatedUser, liveCountry),
    });

    // New-device alert, lockout reset, loginHistory cap (after the response)
    geoPromise.then((g) => afterSignIn(updatedUser, req, [g?.city, g?.country || liveCountry].filter(Boolean).join(", ")));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
};

// ═══════════════════════════════════════════════════════════════════════
// App → website sign-in hand-off
//
// The app opens some flows on the website (Send Money). The browser has no
// session, so people were asked to sign in again — or got stuck. Now:
//   1. App (signed in) → POST /auth/handoff { next } → { url }
//   2. App opens url: https://www.smilebabahub.com/auth/handoff?next=…#c=CODE
//      (the code is in the #fragment: browsers never send it to any server,
//      so it can't end up in logs or Referer headers)
//   3. Website → POST /auth/handoff/redeem { code } → a normal web session
// The code works ONCE, for 60 seconds, only while the account's sessions
// are still valid (a "sign out everywhere" kills unused codes too).
// ═══════════════════════════════════════════════════════════════════════
const HANDOFF_TTL_MS = 60_000;
const safeNext = (n) => {
  const v = String(n ?? "/");
  // Same-site paths only — never an open redirect
  return /^\/(?!\/)[\w\-./?=&%#]*$/.test(v) && !v.startsWith("/auth/handoff") ? v.slice(0, 300) : "/";
};

export const createHandoff = async (req, res) => {
  try {
    const user = await User.findById(req.user.userId).select("tokenVersion isActive").lean();
    if (!user || user.isActive === false) return res.status(401).json({ message: "Not authenticated" });
    const code = crypto.randomBytes(32).toString("base64url");
    const next = safeNext(req.body?.next);
    await HandoffCode.create({
      hash: crypto.createHash("sha256").update(code).digest("hex"),
      user: user._id,
      tv: user.tokenVersion ?? 0,
      next,
      expiresAt: new Date(Date.now() + HANDOFF_TTL_MS),
    });
    res.set("Cache-Control", "no-store");
    res.json({
      url: `${SITE}/auth/handoff?next=${encodeURIComponent(next)}#c=${code}`,
      expiresIn: HANDOFF_TTL_MS / 1000,
    });
  } catch (err) {
    console.error("[handoff/create]", err);
    res.status(500).json({ message: "Couldn't open the website signed in. Please sign in there." });
  }
};

export const redeemHandoff = async (req, res) => {
  const FAIL = { message: "This sign-in link has expired. Please sign in.", code: "HANDOFF_INVALID" };
  try {
    const code = String(req.body?.code ?? "");
    if (code.length < 30 || code.length > 100) return res.status(400).json(FAIL);
    // Atomic delete = single use, even if two tabs race
    const row = await HandoffCode.findOneAndDelete({
      hash: crypto.createHash("sha256").update(code).digest("hex"),
      expiresAt: { $gt: new Date() },
    }).lean();
    if (!row) return res.status(400).json(FAIL);
    const user = await User.findById(row.user);
    if (!user || user.isActive === false || (user.tokenVersion ?? 0) !== row.tv) return res.status(400).json(FAIL);

    const tokens = issueSession(req, res, user);
    const liveCountry = await resolveCountryForUser(req, user).catch(() => undefined);
    res.json({ ...tokens, user: serializeUser(user, liveCountry), next: row.next });
    afterSignIn(user, req, liveCountry ?? "");
  } catch (err) {
    console.error("[handoff/redeem]", err);
    res.status(500).json(FAIL);
  }
};

// ── GET /auth/security — recent devices for the account security screen ──
export const getSecurity = async (req, res) => {
  try {
    const u = await User.findById(req.user.userId).select("security.devices twoFactor.enabled passwordChangedAt").lean();
    if (!u) return res.status(404).json({ message: "User not found" });
    res.json({
      devices: (u.security?.devices ?? []).map((d) => ({ label: d.label, place: d.place, lastSeenAt: d.lastSeenAt })),
      twoFactorEnabled: !!u.twoFactor?.enabled,
      passwordChangedAt: u.passwordChangedAt ?? null,
    });
  } catch (err) {
    res.status(500).json({ message: "Server error" });
  }
};

// ── POST /auth/logout-all — sign out of every device ──────────────────────
// This device signs out too; the client sends the person to the login page.
export const logoutAll = async (req, res) => {
  try {
    await signOutEverywhere(req.user.userId);
    const opts = cookieOptions();
    res.clearCookie("accessToken", opts);
    res.clearCookie("refreshToken", opts);
    res.json({ message: "You've been signed out on every device." });
  } catch (err) {
    console.error("[logoutAll]", err);
    res.status(500).json({ message: "Couldn't sign out everywhere. Please try again." });
  }
};

// ── POST /auth/secure-account { token } — from the "wasn't me" email ─────
// Signs out everywhere and forces a new password before anyone gets back in.
// The link only works while the account is on the tokenVersion it was made
// for, so it can't be replayed after use.
export const secureAccount = async (req, res) => {
  const BAD = { message: "This link has expired or was already used. Sign in and change your password, or use Forgot password.", code: "INVALID_TOKEN" };
  try {
    const t = readSecureAccountToken(req.body?.token);
    if (!t) return res.status(400).json(BAD);
    const user = await User.findById(t.userId).select("tokenVersion email username");
    if (!user || (user.tokenVersion ?? 0) !== t.tokenVersion) return res.status(400).json(BAD);

    await signOutEverywhere(user._id);
    // Make the old password useless until they reset it via email
    const resetToken = crypto.randomBytes(32).toString("hex");
    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          password: await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 10),
          passwordResetToken: crypto.createHash("sha256").update(resetToken).digest("hex"),
          passwordResetExpires: Date.now() + 60 * 60 * 1000,
          passwordChangedAt: new Date(),
          "security.lockUntil": null,
          "security.failedLogins": 0,
        },
      },
    );
    console.warn(`[secureAccount] owner secured account ${String(user._id)}`);
    // Straight to choosing a new password — the link is single use
    res.json({
      message: "Done. Everyone has been signed out and your old password no longer works. Choose a new one now.",
      resetToken,
    });
  } catch (err) {
    console.error("[secureAccount]", err);
    res.status(500).json({ message: "Something went wrong. Please try again." });
  }
};

// ── GET CURRENT USER (/auth/me) ────────────────────────────────────────────
// Called by restoreSession after refresh — must return same shape as login.
// Uses cf-ipcountry for live country so Nigerian users always get NGN.
export const getCurrentUser = async (req, res) => {
  try {
    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ message: "User not found" });

    const liveCountry = await resolveCountryForUser(req, user);
    res.status(200).json({ user: serializeUser(user, liveCountry) });
  } catch (error) {
    res.status(500).json({ message: "Server error" });
  }
};

// ── REFRESH TOKEN ──────────────────────────────────────────────────────────
export const refresh = async (req, res) => {
  // Web: httpOnly cookie. App: { refreshToken } in the body.
  const fromBody = typeof req.body?.refreshToken === "string" ? req.body.refreshToken : null;
  const token = fromBody ?? req.cookies?.refreshToken;
  if (!token) return res.status(401).json({ message: "No refresh token" });

  try {
    const decoded = await verifyRefreshToken(token);
    const user = await User.findById(decoded.userId);
    if (!user || user.isActive === false) {
      return res.status(401).json({ message: "User no longer exists" });
    }

    // Hard limit: a session can't be kept alive forever by refreshing
    if (Date.now() - Number(decoded.ast) > sessionPolicy(user.role).maxMs) {
      return res.status(401).json({ message: "Your session has ended. Please sign in again.", code: "SESSION_EXPIRED" });
    }

    // Rotate: the old refresh token is revoked and a new pair issued, so a
    // stolen refresh token is only good until the real owner next refreshes.
    // The session start (ast) carries over — refreshing never extends it.
    await retireRefreshToken(decoded);
    const tokens = issueSession(req, res, user, { ast: Number(decoded.ast) });

    return res.status(200).json({ ...tokens, message: "Token refreshed" });
  } catch (err) {
    return res.status(401).json({
      message: "Your session has ended. Please sign in again.",
      code: "SESSION_EXPIRED",
      ...(process.env.NODE_ENV !== "production" ? { reason: err?.message } : {}),
    });
  }
};

// ── LOGOUT ─────────────────────────────────────────────────────────────────
export const logout = async (req, res) => {
  try {
    const opts = cookieOptions();

    // Revoke the access token used for this request…
    const access = readAccessToken(req);
    if (access) {
      try {
        await revokeToken(await verifyAccessToken(access));
      } catch {
        /* already invalid */
      }
    }
    // …and the refresh token, from cookie (web) or body (app)
    const refresh = req.body?.refreshToken ?? req.cookies?.refreshToken;
    if (typeof refresh === "string") {
      try {
        await revokeToken(await verifyRefreshToken(refresh));
      } catch {
        /* already invalid */
      }
    }

    res.clearCookie("accessToken", opts);
    res.clearCookie("refreshToken", opts);
    res.json({ message: "Logged out successfully" });
  } catch (error) {
    console.error("logout error:", error);
    res.status(500).json({ message: "Server error" });
  }
};


export const forgotPassword = async (req, res) => {
  // The same sentence whatever happens. An attacker learns nothing from
  // the response, and a real user isn't shown our infrastructure
  // problems.
  const SAME_ANSWER = {
    message: "If an account exists for that address, we've sent a reset link.",
  };
 
  try {
    const email = String(req.body.email ?? "").trim().toLowerCase();
 
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ message: "Enter a valid email address." });
    }
 
    const user = await User.findOne({ email }).select(
      "_id email username isActive",
    );
 
    // Answer identically for an address with no account. Timing differs
    // slightly either way, but the response doesn't — and that's the
    // part anyone would actually scrape.
    if (!user || user.isActive === false) {
      return res.status(200).json(SAME_ANSWER);
    }
 
    // Raw token in the email, hash in the database — same reasoning as a
    // password. If the database leaks, the tokens in it are useless.
    const resetToken = crypto.randomBytes(32).toString("hex");
    const hashedToken = crypto
      .createHash("sha256")
      .update(resetToken)
      .digest("hex");
 
    // Keep up to 3 live links: asking again must not kill the link in the
    // first email (people often request twice when email is slow).
    const now = Date.now();
    const current = await User.findById(user._id).select("+passwordResets").lean();
    const live = (current?.passwordResets ?? []).filter((r) => r?.expires > now).slice(-2);
    await User.updateOne(
      { _id: user._id },
      { $set: { passwordResets: [...live, { hash: hashedToken, expires: now + RESET_WINDOW_MS }] } },
    );
 
    // Query param, because that's what the page reads
    const resetUrl = `${SITE}/auth/reset-password?token=${resetToken}`;
 
    // Respond first. A slow or failing SMTP connection is ours to fix,
    // not something to hold a request open for — and a 500 here would
    // tell an attacker the address was real.
    res.status(200).json(SAME_ANSWER);
 
    sendPasswordResetEmail({
      email: user.email,
      username: user.username,
      resetUrl,
      expiresInMinutes: RESET_WINDOW_MS / 60_000,
    })
      .then((r) => {
        // Worth shouting about. The token is saved, so the person is
        // waiting for an email that isn't coming.
        if (!r?.ok) {
          console.error(
            `[forgot-password] EMAIL NOT DELIVERED to ${user.email} ` +
              `(provider=${r?.provider ?? "none"}): ${r?.error ?? "unknown"}`,
          );
        }
      })
      .catch((err) =>
        console.error(`[forgot-password] EMAIL CRASHED for ${user.email}: ${err.message}`),
      );
  } catch (err) {
    console.error("[forgotPassword]", err);
 
    // The old version returned nothing here, so the request hung until
    // the client gave up
    if (!res.headersSent) {
      res.status(500).json({ message: "Something went wrong. Please try again." });
    }
  }
};
 
// ═══════════════════════════════════════════════════════════════════════
// POST /auth/reset-password
// ═══════════════════════════════════════════════════════════════════════
export const resetPassword = async (req, res) => {
  try {
    const { token, password } = req.body;
 
    if (!token || !password) {
      return res.status(400).json({ message: "Missing token or password." });
    }
 
    const weakReset = passwordProblem(String(password));
    if (weakReset) return res.status(400).json({ message: weakReset });
 
    const hashedToken = crypto
      .createHash("sha256")
      .update(String(token))
      .digest("hex");
 
    const now = Date.now();
    const user = await User.findOne({
      $or: [
        { passwordResets: { $elemMatch: { hash: hashedToken, expires: { $gt: now } } } },
        // Host invites and "secure my account" use the single long-lived slot
        { passwordResetToken: hashedToken, passwordResetExpires: { $gt: now } },
      ],
    }).select("+password +passwordResets +passwordResetToken");
 
    if (!user) {
      return res.status(400).json({
        message: "This link has expired or has already been used.",
        code: "INVALID_TOKEN",
      });
    }
 
    // Stop someone resetting to the password they're already using —
    // usually a sign they've misread the email and don't realise
    // nothing changed
    const same = await bcrypt.compare(String(password), user.password ?? "");
    if (same) {
      return res.status(400).json({
        message: "That's your current password. Choose a different one.",
      });
    }
 
    user.password = await bcrypt.hash(String(password), 10);
    // Used: every outstanding reset link for this account stops working
    user.set("passwordResetToken", undefined);
    user.set("passwordResetExpires", undefined);
    user.set("passwordResets", []);
 
    // Every token issued before this moment stops working, on every device.
    // (The old `user.refreshTokens = []` wrote a field that wasn't in the
    // schema, so it did nothing.)
    user.tokenVersion = (user.tokenVersion ?? 0) + 1;
    user.passwordChangedAt = new Date();
    // A reset proves ownership — lift any sign-in lock
    user.set("security.lockUntil", null);
    user.set("security.failedLogins", 0);
    user.set("security.lockCount", 0);
 
    await user.save();
    forgetTokenVersion(user._id);
 
    res.status(200).json({ message: "Password reset successful" });
 
    // Tell them it happened. If it wasn't them, this is how they find
    // out in time to do something about it.
    sendPasswordChangedEmail({
      email: user.email,
      username: user.username,
      at: new Date(),
    }).catch(() => {});
  } catch (err) {
    console.error("[resetPassword]", err);
    res.status(500).json({ message: "Something went wrong. Please try again." });
  }
};
 

// ── GUEST LOCATION — GET /auth/guest-location ──────────────────────────────
// Returns country + currency for unauthenticated visitors based on their IP.
// This proxies Geoapify so the API key is never exposed to the browser.
// Response is intentionally minimal and requires no auth.
export const getGuestLocation = async (req, res) => {
  try {
    const ip = resolveClientIP(req);

    const geo = await getLocationFromIP(ip);

    // Map to supported countries — everything else defaults to Ghana
    let country = "Ghana";
    let currency = "GHS";
    let symbol = "₵";

    if (geo.country?.toLowerCase().includes("nigeria")) {
      country = "Nigeria";
      currency = "NGN";
      symbol = "₦";
    } else if (geo.country?.toLowerCase().includes("ghana")) {
      country = "Ghana";
      currency = "GHS";
      symbol = "₵";
    }

    res.json({
      country,
      currency,
      symbol,
      detectedFrom: geo.country || "unknown",
    });
  } catch (error) {
    // Always return a valid fallback — never a 500 for guests
    res.json({
      country: "Ghana",
      currency: "GHS",
      symbol: "₵",
      detectedFrom: "fallback",
    });
  }
};

// ── GUEST COUNTRY (/auth/guest-country) ───────────────────────────────────
// Priority:
//   1. cf-ipcountry header (instant, Cloudflare CDN — when proxied through CF)
//   2. X-Forwarded-For IP → ip-api.com lookup (Render without CF, ~200ms)
//   3. Ghana fallback (detected: false, frontend won't cache it)
export const getGuestCountry = async (req, res) => {
  // 1. Try Cloudflare header first (zero latency)
  const cfResult = resolveCountryFromCF(req);
  if (cfResult.detected) {
    return res.json(cfResult);
  }

  // 2. Fall back to IP-based detection via free ip-api.com
  // (no API key required, 45 req/min limit — sufficient for our scale)
  try {
    const ip = resolveClientIP(req);
    // Skip loopback / private IPs (dev environment)
    const isPrivate =
      !ip ||
      ip === "::1" ||
      ip.startsWith("127.") ||
      ip.startsWith("192.168.") ||
      ip.startsWith("10.");
    if (!isPrivate) {
      const geoRes = await axios.get(
        `http://ip-api.com/json/${ip}?fields=status,country,countryCode`,
        { timeout: 3000 },
      );
      if (geoRes.data.status === "success") {
        const code = (geoRes.data.countryCode || "").toUpperCase();
        if (code === "NG")
          return res.json({
            country: "Nigeria",
            currency: "NGN",
            symbol: "₦",
            detected: true,
            detectedFrom: `ip-api:${ip}`,
          });
        if (code === "GH")
          return res.json({
            country: "Ghana",
            currency: "GHS",
            symbol: "₵",
            detected: true,
            detectedFrom: `ip-api:${ip}`,
          });
      }
    }
  } catch {
    // ip-api.com unreachable — fall through to default
  }

  // 3. Default to Ghana (detected: false so frontend doesn't cache)
  return res.json({
    country: "Ghana",
    currency: "GHS",
    symbol: "₵",
    detected: false,
    detectedFrom: "fallback",
  });
};

// ── ADMIN: SWITCH COUNTRY VIEW ──────────────────────────────────────────────
// PATCH /auth/admin/country
// Admins call this when they toggle the country dropdown.
// Returns a fresh user object with the selected country/currency applied.
// The country is NOT persisted to DB — it's a session-level preference
// stored in Redux (adminViewCountry).
export const adminSwitchCountry = async (req, res) => {
  try {
    const user = await User.findById(req.user.userId).select(
      "email role loginHistory",
    );
    if (!user || !isAdminEmail(user.email)) {
      return res.status(403).json({ message: "Admin access required" });
    }

    const { country } = req.body;
    const allowed = ["Ghana", "Nigeria"];
    if (!allowed.includes(country)) {
      return res
        .status(400)
        .json({ message: "Country must be 'Ghana' or 'Nigeria'" });
    }

    res.status(200).json({
      user: serializeUser(user, country, true),
      adminViewCountry: country,
    });
  } catch (error) {
    console.error("adminSwitchCountry error:", error);
    res.status(500).json({ message: "Server error" });
  }
};




// ── PATCH /auth/profile — update user profile ─────────────────────────────
export const updateProfile = async (req, res) => {
  try {
    const userId = req.user.userId;
    const {
      // Personal profile
      username,
      phone,
      city,
      state,
      bio,
      gender,
      dateOfBirth,
      profilePicture, // ← Cloudinary URL from avatar upload
      // Store identity
      storeName,
      storeSlug,
      storeCategory,
      storeDescription,
      storeEmail,
      storeWebsite,
      storePhone,
      businessType,
      storeBanner,
      storeLogo, // ← Cloudinary URLs from StoreTab
      // Social
      instagram,
      facebook,
      whatsapp,
      // Store policies
      returnPolicy,
      deliveryPolicy,
      exchangePolicy,
      // Operating hours (full object from StoreTab)
      operatingHours,
      // KYC fields (from KycTab)
      kycDocType,
      kycDocNumber,
      kycDocExpiry,
      kycFrontUrl,
      kycBackUrl,
      kycBizUrl,
      kycBizRegNo,
    } = req.body;

    const allowed = {
      username,
      phone,
      city,
      state,
      bio,
      gender,
      dateOfBirth,
      profilePicture,
      storeName,
      storeSlug,
      storeCategory,
      storeDescription,
      storeEmail,
      storeWebsite,
      storePhone,
      businessType,
      storeBanner,
      storeLogo,
      instagram,
      facebook,
      whatsapp,
      returnPolicy,
      deliveryPolicy,
      exchangePolicy,
      operatingHours,
      kycDocType,
      kycDocNumber,
      kycDocExpiry,
      kycFrontUrl,
      kycBackUrl,
      kycBizUrl,
      kycBizRegNo,
    };

    // Remove undefined so we never overwrite existing values with undefined
    Object.keys(allowed).forEach((k) => {
      if (allowed[k] === undefined) delete allowed[k];
    });

    // Phone numbers: one stored format, whatever was typed. Empty clears
    // WhatsApp / store phone; the main phone can't be cleared.
    for (const field of ["phone", "whatsapp", "storePhone"]) {
      if (allowed[field] === undefined) continue;
      const raw = typeof allowed[field] === "string" ? allowed[field].trim() : "";
      if (!raw) {
        if (field === "phone") delete allowed.phone;
        else allowed[field] = "";
        continue;
      }
      const e164 = normalizePhone(raw, req.body.country);
      if (!e164) {
        return res.status(400).json({ message: "Enter a valid phone number, e.g. 024 123 4567 or +234 803 123 4567.", field });
      }
      allowed[field] = e164;
    }

    // Country switch (app Location screen / top bar, web country picker).
    // Was silently dropped before. Currency is derived server-side so a
    // client can't pair Nigeria with GHS.
    if (req.body.country !== undefined) {
      if (!["Ghana", "Nigeria"].includes(req.body.country)) {
        return res
          .status(400)
          .json({ message: "Country must be 'Ghana' or 'Nigeria'" });
      }
      allowed.country = req.body.country;
      allowed.currency = getCurrencyFromCountry(req.body.country).currency;
      allowed.countryLocked = true;
    }

    const user = await User.findByIdAndUpdate(
      userId,
      { $set: allowed },
      { new: true, runValidators: false }, // runValidators:false — partial update safe
    ).select("-password -loginHistory");

    if (!user) return res.status(404).json({ message: "User not found" });

    res
      .status(200)
      .json({ message: "Profile updated", user: serializeUser(user) });
  } catch (err) {
    logError("updateProfile", err);
    res.status(500).json({ message: "Failed to update profile" });
  }
};




// ── PATCH /auth/password — change password ─────────────────────────────────
export const changePassword = async (req, res) => {
  try {
    const userId = req.user.userId;
    const currentPassword = typeof req.body.currentPassword === "string" ? req.body.currentPassword : "";
    const newPassword = typeof req.body.newPassword === "string" ? req.body.newPassword : "";

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ message: "Both passwords are required" });
    }
    const weakNew = passwordProblem(newPassword);
    if (weakNew) return res.status(400).json({ message: weakNew });

    const user = await User.findById(userId).select("password tokenVersion role");
    if (!user) return res.status(404).json({ message: "User not found" });

    const match = await bcrypt.compare(currentPassword, user.password);
    if (!match)
      // 400, not 401 — a 401 makes the clients think the session expired
      return res.status(400).json({ message: "Current password is incorrect" });

    user.password = await bcrypt.hash(newPassword, 12);
    // Sign out every other device; this one gets fresh tokens below
    user.tokenVersion = (user.tokenVersion ?? 0) + 1;
    user.passwordChangedAt = new Date();
    await user.save();
    forgetTokenVersion(user._id);

    const tokens = issueSession(req, res, user);
    res.status(200).json({ message: "Password changed successfully", ...tokens });
  } catch (err) {
    console.error("changePassword error:", err);
    res.status(500).json({ message: "Failed to change password" });
  }
};

// ── PATCH /auth/notifications — save notification preferences ──────────────
export const updateNotifications = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { notifications } = req.body;

    const user = await User.findByIdAndUpdate(
      userId,
      { $set: { notifications } },
      { new: true },
    ).select("-password -loginHistory");
    if (!user) return res.status(404).json({ message: "User not found" });

    res
      .status(200)
      .json({
        message: "Notification preferences saved",
        user: serializeUser(user),
      });
  } catch (err) {
    res.status(500).json({ message: "Failed to save notifications" });
  }
};

// ── PATCH /auth/payment-details — save payout info ────────────────────────
export const updatePaymentDetails = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { payoutMethod, momoDetails, bankDetails, taxInfo, payoutSchedule } =
      req.body;

    const user = await User.findByIdAndUpdate(
      userId,
      {
        $set: {
          payoutMethod,
          momoDetails,
          bankDetails,
          taxInfo,
          payoutSchedule,
        },
      },
      { new: true },
    ).select("-password -loginHistory");
    if (!user) return res.status(404).json({ message: "User not found" });

    res
      .status(200)
      .json({ message: "Payment details saved", user: serializeUser(user) });
  } catch (err) {
    res.status(500).json({ message: "Failed to save payment details" });
  }
};

// ── PATCH /auth/shipping — save shipping settings ──────────────────────────
export const updateShipping = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { deliveryZones, deliveryPricing, dispatchTime, packagingNotes } =
      req.body;

    const user = await User.findByIdAndUpdate(
      userId,
      {
        $set: { deliveryZones, deliveryPricing, dispatchTime, packagingNotes },
      },
      { new: true },
    ).select("-password -loginHistory");
    if (!user) return res.status(404).json({ message: "User not found" });

    res
      .status(200)
      .json({ message: "Shipping settings saved", user: serializeUser(user) });
  } catch (err) {
    res.status(500).json({ message: "Failed to save shipping settings" });
  }
};




// ── POST /auth/promotion — submit promotional video campaign ───────────────
export const submitPromotion = async (req, res) => {
  try {
    const userId = req.user.userId;
    const {
      title,
      description,
      category,
      promotionType,
      targetRegion,
      targetAudience,
      startDate,
      endDate,
      budget,
      currency,
      contactName,
      contactPhone,
      contactEmail,
      preferredContact,
      videoUrl,
      videoName,
    } = req.body;

    if (!title || !videoUrl || !contactName) {
      return res
        .status(400)
        .json({ message: "Title, video URL and contact name are required" });
    }

    const user = await User.findById(userId)
      .select("username email storeName")
      .lean();
    if (!user) return res.status(404).json({ message: "User not found" });

    // Store promotion record on user document
    await User.findByIdAndUpdate(userId, {
      $push: {
        promotions: {
          title,
          description,
          category,
          promotionType,
          targetRegion,
          targetAudience,
          startDate,
          endDate,
          budget,
          currency,
          contactName,
          contactPhone,
          contactEmail,
          preferredContact,
          videoUrl,
          videoName,
          status: "pending",
          submittedAt: new Date(),
        },
      },
    });

    // Email admin team
    const { sendAdminDirectEmail } = await import("../lib/emailService.js");
    const adminEmail = process.env.ADMIN_EMAIL || process.env.EMAIL_USER;
    if (adminEmail) {
      await sendAdminDirectEmail({
        to: adminEmail,
        name: "SmileBaba Admin",
        subject: `New Promotion Submission — ${title}`,
        message: `
Vendor: ${user.storeName ?? user.username} (${user.email})
Campaign: ${title}
Category: ${category}
Region: ${targetRegion}
Contact: ${contactName} · ${contactPhone} · ${contactEmail}
Budget: ${currency} ${budget || "Not specified"}
Preferred contact: ${preferredContact}

Video: ${videoUrl}

Description:
${description}
        `.trim(),
      });
    }

    res
      .status(201)
      .json({
        message:
          "Promotion submitted successfully. We will review and contact you within 2–3 business days.",
      });
  } catch (err) {
    console.error("submitPromotion error:", err);
    res.status(500).json({ message: "Failed to submit promotion" });
  }
};

// ── OTP: generate, send, verify ────────────────────────────────────────────
// Phone verification is optional — users can use the app without it.
// OTP is stored hashed on the user document for 10 minutes.

function generateOTP() {
  return String(Math.floor(100000 + Math.random() * 900000)); // 6-digit
}

// POST /auth/resend-otp   (signed in)
// Sends a code to the SIGNED-IN user's own phone. It used to take any
// phone number from anyone: a free way to send SMS (at our cost) to every
// registered number, and to learn which numbers had accounts.
export const resendOTP = async (req, res) => {
  try {
    const user = await User.findById(req.user.userId).select("phone country phoneVerified");
    const phone = normalizePhone(user?.phone, user?.country);
    if (!phone) {
      return res.status(400).json({ message: "Add a valid phone number to your profile first." });
    }
    if (user.phoneVerified) return res.status(200).json({ message: "Your phone is already verified." });

    const otp = String(crypto.randomInt(100000, 1000000)); // 6 digits, CSPRNG
    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          otpHash: crypto.createHash("sha256").update(otp).digest("hex"),
          otpExpiry: new Date(Date.now() + 10 * 60 * 1000),
          otpAttempts: 0,
        },
      },
    );

    const { sendSMS } = await import("../lib/smsService.js");
    sendSMS(phone, `SmileBaba verification code: ${otp}. Valid for 10 minutes. Do not share.`)
      .catch((e) => console.error("[OTP SMS]", e.message));

    res.status(200).json({ message: `Code sent to ••••${phone.slice(-4)}` });
  } catch (err) {
    console.error("resendOTP error:", err);
    res.status(500).json({ message: "Failed to send OTP" });
  }
};

// POST /auth/verify-otp  { otp }   (signed in)
export const verifyOTP = async (req, res) => {
  try {
    const otp = String(req.body.otp ?? "").replace(/\D/g, "");
    if (otp.length !== 6) return res.status(400).json({ message: "Enter the 6-digit code." });

    const user = await User.findById(req.user.userId).select("otpHash otpExpiry otpAttempts");
    if (!user) return res.status(404).json({ message: "Account not found" });
    if ((user.otpAttempts ?? 0) >= 5) {
      return res.status(429).json({ message: "Too many attempts. Request a new code." });
    }
    if (!user.otpHash || !user.otpExpiry || new Date(user.otpExpiry) < new Date()) {
      return res.status(400).json({ message: "That code has expired. Request a new one." });
    }

    const incoming = crypto.createHash("sha256").update(otp).digest("hex");
    const match =
      incoming.length === user.otpHash.length &&
      crypto.timingSafeEqual(Buffer.from(incoming), Buffer.from(user.otpHash));
    if (!match) {
      await User.updateOne({ _id: user._id }, { $inc: { otpAttempts: 1 } });
      return res.status(400).json({ message: "Incorrect code" });
    }

    await User.updateOne(
      { _id: user._id },
      { $set: { phoneVerified: true, otpHash: null, otpExpiry: null, otpAttempts: 0 } },
    );
    res.status(200).json({ message: "Phone verified", phoneVerified: true });
  } catch (err) {
    console.error("verifyOTP error:", err);
    res.status(500).json({ message: "Failed to verify OTP" });
  }
};
