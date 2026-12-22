// controllers/marketerController.js
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import Marketer from "../models/marketerModel.js";
import { sendMarketerRegistrationEmails } from "../lib/emailService.js";
import { validateEmail } from "../lib/validateEmail.js";
import crypto from "crypto";
import QRCode from "qrcode";
import { cacheReferralCode } from "../lib/redis.js";
import User from "../models/user.js";
import Purchase from "../models/purchaseModel.js";
import ReferralVisit from "../models/referralVisitModel.js";
import { normalizePhone } from "../lib/phone.js";
import { resolveClientIP } from "../lib/resolveIp.js";
import { fetchMidRate } from "../lib/fxRates.js";
import {
  findActiveMarketer,
  referralLink,
  attachReferral,
  REASON_TEXT,
  REFERRAL_DISCOUNT,
} from "../lib/referral.js";

const cookieOptions = () => {
  const isProd = process.env.NODE_ENV === "production";
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? "none" : "lax",
    path: "/",
  };
};

// ── REGISTER ───────────────────────────────────────────────────────────────
export const registerMarketer = async (req, res) => {
  try {
    const name = typeof req.body.name === "string" ? req.body.name.replace(/[<>]/g, "").trim().slice(0, 80) : "";
    const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const password = typeof req.body.password === "string" ? req.body.password : "";
    const phone = normalizePhone(req.body.phone);

    if (!name || name.length < 2 || !email || !req.body.phone || !password) {
      return res.status(400).json({ message: "All fields are required" });
    }
    if (!phone) {
      return res.status(400).json({ message: "Enter a valid phone number, e.g. 024 123 4567." });
    }
    if (password.length < 8) {
      return res.status(400).json({ message: "Use at least 8 characters for your password." });
    }

    // Validate email — format, disposable domain, DNS MX record
    const emailCheck = await validateEmail(email);
    if (!emailCheck.valid) {
      return res.status(400).json({ message: emailCheck.reason });
    }

    const exists = await Marketer.findOne({ email });
    if (exists) {
      return res.status(409).json({ message: "Email already registered" });
    }

    const hashed = await bcrypt.hash(password, 10);
    const marketer = await Marketer.create({
      name,
      email,
      phone,
      country: String(phone).replace(/\D/g, "").startsWith("234") ? "Nigeria" : "Ghana",
      password: hashed,
    });

    // Warm the Redis cache immediately so first referral lookup is instant
    
    await cacheReferralCode(marketer.referralCode, marketer._id);

    res.status(201).json({
      message: "Marketer registered successfully",
      marketer: serializeMarketer(marketer),
    });

    // Fire welcome email (non-blocking)
    sendMarketerRegistrationEmails({
      name: marketer.name,
      email: marketer.email,
      referralCode: marketer.referralCode,
    }).catch((e) =>
      console.error("[registerMarketer] email error:", e.message),
    );
  } catch (error) {
    console.error("registerMarketer error:", error);
    res.status(500).json({ message: "Registration failed" });
  }
};

// ── LOGIN ──────────────────────────────────────────────────────────────────
export const loginMarketer = async (req, res) => {
  try {
    // Strings only — an object here ({"$ne": null}) used to reach findOne
    const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const password = typeof req.body.password === "string" ? req.body.password : "";
    if (!email || !password) return res.status(400).json({ message: "Invalid credentials" });

    const marketer = await Marketer.findOne({ email });
    if (!marketer)
      return res.status(400).json({ message: "Invalid credentials" });

    const isMatch = await bcrypt.compare(password, marketer.password);
    if (!isMatch)
      return res.status(400).json({ message: "Invalid credentials" });

    if (!marketer.isActive) {
      return res
        .status(403)
        .json({ message: "Account deactivated. Contact support." });
    }

    marketer.lastLogin = new Date();
    await marketer.save();

    const accessToken = jwt.sign(
      { marketerId: marketer._id, role: "marketer" },
      process.env.JWT_ACCESS_SECRET,
      { expiresIn: "24h" },
    );

    const refreshToken = jwt.sign(
      { marketerId: marketer._id },
      process.env.JWT_REFRESH_SECRET,
      { expiresIn: "7d" },
    );

    const opts = cookieOptions();
    res.cookie("marketerAccessToken", accessToken, {
      ...opts,
      maxAge: 24 * 60 * 60 * 1000,
    });
    res.cookie("marketerRefreshToken", refreshToken, {
      ...opts,
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    res.status(200).json({
      message: "Login successful",
      accessToken,
      marketer: serializeMarketer(marketer),
    });
  } catch (error) {
    console.error("loginMarketer error:", error);
    res.status(500).json({ message: "Login failed" });
  }
};

// ── DASHBOARD ──────────────────────────────────────────────────────────────
// Every number here is worked out from the real records (signups attached
// to this marketer, successful payments, commission rows), not from the
// counters, which used to count each renewal as a new referral and never
// went down when a subscription lapsed.
export const getMarketerDashboard = async (req, res) => {
  try {
    const marketer = await Marketer.findById(req.marketer.marketerId).select("-password");
    if (!marketer) return res.status(404).json({ message: "Marketer not found" });
    const id = marketer._id;
    const now = new Date();
    const since30 = new Date(Date.now() - 30 * 86400_000);

    const referredFilter = { $or: [{ "referral.marketer": id }, { "subscription.referredBy": id }] };
    const [signups, activeSubs, payingVendors, visits30, visitsAll, recentSignups] = await Promise.all([
      User.countDocuments(referredFilter),
      User.countDocuments({
        ...referredFilter,
        "subscription.expiresAt": { $gt: now },
        "subscription.plan": { $nin: [null, "Basic"] },
      }),
      // Paying vendors = distinct vendors with a commission row (Purchase rows
      // didn't store marketerId until now, so they can't be used for history)
      Promise.resolve(new Set((marketer.commissions ?? []).map((c) => String(c.vendor))).size),
      ReferralVisit.countDocuments({ marketer: id, createdAt: { $gte: since30 } }),
      ReferralVisit.countDocuments({ marketer: id }),
      User.find(referredFilter)
        .sort({ createdAt: -1 })
        .limit(10)
        .select("username storeName createdAt subscription.plan subscription.expiresAt")
        .lean(),
    ]);

    const sum = (cur, pred) =>
      Math.round(
        marketer.commissions
          .filter((c) => c.currency === cur && pred(c))
          .reduce((t, c) => t + (Number(c.commission) || 0), 0) * 100,
      ) / 100;

    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const weekAgo = new Date(Date.now() - 7 * 86400_000);
    const twoWeeksAgo = new Date(Date.now() - 14 * 86400_000);
    const inRange = (c, from, to = now) => c.createdAt >= from && c.createdAt < to;
    const thisWeekGHS = sum("GHS", (c) => inRange(c, weekAgo));
    const lastWeekGHS = sum("GHS", (c) => inRange(c, twoWeeksAgo, weekAgo));
    const monthReferrals = await User.countDocuments({ ...referredFilter, createdAt: { $gte: monthStart } });

    // ── One currency per marketer: their own country's ─────────────────
    // A Ghana marketer sees cedis, a Nigeria marketer naira. Commission
    // earned in the other currency (a Ghanaian referring a Lagos vendor) is
    // converted at today's mid-market rate so totals stay in one money.
    const currency = marketerCurrency(marketer);
    const other = currency === "GHS" ? "NGN" : "GHS";
    let fx = null;
    try {
      fx = await fetchMidRate(other, currency);
    } catch {
      fx = null;
    }
    const inMine = (pred) => {
      const own = sum(currency, pred);
      const foreign = sum(other, pred);
      return Math.round((own + (fx ? foreign * fx : 0)) * 100) / 100;
    };
    const thisWeek = inMine((c) => inRange(c, weekAgo));
    const lastWeek = inMine((c) => inRange(c, twoWeeksAgo, weekAgo));

    const stats = {
      currency,
      symbol: currency === "NGN" ? "₦" : "₵",
      // Single-currency figures — screens should use these
      monthEarnings: inMine((c) => inRange(c, monthStart)),
      thisWeek,
      totalEarnings: inMine(() => true),
      pendingPayout: inMine((c) => !c.paidOut),
      // True when some foreign-currency commission couldn't be converted
      fxUnavailable: !fx && sum(other, () => true) > 0,
      monthReferrals,
      monthEarningsGHS: sum("GHS", (c) => inRange(c, monthStart)),
      monthEarningsNGN: sum("NGN", (c) => inRange(c, monthStart)),
      thisWeekGHS,
      weekChange: lastWeek > 0 ? Math.round(((thisWeek - lastWeek) / lastWeek) * 100) : 0,
      linkVisits30d: visits30,
      linkVisits: visitsAll,
      signups,
      payingVendors,
      activeSubscriptions: activeSubs,
      totalEarningsGHS: sum("GHS", () => true),
      totalEarningsNGN: sum("NGN", () => true),
      pendingPayoutGHS: sum("GHS", (c) => !c.paidOut),
      pendingPayoutNGN: sum("NGN", (c) => !c.paidOut),
      // Old names, kept for screens that still read them
      totalReferrals: payingVendors,
      activeReferrals: activeSubs,
    };

    const recentCommissions = [...marketer.commissions]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 20);

    // First name + initial only — marketers shouldn't see full customer details
    const shortName = (u) => {
      const n = String(u.storeName || u.username || "New vendor").trim();
      const [first, second] = n.split(/\s+/);
      return second ? `${first} ${second[0]}.` : first;
    };

    res.status(200).json({
      marketer: serializeMarketer(marketer),
      referral: { code: marketer.referralCode, link: referralLink(marketer.referralCode) },
      stats,
      recentCommissions,
      recentSignups: recentSignups.map((u) => ({
        name: shortName(u),
        joinedAt: u.createdAt,
        plan: u.subscription?.expiresAt && new Date(u.subscription.expiresAt) > now ? u.subscription?.plan ?? null : null,
      })),
      payouts: [...(marketer.payouts ?? [])].sort((a, b) => b.at - a.at).slice(0, 10),
    });
  } catch (error) {
    console.error("getMarketerDashboard:", error.message);
    res.status(500).json({ message: "Failed to load dashboard" });
  }
};

// ── GET /marketers/me/referral — link, QR code, share text ────────────────
export const getMyReferral = async (req, res) => {
  try {
    const m = await Marketer.findById(req.marketer.marketerId).select("name referralCode isActive").lean();
    if (!m) return res.status(404).json({ message: "Marketer not found" });
    const link = referralLink(m.referralCode);
    const qr = await QRCode.toDataURL(link, { margin: 1, width: 480, errorCorrectionLevel: "M" });
    res.json({
      code: m.referralCode,
      link,
      qr,
      shareText: `Sell on SmileBaba Hub and get ${Math.round(REFERRAL_DISCOUNT * 100)}% off your first plan with my link: ${link}`,
      active: m.isActive,
    });
  } catch (error) {
    console.error("getMyReferral:", error.message);
    res.status(500).json({ message: "Couldn't load your link" });
  }
};

// ── VALIDATE REFERRAL LINK/CODE (public) ──────────────────────────────────
// GET /marketers/referral/:code/validate[?visit=1]
// The /r/<code> page calls this with ?visit=1 to count the visit. Returns
// both response shapes the website has used, so nothing reads "undefined".
export const validateReferralCode = async (req, res) => {
  try {
    const marketer = await findActiveMarketer(req.params.code);
    if (!marketer) {
      return res.status(404).json({ valid: false, message: "This referral link isn't valid." });
    }

    if (req.query.visit === "1") {
      const salt = process.env.JWT_ACCESS_SECRET || "salt";
      const visitor = crypto
        .createHash("sha256")
        .update(`${salt}:${resolveClientIP(req) ?? ""}:${req.headers["user-agent"] ?? ""}`)
        .digest("hex")
        .slice(0, 32);
      ReferralVisit.updateOne(
        { marketer: marketer._id, visitor, day: new Date().toISOString().slice(0, 10) },
        { $setOnInsert: { marketer: marketer._id, visitor, day: new Date().toISOString().slice(0, 10) } },
        { upsert: true },
      ).catch(() => {});
    }

    const firstName = String(marketer.name).split(/\s+/)[0];
    res.status(200).json({
      valid: true,
      code: marketer.referralCode,
      marketerName: firstName,
      discount: Math.round(REFERRAL_DISCOUNT * 100),
      marketer: { name: firstName, referralCode: marketer.referralCode },
    });
  } catch (error) {
    res.status(500).json({ message: "Validation failed" });
  }
};

// ── POST /marketers/referral/claim  { ref } (signed-in user) ──────────────
// The website calls this after login/signup when a referral link was
// opened earlier; the subscription page calls it when someone pastes a
// link or code. Rules in lib/referral.js.
export const claimReferral = async (req, res) => {
  try {
    const ref = typeof req.body?.ref === "string" ? req.body.ref : "";
    if (!ref) return res.status(400).json({ message: "Paste a referral link or code." });
    const result = await attachReferral(req.user.userId, ref, req.body?.source === "code" ? "code" : "link");
    if (!result.ok) {
      const status = result.reason === "INVALID_CODE" ? 404 : 409;
      return res.status(status).json({ ok: false, code: result.reason, message: REASON_TEXT[result.reason] ?? "Couldn't apply that referral." });
    }
    res.json({
      ok: true,
      already: !!result.already,
      marketerName: String(result.marketer?.name ?? "").split(/\s+/)[0],
      discount: Math.round(REFERRAL_DISCOUNT * 100),
      message: result.already
        ? "This referral is already linked to your account."
        : `Referral applied. You'll get ${Math.round(REFERRAL_DISCOUNT * 100)}% off your first paid plan.`,
    });
  } catch (error) {
    console.error("claimReferral:", error.message);
    res.status(500).json({ message: "Couldn't apply that referral." });
  }
};

// ── GET /marketers/referral/mine (signed-in user) ─────────────────────────
// What the subscription page shows: who referred me, and is the discount
// still available (only before the first paid plan).
export const myReferralStatus = async (req, res) => {
  try {
    const user = await User.findById(req.user.userId).select("referral subscription.referredBy").lean();
    const mid = user?.referral?.marketer ?? user?.subscription?.referredBy ?? null;
    if (!mid) return res.json({ referred: false });
    const m = await Marketer.findById(mid).select("name isActive").lean();
    const paid = await Purchase.exists({ user: req.user.userId, status: "successful", amount: { $gt: 0 } });
    res.json({
      referred: true,
      marketerName: m ? String(m.name).split(/\s+/)[0] : null,
      discountAvailable: Boolean(m?.isActive) && !paid,
      discount: Math.round(REFERRAL_DISCOUNT * 100),
    });
  } catch {
    res.status(500).json({ message: "Couldn't load referral" });
  }
};

// ── UPDATE PAYOUT DETAILS ──────────────────────────────────────────────────
export const updatePayoutDetails = async (req, res) => {
  try {
    const t = (v, n) => (typeof v === "string" ? v.replace(/[<>]/g, "").trim().slice(0, n) : "");
    const payoutMethod = ["momo", "bank"].includes(req.body.payoutMethod) ? req.body.payoutMethod : null;
    if (!payoutMethod) return res.status(400).json({ message: "Choose Mobile Money or Bank." });
    const accountName = t(req.body.accountName, 80);
    const bankOrNetwork = t(req.body.bankOrNetwork, 60);
    let accountNumber = t(req.body.accountNumber, 30);
    if (!accountName || !bankOrNetwork || !accountNumber) {
      return res.status(400).json({ message: "Fill in the name, network/bank and number." });
    }
    if (payoutMethod === "momo") {
      // MoMo numbers: same cleanup as everywhere else (spaces, +233, etc.)
      const e164 = normalizePhone(accountNumber);
      if (!e164) return res.status(400).json({ message: "Enter a valid Mobile Money number, e.g. 024 123 4567." });
      accountNumber = e164;
    } else {
      accountNumber = accountNumber.replace(/[\s-]/g, "");
      if (!/^\d{6,20}$/.test(accountNumber)) return res.status(400).json({ message: "Enter a valid account number (digits only)." });
    }

    await Marketer.updateOne(
      { _id: req.marketer.marketerId },
      { $set: { payoutMethod, payoutDetails: { accountName, accountNumber, bankOrNetwork } } },
    );
    res.status(200).json({ message: "Payout details updated" });
  } catch (error) {
    res.status(500).json({ message: "Update failed" });
  }
};

// ── Shared helper (kept for older callers) ────────────────────────────────
// Now the same lookup as lib/referral.js, which also re-checks isActive on
// the cached path (a deactivated marketer used to keep earning) and
// accepts a pasted link as well as a code.
export async function findMarketerByCode(code) {
  return findActiveMarketer(code);
}

// Marketer's own currency: stored country, else their phone's country code
export function marketerCurrency(m) {
  const c = String(m?.country ?? "").toLowerCase();
  if (c.startsWith("nig")) return "NGN";
  if (c.startsWith("gha")) return "GHS";
  return String(m?.phone ?? "").replace(/\D/g, "").startsWith("234") ? "NGN" : "GHS";
}

// ── Serializer ────────────────────────────────────────────────────────────
function serializeMarketer(m) {
  return {
    currency: marketerCurrency(m),
    country: marketerCurrency(m) === "NGN" ? "Nigeria" : "Ghana",
    _id: m._id,
    name: m.name,
    email: m.email,
    phone: m.phone,
    referralCode: m.referralCode,
    referralLink: m.referralCode ? referralLink(m.referralCode) : null,
    totalReferrals: m.totalReferrals,
    activeReferrals: m.activeReferrals,
    totalEarningsGHS: m.totalEarningsGHS,
    totalEarningsNGN: m.totalEarningsNGN,
    pendingPayoutGHS: m.pendingPayoutGHS,
    pendingPayoutNGN: m.pendingPayoutNGN,
    payoutMethod: m.payoutMethod,
    isActive: m.isActive,
    createdAt: m.createdAt,
  };
}
