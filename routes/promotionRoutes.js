import crypto from "crypto";
// backend/routes/promotionRoutes.js
//
// Public promotion routes. Same as before, PLUS:
//   - /submit now fires the confirmation email after creating the promo
//   - all env checks happen at request time so a missing FLW key can't crash boot

import express from "express";

import Promotion from "../models/promotion.js";
import { authenticate } from "../middleware/authMiddleWare.js";
import { tiersFor, tierFor } from "../config/promoPricing.js";
import {
  getOverviewStats,
  getPublicStats,
} from "../services/promotionStats.js";
import { sendPromotionSubmittedEmail } from "../services/email.js";
import { readAccessToken, verifyAccessToken } from "../lib/authToken.js";
import { fetchMidRate } from "../lib/fxRates.js";
import { resolveClientIP } from "../lib/resolveIp.js";
import {
  initializeGatewayPayment,
  verifyGatewayPayment,
  getCountryCode,
  paymentMatches,
} from "../lib/paymentGateway.js";

const router = express.Router();

// ═══════════════════════════════════════════════════════════════════════
// GET /promote/pricing
// ═══════════════════════════════════════════════════════════════════════
router.get("/pricing", async (req, res) => {
  try {
    // Dollars for everyone. `local` is a rough guide only (today's rate)
    const local = req.query.country === "Nigeria" ? "NGN" : req.query.country === "Ghana" ? "GHS" : null;
    let rate = null;
    if (local) rate = await fetchMidRate("USD", local).catch(() => null);
    res.json({
      tiers: tiersFor().map((t) => ({
        ...t,
        ...(rate ? { localEstimate: { currency: local, amount: Math.ceil(t.price * rate) } } : {}),
      })),
      currency: "USD",
    });
  } catch (err) {
    console.error("[promote/pricing]", err);
    res.status(500).json({ message: "Something went wrong. Please try again." });
  }
});

// ═══════════════════════════════════════════════════════════════════════
// GET /promote/stats
// ═══════════════════════════════════════════════════════════════════════
router.get("/stats", async (req, res) => {
  try {
    res.json(await getPublicStats());
  } catch (err) {
    console.error("[promote/stats]", err);
    res.status(500).json({ message: "Something went wrong. Please try again." });
  }
});


// ═══════════════════════════════════════════════════════════════════════
// GET /promote/active   (public)
//
// Replace the existing /active handler in routes/promotionRoutes.js
// with this one. Adds:
//   - Pagination (page + limit up to 60)
//   - Category filter
//   - Optional status filter (default "live", can also fetch "expired"
//     for a "recently ended" section if you want it later)
//   - Total count in response for pagination UI
//
// Homepage keeps working — it passes only `limit`.
// ═══════════════════════════════════════════════════════════════════════
 
router.get("/active", async (req, res) => {
  try {
    const page   = Math.max(1, parseInt(req.query.page,  10) || 1);
    const limit  = Math.min(60, parseInt(req.query.limit, 10) || 12);
    const skip   = (page - 1) * limit;
 
    const status   = req.query.status   || "live";
    const country  = req.query.country;
    const category = req.query.category;
    const tier     = req.query.tier;
    const search   = req.query.search;
  
 
    const filter = { status };
    if (country)  filter.country  = country;
    if (category) filter.category = category;
    if (tier)     filter.tier     = tier;
    if (search) {
      filter.$or = [
        { businessName: { $regex: search, $options: "i" } },
        { title:        { $regex: search, $options: "i" } },
        { description:  { $regex: search, $options: "i" } },
      ];
    }
 
    // Sort: live promotions first by go-live date, then by createdAt
    const sort = status === "live"
      ? { liveAt: -1, createdAt: -1 }
      : { expiresAt: -1, createdAt: -1 };
 
    const [promotions, total, categories] = await Promise.all([
      Promotion.find(filter)
        .sort(sort)
        .skip(skip).limit(limit)
        .select("businessName contactName title description videoUrl coverImage thumbnailUrl category tier country liveAt expiresAt views")
        .lean(),
      Promotion.countDocuments(filter),
      // Also return distinct categories currently in play — for filter UI
      Promotion.distinct("category", { status }).then((arr) => arr.filter(Boolean)),
    ]);
 
    res.json({
      promotions,
      categories,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    console.error("[promote/active]", err);
    res.status(500).json({ message: "Something went wrong. Please try again." });
  }
});




// ═══════════════════════════════════════════════════════════════════════
// GET /promote/admin-stats
// ═══════════════════════════════════════════════════════════════════════
router.get("/admin-stats", authenticate, async (req, res) => {
  try {
    if (req.user?.role !== "admin")
      return res.status(403).json({ message: "Admin only" });
    const filter = {};
    if (req.query.country) filter.country = req.query.country;
    res.json(await getOverviewStats(filter));
  } catch (err) {
    console.error("[promote/admin-stats]", err);
    res.status(500).json({ message: "Something went wrong. Please try again." });
  }
});




// ═══════════════════════════════════════════════════════════════════════
// GET /promote/my
// ═══════════════════════════════════════════════════════════════════════
router.get("/my", authenticate, async (req, res) => {
  try {
    // Resolve user id from whatever shape auth middleware set
    const userId =
      req.user?._id ?? req.user?.id ?? req.user?.userId ?? req.auth?.userId;
    if (!userId) return res.status(401).json({ message: "Not authenticated" });

    const promotions = await Promotion.find({ userId })
      .sort({ createdAt: -1 })
      .lean();
    res.json({ promotions });
  } catch (err) {
    res.status(500).json({ message: "Something went wrong. Please try again." });
  }
});





// ═══════════════════════════════════════════════════════════════════════
// POST /promote/submit   → sends confirmation email
// ═══════════════════════════════════════════════════════════════════════
router.post("/submit", authenticate, async (req, res) => {
  try {
    const userId =
      req.user?._id ?? req.user?.id ?? req.user?.userId ?? req.auth?.userId;
    if (!userId) {
      console.error("[promote/submit] no user id on req.user =", req.user);
      return res.status(401).json({ message: "Not authenticated" });
    }

    const {
      tier,
      businessName,
      contactName,
      contactEmail,
      contactPhone,
      preferredContact,
      title,
      description,
      category,
      promotionType,
      targetRegion,
      targetAudience,
      startDate,
      videoUrl,
      videoName,
      coverImage,
      thumbnailUrl,
      videoDuration,
      country: countryFromBody,
    } = req.body;

    // Required fields
    const missing = [];
    if (!tier) missing.push("tier");
    if (!title) missing.push("title");
    if (!contactEmail) missing.push("contactEmail");
    if (!contactPhone) missing.push("contactPhone");
    if (!videoUrl) missing.push("videoUrl");
    if (missing.length) {
      return res.status(400).json({
        message: `Missing required field${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}`,
      });
    }

    // Resolve tier + country
    const country = countryFromBody || req.user.country || "Ghana";
    const t = tierFor(tier, country);
    if (!t) return res.status(400).json({ message: `Unknown tier: ${tier}` });

    // Create
    const promotion = await Promotion.create({
      userId,

      businessName: businessName || contactName || "",
      contactName,
      contactEmail: contactEmail.toLowerCase(),
      contactPhone,
      preferredContact,

      title,
      description,
      category,
      promotionType,
      targetRegion,
      targetAudience,
      startDate: startDate ? new Date(startDate) : undefined,

      coverImage,
      videoUrl,
      videoName,
      thumbnailUrl,
      videoDuration,

      tier,
      amount: t.amount,
      currency: "USD",
      priceUsd: t.amount,
      country,
      days: t.days,
      channels: t.channels,

      status: "submitted",
      submittedIp: resolveClientIP(req),
    });

    // ─── Send confirmation email (non-blocking) ──────────────────────
    // Fire and log — never fail the submission if email hiccups.
    sendPromotionSubmittedEmail({
      to: promotion.contactEmail,
      promotion,
    }).catch((e) => console.error("[promote/submit] email failed:", e.message));

    res.status(201).json({ promotion });
  } catch (err) {
    console.error("[promote/submit]", err);
    res.status(500).json({ message: "Something went wrong. Please try again." });
  }
});





// ═══════════════════════════════════════════════════════════════════════
// POST /promote/:id/pay
// ═══════════════════════════════════════════════════════════════════════
router.post("/:id/pay", authenticate, async (req, res) => {
  try {
    const userId =
      req.user?._id ?? req.user?.id ?? req.user?.userId ?? req.auth?.userId;
    if (!userId) return res.status(401).json({ message: "Not authenticated" });

    const promo = await Promotion.findById(req.params.id);
    if (!promo) return res.status(404).json({ message: "Promotion not found" });

    if (String(promo.userId) !== String(userId) && req.user.role !== "admin") {
      return res
        .status(403)
        .json({ message: "You can only pay for your own promotions" });
    }
    if (promo.status !== "payment_pending") {
      return res.status(409).json({
        message: `Cannot pay — promotion is "${promo.status}" (must be payment_pending)`,
      });
    }
    const frontendUrl = (
      process.env.NEXT_PUBLIC_APP_URL ??
      process.env.FRONTEND_URL ??
      "https://www.smilebabahub.com"
    ).replace(/\/+$/, "");
    const txRef = `promo_${promo._id}_${Date.now()}`;

    // Use surgical update — same reason as admin PATCH: legacy records
    // might miss required fields and full-doc save would blow up.
    await Promotion.findByIdAndUpdate(
      promo._id,
      { $set: { paymentRef: txRef } },
      { runValidators: false },
    );

    // Charge in the advertiser's own money (mobile money works) at today's
    // rate, or in dollars by card if they choose. Re-priced on every press
    // of Pay, so a stale rate is never reused.
    const priceUsd = promo.priceUsd ?? (promo.currency === "USD" ? promo.amount : null);
    let chargeAmount = promo.amount;
    let chargeCurrency = promo.currency;
    let fxRate = null;
    if (priceUsd != null) {
      const wantsUsd = String(req.body?.payIn ?? "").toUpperCase() === "USD";
      const local = promo.country === "Nigeria" ? "NGN" : "GHS";
      if (wantsUsd) {
        chargeAmount = priceUsd;
        chargeCurrency = "USD";
      } else {
        fxRate = await fetchMidRate("USD", local).catch(() => null);
        if (!fxRate) {
          return res.status(503).json({ message: "Couldn't get today's exchange rate. Try again, or pay in USD by card." });
        }
        chargeAmount = Math.ceil(priceUsd * fxRate);
        chargeCurrency = local;
      }
    }
    await Promotion.findByIdAndUpdate(
      promo._id,
      { $set: { amount: chargeAmount, currency: chargeCurrency, priceUsd: priceUsd ?? undefined, fxRate } },
      { runValidators: false },
    );
    promo.amount = chargeAmount;
    promo.currency = chargeCurrency;

    const payload = {
      tx_ref: txRef,
      amount: chargeAmount,
      currency: chargeCurrency,
      redirect_url: `${frontendUrl}/promote/success?ref=${txRef}`,
      payment_options: chargeCurrency === "USD" ? "card" : "card,mobilemoneyghana,mobilemoney,banktransfer",
      customer: {
        email: promo.contactEmail || req.user.email,
        phonenumber: promo.contactPhone || req.user.phone,
        name: promo.businessName || promo.contactName || req.user.username,
      },
      customizations: {
        title: "SmileBabaHub Promotion",
        description: `${promo.tier} — ${promo.title}`,
        logo: `${frontendUrl}/logo.png`,
      },
      meta: { purpose: "promotion", promotionId: String(promo._id), userId: String(userId) },
    };

    // Shared gateway: works with FLW_SECRET_KEY_GH / _NG, not only the
    // bare FLW_SECRET_KEY this route used to insist on ("Payment provider
    // not configured" whenever only the per-country keys were set).
    let paymentLink;
    try {
      ({ paymentLink } = await initializeGatewayPayment({
        countryCode: getCountryCode(chargeCurrency, promo.country),
        payload,
      }));
    } catch (e) {
      console.error("[promote/pay] Flutterwave error:", e.response?.data ?? e.message);
      return res.status(502).json({ message: "Could not start payment. Please try again." });
    }

    res.json({ status: "redirect", checkoutUrl: paymentLink, paymentLink, txRef, amount: chargeAmount, currency: chargeCurrency, priceUsd });
  } catch (err) {
    console.error("[promote/:id/pay]", err);
    res.status(500).json({ message: "Could not start payment. Please try again." });
  }
});




// ═══════════════════════════════════════════════════════════════════════
// POST /promote/verify
// ═══════════════════════════════════════════════════════════════════════
router.post("/verify", async (req, res) => {
  try {
    const ref = req.body.txRef ?? req.body.tx_ref ?? req.body.ref;
    if (typeof ref !== "string" || !ref.startsWith("promo_")) {
      return res.status(400).json({ message: "txRef required" });
    }

    const promo = await Promotion.findOne({ paymentRef: ref });
    if (!promo) return res.status(404).json({ message: "Promotion not found" });

    if (["paid", "live"].includes(promo.status)) {
      return res.json({ status: promo.status, promotion: promo });
    }

    const verifyId = req.body.transactionId ?? req.body.transaction_id ?? req.body.id ?? ref;
    let payment;
    try {
      payment = await verifyGatewayPayment({
        countryCode: getCountryCode(promo.currency, promo.country),
        transactionId: verifyId,
      });
    } catch (e) {
      console.warn("[promote/verify] lookup failed:", e.response?.data?.message ?? e.message);
      return res.status(200).json({ status: "pending" });
    }

    const match = paymentMatches(payment, {
      txRef: ref, amount: promo.amount, currency: promo.currency,
    });
    if (!match.ok) {
      console.error("[promote/verify]", promo._id, match.reason);
      // Was: { message, vData } — the raw Flutterwave response, including
      // customer details, went straight back to the browser
      return res.status(400).json({ message: "Payment verification failed", code: match.code });
    }

    // Atomic: only flips once, whoever gets here first
    const updated = await Promotion.findOneAndUpdate(
      { _id: promo._id, status: { $nin: ["paid", "live"] } },
      { $set: { status: "paid", paidAt: new Date(), flwTxId: String(payment.id) } },
      { new: true, runValidators: false },
    );
    res.json({ status: "paid", promotion: updated ?? (await Promotion.findById(promo._id)) });
  } catch (err) {
    console.error("[promote/verify]", err);
    res.status(500).json({ message: "Verification failed" });
  }
});

// Exported so the single Flutterwave webhook URL (routes/flutterwaveWebhook.js)
// can hand promotion payments here.
export async function promotionWebhook(req, res) {
  try {
    // Accept the hash under any of the names used across the codebase.
    // Before, only FLW_WEBHOOK_HASH was checked — which isn't set on
    // Render (everything else uses FLW_WEBHOOK_SECRET*) — so every promo
    // webhook was 401'd and paid promos never auto-flipped to "paid".
    const signature = String(req.headers["verif-hash"] ?? "");
    const secrets = [
      process.env.FLW_WEBHOOK_HASH,
      process.env.FLW_WEBHOOK_SECRET,
      process.env.FLW_WEBHOOK_SECRET_GH,
      process.env.FLW_WEBHOOK_SECRET_NG,
      process.env.FLW_WEBHOOK_SECRET_INTL,
    ].filter(Boolean);
    const ok = secrets.some((sec) => {
      const a = Buffer.from(signature);
      const b = Buffer.from(sec);
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    });
    if (!ok) {
      return res.status(401).json({ message: "Invalid signature" });
    }
    const event = req.body;
    if (
      event?.event === "charge.completed" &&
      event.data?.status === "successful" &&
      typeof event.data.tx_ref === "string" &&
      event.data.tx_ref.startsWith("promo_")
    ) {
      const promo = await Promotion.findOne({ paymentRef: event.data.tx_ref });
      if (promo && !["paid", "live"].includes(promo.status)) {
        // Re-check with Flutterwave: amount, currency and reference
        const payment = await verifyGatewayPayment({
          countryCode: getCountryCode(promo.currency, promo.country),
          transactionId: event.data.id,
        });
        const match = paymentMatches(payment, {
          txRef: promo.paymentRef, amount: promo.amount, currency: promo.currency,
        });
        if (match.ok) {
          await Promotion.findOneAndUpdate(
            { _id: promo._id, status: { $nin: ["paid", "live"] } },
            { $set: { status: "paid", paidAt: new Date(), flwTxId: String(payment.id) } },
            { runValidators: false },
          );
        } else {
          console.error("[promote/webhook]", promo._id, match.reason);
        }
      }
    }
    res.sendStatus(200);
  } catch (err) {
    console.error("[promote/webhook]", err);
    res.sendStatus(500);
  }
}
router.post("/webhook", promotionWebhook);



// ═══════════════════════════════════════════════════════════════════════
// // GET /promote/:id
//
// Replace the existing handler at the bottom of routes/promotionRoutes.js
// with this version. Changes:
//   - Public users: only see live/expired (view count still increments)
//   - Signed-in owner: sees THEIR own campaign at any status
//   - Admin: sees anything
//
// The route stays public (no `authenticate` middleware) so it doesn't
// break the ActivePromotions component and homepage flow — but it
// OPTIONALLY reads the token if present to expand visibility.
// ═══════════════════════════════════════════════════════════════════════
router.get("/:id", async (req, res) => {
  try {
    const promo = await Promotion.findById(req.params.id).lean();
    if (!promo) return res.status(404).json({ message: "Not found" });

    // Publicly viewable statuses
    if (["live", "expired"].includes(promo.status)) {
      Promotion.updateOne({ _id: promo._id }, { $inc: { views: 1 } }).catch(
        () => {},
      );
      return res.json({ promotion: promo });
    }

    // Try to identify the caller via optional Bearer token
    let callerId = null;
    let callerRole = null;
    // Was verified with JWT_SECRET (tokens are signed with
    // JWT_ACCESS_SECRET), so owners could never see their own pending
    // campaign here. Header or cookie, same check as everywhere else.
    const raw = readAccessToken(req);
    if (raw) {
      try {
        const decoded = await verifyAccessToken(raw);
        callerId = decoded.userId;
        callerRole = decoded.role;
      } catch {
        // Invalid token — fall through to 404
      }
    }

    // Owner sees their own campaign at any status
    if (callerId && String(promo.userId) === String(callerId)) {
      return res.json({ promotion: promo });
    }

    // Admin sees anything
    if (callerRole === "admin") {
      return res.json({ promotion: promo });
    }

    // Everyone else — pretend it doesn't exist
    return res.status(404).json({ message: "Not found" });
  } catch (err) {
    console.error("[promote/:id]", err);
    res.status(500).json({ message: "Something went wrong. Please try again." });
  }
});

export default router;
