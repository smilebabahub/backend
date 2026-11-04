import { logError } from "../lib/errorLog.js";
import User from "../models/user.js";
import Marketer from "../models/marketerModel.js";
import Purchase from "../models/purchaseModel.js";
import Notification from "../models/notificationModel.js";
import { PRICING, PLAN_NAMES } from "../config/pricing.js";
import { findMarketerByCode } from "./marketerController.js";
import {
  attachReferral,
  attributedMarketerId,
  hasPaidSubscription,
  findActiveMarketer,
} from "../lib/referral.js";
import {
  initializeGatewayPayment,
  verifyGatewayPayment,
  verifyWebhookSignature,
} from "../lib/paymentGateway.js";
import { publish, CHANNELS, safeRedis } from "../lib/redis.js";
import {
  sendSubscriptionEmails,
  sendSubscriptionReceipt,
  sendBoostReceipt,
} from "../lib/emailService.js";
import { pushToUser } from "../lib/socketHandler.js";

const REFERRAL_DISCOUNT = 0.15; // 15% commission to marketer, 15% discount to vendor

// Plan tier order — higher index = higher plan
const PLAN_TIERS = ["Basic", "standard", "popular", "premium"];

function planTier(planId) {
  return PLAN_TIERS.indexOf(planId ?? "Basic");
}

function applyDiscount(amount, hasReferral) {
  if (!hasReferral || amount === 0) return amount;
  return +(amount * (1 - REFERRAL_DISCOUNT)).toFixed(2);
}

// ── Record every payment attempt (success or failure) for admin visibility ───
// Called by verifyPayment for ALL outcomes so admin can see failed payments.
async function recordPaymentAttempt({
  txRef,
  userId,
  planId,
  billingCycle,
  payment,
  status,
  failureReason = null,
  marketerId = null,
}) {
  try {
    const title = `${PLAN_NAMES[planId] ?? planId} ${
      billingCycle === "monthly" ? "Monthly" : "Yearly"
    } Plan`;

    await Purchase.findOneAndUpdate(
      { txRef },
      {
        $setOnInsert: { createdAt: new Date() },
        $set: {
          user: userId || null,
          txRef,
          type: "subscription",
          transactionId: String(payment?.id ?? ""),
          title,
          planId,
          billingCycle,
          amount: payment?.amount ?? 0,
          currency: payment?.currency ?? "GHS",
          status, // "successful" | "failed" | "pending"
          failureReason: failureReason, // human-readable reason for admin
          periodStart: null,
          periodEnd: null,
          marketerId: marketerId ?? null,
          gatewayMeta: payment ?? null,
        },
      },
      { upsert: true, new: true },
    );
  } catch (e) {
    console.error("[recordPaymentAttempt] error:", e.message);
  }
}

// ── Idempotent subscription activation ───────────────────────────────────────
// Uses upsert on txRef so double-calls (verify + webhook) never create duplicates.
async function activateSubscription({
  userId,
  planId,
  billingCycle,
  payment,
  txRef,
  marketerId,
  freeActivation = false, // true when amount === 0 — skip commission
}) {
  // ── Atomic idempotency claim ────────────────────────────────────────
  // Verify (browser redirect) and the webhook usually arrive within a
  // second of each other. The old "findOne then do the work" let both
  // through. Flipping the Purchase to "successful" in ONE operation means
  // exactly one caller wins; txRef has a unique index, so a racing insert
  // throws E11000 and lands in the catch as "already processed".
  if (!txRef) throw new Error("activateSubscription: txRef required");
  let previous;
  try {
    previous = await Purchase.findOneAndUpdate(
      { txRef, status: { $ne: "successful" } },
      { $set: { status: "successful", user: userId, type: "subscription" }, $setOnInsert: { txRef } },
      { upsert: true, new: false },
    ).lean();
  } catch (e) {
    if (e?.code === 11000) {
      const done = await Purchase.findOne({ txRef }).lean();
      console.log(`[activateSubscription] txRef ${txRef} already processed — skipping`);
      return done?.periodEnd;
    }
    throw e;
  }
  if (previous?.status === "successful") return previous.periodEnd; // defensive

  const now = new Date();
  // Renewing early used to throw away the days left; extend from the
  // current expiry when it's still in the future.
  const current = await User.findById(userId).select("subscription.expiresAt subscription.referredBy referral").lean();
  const curExp = current?.subscription?.expiresAt ? new Date(current.subscription.expiresAt) : null;
  const base = curExp && curExp > now ? curExp : now;
  const expiresAt =
    billingCycle === "monthly"
      ? new Date(new Date(base).setMonth(base.getMonth() + 1))
      : new Date(new Date(base).setFullYear(base.getFullYear() + 1));

  const title = `${PLAN_NAMES[planId] ?? planId} ${
    billingCycle === "monthly" ? "Monthly" : "Yearly"
  } Plan`;

  // Update subscription — preserve admin role if already set.
  // Fetch current role first to avoid the aggregation pipeline syntax
  // (findByIdAndUpdate doesn't support array pipelines without extra options).
  const currentUser = await User.findById(userId).select("role").lean();
  const newRole = currentUser?.role === "admin" ? "admin" : "vendor";

  await User.findByIdAndUpdate(userId, {
    $set: {
      role: newRole,
      isSubscribed: true,
      subscription: {
        plan: planId,
        billingCycle,
        price: payment.amount,
        currency: payment.currency,
        startedAt: now,
        expiresAt,
        // Never wipe an existing attribution (e.g. marketer paused)
        referredBy: marketerId ?? current?.subscription?.referredBy ?? null,
        status: "active",
      },
    },
  });

  // Upsert on txRef — safe to call twice (verify + webhook)
  await Purchase.findOneAndUpdate(
    { txRef },
    {
      $setOnInsert: { createdAt: now },
      $set: {
        user: userId,
        txRef,
        type: "subscription",
        transactionId: String(payment.id ?? ""),
        title,
        planId,
        billingCycle,
        amount: payment.amount,
        currency: payment.currency,
        status: "successful",
        periodStart: now,
        periodEnd: expiresAt,
        marketerId: marketerId ?? null,
        gatewayMeta: payment,
      },
    },
    { upsert: true, new: true },
  );

  // Bust admin overview cache so revenue updates immediately
  safeRedis((c) =>
    Promise.all([
      c.del("admin:overview:all"),
      c.del("admin:overview:Ghana"),
      c.del("admin:overview:Nigeria"),
    ]),
  ).catch(() => {});

  // Notification (deduped by key)
  await Notification.findOneAndUpdate(
    { dedupeKey: `activated-${txRef}` },
    {
      user: userId,
      type: "subscription_activated",
      title: "Subscription activated",
      message: `Your ${title} is now active. Post listings and boost products.`,
      actionUrl: "/vendor/dashboard",
      actionLabel: "Go to dashboard",
      dedupeKey: `activated-${txRef}`,
    },
    { upsert: true },
  );

  // Push real-time notification to user's bell (if they're online)
  pushToUser(userId, "new_notification", {});

  // Marketer commission — skip for free plan activations.
  // Paid on EVERY paid subscription payment by a referred vendor (renewals
  // included), as the marketer page promises. The 15% DISCOUNT is the part
  // that's first-paid-plan-only — that's decided in initializePayment.
  if (marketerId && !freeActivation) {
    // Was: Purchase.findOne({ "commissions.txRef": txRef }) — but
    // commissions live on the Marketer, so that never matched and every
    // verify + webhook pair paid the commission twice. The guard is now
    // inside the update itself: it only matches if this txRef isn't
    // already in the marketer's commissions.
    {
      const originalPrice = PRICING[planId][billingCycle][payment.currency];
      const commission = +(originalPrice * REFERRAL_DISCOUNT).toFixed(2);
      const earningsField =
        payment.currency === "NGN" ? "totalEarningsNGN" : "totalEarningsGHS";
      const pendingField =
        payment.currency === "NGN" ? "pendingPayoutNGN" : "pendingPayoutGHS";

      const credited = await Marketer.updateOne(
        { _id: marketerId, "commissions.txRef": { $ne: txRef } },
        {
        // totalReferrals / activeReferrals are no longer bumped here: they
        // counted every renewal as a new referral and never went down.
        // The dashboard now works them out from real data (and
        // scripts/reconcileMarketers.js rewrites the stored copies).
        $inc: {
          [earningsField]: commission,
          [pendingField]: commission,
        },
        $push: {
          commissions: {
            vendor: userId,
            planId,
            billingCycle,
            originalAmount: originalPrice,
            discountAmount: payment.amount,
            commission,
            currency: payment.currency,
            txRef,
            paidOut: false,
          },
        },
        },
      );

      if (credited.modifiedCount === 0) {
        // Already credited for this txRef — nothing more to do
        return expiresAt;
      }

      await publish(CHANNELS.statsUpdate, { marketerId: String(marketerId) });
      // (A Notification used to be created here with the MARKETER's id as
      // the user — marketers don't have user accounts, so nobody ever saw
      // it. Their dashboard updates live through the publish above.)
    }
  }

  return expiresAt;
}

// Fire subscription emails (non-blocking)
// ── Payment failure email ────────────────────────────────────────────────────
async function sendPaymentFailureEmail({
  userId,
  planId,
  billingCycle,
  reason,
}) {
  try {
    const user = await User.findById(userId).select("email username").lean();
    if (!user?.email) return;

    const planTitle = PLAN_NAMES[planId] ?? planId;
    const reasonMap = {
      not_successful:
        "Your payment did not complete. No money was taken from your account.",
      amount_mismatch:
        "We detected an amount discrepancy. Please contact support if money was deducted.",
      missing_meta: "A technical error occurred. Please retry your payment.",
      server_error:
        "Our server encountered an error. Please try again in a few minutes.",
    };
    const reasonText =
      reasonMap[reason] ?? "Your payment could not be processed.";

    await sendSubscriptionEmails({
      username: user.username,
      email: user.email,
      planTitle,
      billingCycle: billingCycle ?? "monthly",
      amount: 0,
      currency: "GHS",
      expiresAt: null,
      failed: true,
      failureReason: reasonText,
    });
  } catch (e) {
    console.error("[paymentController] failure email error:", e.message);
  }
}

async function sendSubEmailsForUser({
  userId,
  planId,
  billingCycle,
  payment,
  expiresAt,
}) {
  try {
    const user = await User.findById(userId).select("email username").lean();
    if (!user) return;
    const title = `${PLAN_NAMES[planId] ?? planId} ${
      billingCycle === "monthly" ? "Monthly" : "Yearly"
    } Plan`;
    await sendSubscriptionEmails({
      username: user.username,
      email: user.email,
      planTitle: title,
      planId,
      billingCycle,
      amount: payment.amount,
      currency: payment.currency,
      expiresAt,
      failed: false,
    });

    // Send purchase receipt (separate branded email with receipt number)
    sendSubscriptionReceipt({
      username: user.username,
      email: user.email,
      planId,
      planTitle: title,
      billingCycle,
      amount: payment.amount,
      currency: payment.currency,
      txRef: payment.tx_ref ?? payment.txRef,
      expiresAt,
      isUpgrade: false,
    }).catch(() => {});
  } catch (e) {
    console.error("[paymentController] subscription email error:", e.message);
  }
}

// ── CHECK REFERRAL CODE ───────────────────────────────────────────────────────
export const checkReferralCode = async (req, res) => {
  try {
    const marketer = await findMarketerByCode(req.params.code);
    if (!marketer) {
      return res
        .status(404)
        .json({ valid: false, message: "Invalid referral code" });
    }
    res.status(200).json({
      valid: true,
      discount: REFERRAL_DISCOUNT * 100,
      marketerName: marketer.name,
    });
  } catch {
    res.status(500).json({ message: "Validation failed" });
  }
};

// ── INITIALIZE PAYMENT ────────────────────────────────────────────────────────
export const initializePayment = async (req, res) => {
  try {
    const { planId, billingCycle, returnUrl, referralCode } = req.body;
    const userId = req.user?.userId;
    const countryCode = req.countryCode;
    const currency = req.gatewayCurrency;

    if (!userId) return res.status(401).json({ message: "Not authenticated" });
    if (!countryCode || !currency) {
      return res.status(400).json({ message: "Country not detected" });
    }

    // ── Validate plan exists ──────────────────────────────────────────────────
    const plan = PRICING[planId];
    if (!plan)
      return res.status(400).json({ message: "Invalid plan selected" });
    const cycle = plan[billingCycle];
    if (!cycle)
      return res.status(400).json({ message: "Invalid billing cycle" });
    const baseAmount = cycle[currency];
    if (baseAmount === undefined || baseAmount === null) {
      return res.status(400).json({ message: "Unsupported currency" });
    }

    // ── Subscription guard: check current plan ────────────────────────────────
    const user = await User.findById(userId)
      .select("subscription role email username phone whatsapp")
      .lean();
    if (!user) return res.status(404).json({ message: "User not found" });

    const currentPlanId = user.subscription?.plan;
    const currentBillingCycle = user.subscription?.billingCycle;
    const subscriptionActive =
      user.subscription?.expiresAt &&
      new Date(user.subscription.expiresAt) > new Date();

    if (subscriptionActive && currentPlanId) {
      const currentTier = planTier(currentPlanId);
      const requestedTier = planTier(planId);

      // Same plan, same billing — block duplicate
      if (currentPlanId === planId && currentBillingCycle === billingCycle) {
        return res.status(409).json({
          message: "You are already on this plan.",
          code: "SAME_PLAN",
          currentPlan: currentPlanId,
        });
      }

      // Same plan, different billing — allow (it's a billing-cycle change)
      // Lower plan — block downgrade (must expire first or contact support)
      if (requestedTier < currentTier && planId !== "Basic") {
        return res.status(409).json({
          message: `You are currently on a higher plan (${PLAN_NAMES[currentPlanId]}). Downgrades take effect at renewal. Contact support to arrange a downgrade.`,
          code: "DOWNGRADE_NOT_ALLOWED",
          currentPlan: currentPlanId,
        });
      }

      // Free plan re-selection while already on free — block
      if (planId === "Basic" && currentPlanId === "Basic") {
        return res.status(409).json({
          message:
            "You are already on the free plan. Choose a paid plan to unlock more features.",
          code: "ALREADY_FREE",
          currentPlan: "Basic",
        });
      }
    }

    // ── Referral ──────────────────────────────────────────────────────────────
    // Attribution comes from the referral LINK (locked to the account at
    // signup or when they open the link). A code typed here still works for
    // someone who isn't attributed yet — it's attached by the same rules.
    // Rules in lib/referral.js: one marketer per account, locked; discount
    // on the first paid plan only; commission on every paid payment.
    let marketerId = null,
      finalAmount = baseAmount,
      discountApplied = false;

    if (!attributedMarketerId(user) && typeof referralCode === "string" && referralCode.trim()) {
      await attachReferral(userId, referralCode, "code").catch(() => null);
    }
    const fresh = await User.findById(userId).select("referral subscription.referredBy").lean();
    const attributed = attributedMarketerId(fresh);
    if (attributed) {
      // A deactivated marketer stops earning (and stops giving discounts)
      const active = await Marketer.exists({ _id: attributed, isActive: true });
      if (active) {
        marketerId = attributed;
        const paidBefore = await hasPaidSubscription(userId);
        if (!paidBefore && baseAmount > 0) {
          finalAmount = applyDiscount(baseAmount, true);
          discountApplied = true;
        }
      }
    }

    // ── Free plan activation ──────────────────────────────────────────────────
    if (finalAmount === 0) {
      if (subscriptionActive && currentPlanId === "Basic") {
        return res.status(409).json({
          message: "You already have an active free plan.",
          code: "ALREADY_FREE",
        });
      }
      const txRef = `free-${userId}-${Date.now()}`;
      const expiresAt = await activateSubscription({
        userId,
        planId,
        billingCycle,
        payment: { id: "free", amount: 0, currency },
        txRef,
        marketerId,
        // Free plan never earns commission — pass amount:0 signal
        freeActivation: true,
      });
      sendSubEmailsForUser({
        userId,
        planId,
        billingCycle,
        payment: { amount: 0, currency },
        expiresAt,
      }).catch(() => {});
      return res.status(200).json({
        free: true,
        redirectUrl: returnUrl || "/vendor/dashboard",
        // Tell frontend if a referral code was accepted (for confirmation UI)
        referralApplied: !!marketerId,
      });
    }

    // ── Paid plan: create pending purchase + Flutterwave link ─────────────────
    const tx_ref = `smilebaba-${countryCode.toLowerCase()}-${userId}-${Date.now()}`;

    // Delete ALL pending subscription purchases for this user — not just same plan.
    // When a user changes their mind mid-checkout (popular → standard), the old
    // pending record must be removed or it accumulates forever.
    // Delete stale pending subscription purchases so they don't accumulate.
    // Use $ne instead of $in with null/undefined to avoid Mongoose type errors.
    await Purchase.deleteMany({
      user: userId,
      status: "pending",
      type: { $ne: "boost" }, // everything except boost = subscription
    });

    await Purchase.create({
      user: userId,
      txRef: tx_ref,
      title: `${PLAN_NAMES[planId] ?? planId} ${billingCycle}`,
      planId,
      billingCycle,
      amount: finalAmount,
      currency,
      status: "pending",
      marketerId: marketerId ?? null,
    });

    // Redirect Flutterwave back to our OWN verify endpoint — NOT directly to the frontend.
    // Resolves the backend URL with fallbacks so we don't hard-fail when only one env
    // var is set:
    //   1. BACKEND_URL              (manually set, preferred)
    //   2. RENDER_EXTERNAL_URL      (Render auto-injects this for web services)
    //   3. req protocol + host      (last resort — derived from the incoming request)
    const backendBase = (
      process.env.BACKEND_URL ??
      process.env.RENDER_EXTERNAL_URL ??
      `${req.protocol}://${req.get("host")}` ??
      ""
    ).replace(/\/+$/, "");
    if (!backendBase) {
      console.error("[initializePayment] could not resolve backend URL");
      return res.status(500).json({
        message: "Payment system configuration error. Contact support.",
        code: "BACKEND_URL_NOT_SET",
      });
    }
    const verifyPath = `/smilebaba/payments/${countryCode.toLowerCase()}/verify`;
    const encodedReturn = encodeURIComponent(returnUrl || "/vendor/dashboard");
    const redirect_url = `${backendBase}${verifyPath}?returnUrl=${encodedReturn}`;

    const payload = {
      tx_ref,
      amount: finalAmount,
      currency,
      redirect_url,
      customer: {
        email: user.email,
        name: user.username || user.email?.split("@")[0] || "Customer",
        // FLW requires phonenumber to be a non-empty string — use fallback
        // if user has no phone (social login, guest upgrade, etc.)
        phonenumber: user.phone || user.whatsapp || "0000000000",
      },
      meta: {
        userId,
        planId,
        billingCycle,
        returnUrl,
        countryCode,
        marketerId: String(marketerId ?? ""),
      },
      customizations: {
        title: "SmileBaba Hub",
        description: `${PLAN_NAMES[planId] ?? planId} ${billingCycle === "monthly" ? "Monthly" : "Annual"} Plan${discountApplied ? " (referral discount)" : ""}`,
        logo: `${process.env.APP_URL ?? process.env.FRONTEND_URL ?? "https://smilebabahub.com"}/logo.png`,
        color: "#ffc105",
      },
    };

    // Log payload for debugging (mask nothing — we need to see exact values)
    console.log(
      "[initializePayment] sending to FLW:",
      JSON.stringify({
        tx_ref: payload.tx_ref,
        amount: payload.amount,
        currency: payload.currency,
        redirect_url: payload.redirect_url,
        customer: payload.customer,
        logo: payload.customizations?.logo,
      }),
    );

    const { paymentLink } = await initializeGatewayPayment({
      countryCode,
      payload,
    });

    res.status(200).json({
      paymentLink,
      countryCode,
      currency,
      originalAmount: baseAmount,
      finalAmount,
      discountApplied,
      discountPercent: discountApplied ? Math.round(REFERRAL_DISCOUNT * 100) : 0, // was hard-coded 20
    });
  } catch (error) {
    const flwError =
      error.response?.data?.message ?? error.response?.data ?? error.message;
    console.error("[initializePayment]", flwError);
    logError("initializePayment", flwError);
    res.status(500).json({
      message:
        typeof flwError === "string"
          ? flwError
          : "Payment initialization failed",
    });
  }
};

// ── VERIFY PAYMENT (Flutterwave redirect) ─────────────────────────────────────
export const verifyPayment = async (req, res) => {
  try {
    const { transaction_id, returnUrl } = req.query;
    const countryCode = req.countryCode;
    const payment = await verifyGatewayPayment({
      countryCode,
      transactionId: transaction_id,
    });

    // ── Extract meta FIRST — needed for both success and failure redirects ──
    const meta = payment.meta ?? payment.metadata ?? {};
    const { userId, planId, billingCycle, marketerId } = meta;

    console.log(
      "[verifyPayment] payment object:",
      JSON.stringify({
        id: payment.id,
        status: payment.status,
        amount: payment.amount,
        currency: payment.currency,
        tx_ref: payment.tx_ref,
        meta,
      }),
    );

    if (payment.status === "cancelled") {
      // Not a failure — they changed their mind. Nothing to record, and
      // nothing to apologise for.
      return res.redirect(
        `${process.env.NEXT_PUBLIC_APP_URL}/payment-failed?reason=cancelled` +
          (planId ? `&plan=${planId}` : ""),
      );
    }

    if (payment.status !== "successful") {
      console.warn("[verifyPayment] not successful:", payment.status);
      // Record failed attempt so admin can see it
      if (planId) {
        recordPaymentAttempt({
          txRef: payment.tx_ref ?? `failed-${Date.now()}`,
          userId,
          planId,
          billingCycle,
          payment,
          status: "failed",
          failureReason: `Payment status: ${payment.status}`,
          marketerId,
        }).catch(() => {});
        sendPaymentFailureEmail({
          userId,
          planId,
          billingCycle,
          reason: "not_successful",
        }).catch(() => {});
      }
      return res.redirect(
        `${process.env.NEXT_PUBLIC_APP_URL}/payment-failed?reason=not_successful${planId ? "&plan=" + planId : ""}`,
      );
    }

    if (!userId || !planId || !billingCycle) {
      console.error("[verifyPayment] missing meta fields:", {
        userId,
        planId,
        billingCycle,
      });
      // Record with partial info so admin can investigate
      recordPaymentAttempt({
        txRef: payment.tx_ref ?? `missing-meta-${Date.now()}`,
        userId: userId ?? null,
        planId: planId ?? "unknown",
        billingCycle: billingCycle ?? "monthly",
        payment,
        status: "failed",
        failureReason:
          "Missing meta: userId/planId/billingCycle not in payment metadata",
      }).catch(() => {});
      return res.redirect(
        `${process.env.NEXT_PUBLIC_APP_URL}/payment-failed?reason=missing_meta`,
      );
    }

    const baseAmount = PRICING[planId]?.[billingCycle]?.[payment.currency];
    const expectedAmount = marketerId
      ? applyDiscount(baseAmount, true)
      : baseAmount;

    // ── Amount tolerance check ────────────────────────────────────────────
    // Flutterwave often charges slightly more than the base price due to:
    //   - Payment processing fees added by FLW (~1-3%)
    //   - MoMo/card network surcharges (e.g. MTN adds a convenience fee)
    //   - Currency rounding differences
    //
    // Strategy: accept if the paid amount is within 5% of expected OR
    // if the paid amount is AT LEAST the expected amount (customer paid more — OK).
    // Only reject if they paid significantly LESS than expected (potential fraud).
    const diff = payment.amount - expectedAmount; // positive = overpaid, negative = underpaid
    const absDiff = Math.abs(diff);
    const pctDiff = expectedAmount > 0 ? absDiff / expectedAmount : 1;

    // Accept: overpaid (FLW fee on top), or within 5% tolerance
    // Reject: underpaid by more than 5%
    if (diff < 0 && pctDiff > 0.01) {
      console.error("[verifyPayment] underpayment detected", {
        paid: payment.amount,
        expected: expectedAmount,
        diff,
        pctDiff: (pctDiff * 100).toFixed(1) + "%",
        planId,
        billingCycle,
        currency: payment.currency,
      });
      recordPaymentAttempt({
        txRef: payment.tx_ref ?? `mismatch-${Date.now()}`,
        userId,
        planId,
        billingCycle,
        payment,
        status: "failed",
        failureReason: `Amount mismatch: paid ${payment.currency} ${payment.amount}, expected ${expectedAmount} (underpaid ${(pctDiff * 100).toFixed(1)}%)`,
        marketerId,
      }).catch(() => {});
      return res.redirect(
        `${process.env.NEXT_PUBLIC_APP_URL}/payment-failed?reason=amount_mismatch${planId ? "&plan=" + planId : ""}`,
      );
    }

    // Log overcharge for awareness (FLW processing fees) but DO NOT reject
    if (diff > 0) {
      console.log("[verifyPayment] overpayment (likely FLW processing fee)", {
        paid: payment.amount,
        expected: expectedAmount,
        surplus: diff.toFixed(2),
        planId,
      });
    }

    const expiresAt = await activateSubscription({
      userId,
      planId,
      billingCycle,
      payment,
      txRef: payment.tx_ref,
      marketerId: marketerId || null,
    });

    sendSubEmailsForUser({
      userId,
      planId,
      billingCycle,
      payment,
      expiresAt,
    }).catch(() => {});

    const destination = safeReturnPath(returnUrl, "/vendor/dashboard");
    const sep = destination.includes("?") ? "&" : "?";
    res.redirect(
      `${process.env.NEXT_PUBLIC_APP_URL}${destination}${sep}subscribed=1`,
    );
  } catch (error) {
    console.error("verifyPayment error:", error);
    // Try to log this server error as a failed purchase if we have params
    res.redirect(
      `${process.env.NEXT_PUBLIC_APP_URL}/payment-failed?reason=server_error`,
    );
  }
};

/**
 * Only same-site paths. returnUrl comes from the query string, and
 * "https://smilebabahub.com" + "@evil.com" is a link to evil.com — an
 * open redirect that phishing pages love ("you've been charged, log in").
 */
function safeReturnPath(raw, fallback) {
  let p = "";
  try {
    p = decodeURIComponent(String(raw ?? ""));
  } catch {
    return fallback;
  }
  if (!p.startsWith("/") || p.startsWith("//") || p.includes("\\") || /[\r\n]/.test(p)) {
    return fallback;
  }
  return p.slice(0, 300);
}

// ── WEBHOOK (Flutterwave server-side confirmation) ────────────────────────────
export const paymentWebhook = async (req, res) => {
  try {
    const countryCode = req.countryCode;
    const isValid = verifyWebhookSignature({
      countryCode,
      headers: req.headers,
      body: req.body,
    });
    if (!isValid) {
      console.warn("[paymentWebhook] invalid signature");
      return res.status(401).end();
    }

    // These URLs get the RAW body (express.raw in index.js), so req.body is a
    // Buffer here. Reading .event off a Buffer gave undefined and every
    // webhook was silently ignored — parse it first.
    const payload = Buffer.isBuffer(req.body)
      ? JSON.parse(req.body.toString("utf8"))
      : req.body;
    const isCompleted =
      payload.event === "charge.completed" ||
      payload.event === "charge.success";
    const isSuccessful =
      payload.data?.status === "successful" ||
      payload.data?.status === "success";

    if (isCompleted && isSuccessful) {
      const data = payload.data;

      // Normalise meta — FLW webhooks use the same shape as verify but
      // meta can be an array of { metaname, metavalue } or a plain object
      const rawMeta = data.meta ?? data.payment_meta ?? data.metadata ?? {};
      const meta = Array.isArray(rawMeta)
        ? rawMeta.reduce((acc, item) => {
            acc[item.metaname] = item.metavalue;
            return acc;
          }, {})
        : rawMeta;

      const { userId, planId, billingCycle, marketerId } = meta;

      if (!userId || !planId || !billingCycle) {
        console.error("[paymentWebhook] missing meta:", {
          userId,
          planId,
          billingCycle,
          meta,
        });
        return res.status(200).end(); // return 200 so FLW doesn't retry
      }

      // Use charged_amount (actual settlement) — some FLW versions differ from amount
      const amount = data.charged_amount ?? data.amount;

      const base = PRICING[planId]?.[billingCycle]?.[data.currency];
      const expected = marketerId ? applyDiscount(base, true) : base;

      const wDiff = amount - expected; // positive = overpaid
      const wAbsDiff = Math.abs(wDiff);
      const wPctDiff = expected > 0 ? wAbsDiff / expected : 1;

      // Reject only if underpaid by more than 5%
      if (wDiff < 0 && wPctDiff > 0.01) {
        console.error("[paymentWebhook] underpayment", {
          paid: amount,
          expected,
          diff: wDiff,
          pct: (wPctDiff * 100).toFixed(1) + "%",
          planId,
          billingCycle,
        });
        sendPaymentFailureEmail({
          userId,
          planId,
          billingCycle,
          reason: "amount_mismatch",
        }).catch(() => {});
        return res.status(200).end();
      }
      if (wDiff > 0) {
        console.log("[paymentWebhook] overpayment (FLW fee)", {
          paid: amount,
          expected,
          surplus: wDiff.toFixed(2),
          planId,
        });
      }

      const expiresAt = await activateSubscription({
        userId,
        planId,
        billingCycle,
        payment: { ...data, amount, currency: data.currency },
        txRef: data.tx_ref ?? data.reference,
        marketerId: marketerId || null,
      });

      sendSubEmailsForUser({
        userId,
        planId,
        billingCycle,
        payment: { ...data, amount, currency: data.currency },
        expiresAt,
      }).catch(() => {});

      console.log(
        `[paymentWebhook] activated ${planId}/${billingCycle} for user ${userId}`,
      );
    }

    res.status(200).end();
  } catch (error) {
    console.error("paymentWebhook error:", error);
    res.status(200).end(); // always 200 to prevent FLW retry loops
  }
};

// ── PURCHASE HISTORY ──────────────────────────────────────────────────────────
export const getPurchaseHistory = async (req, res) => {
  try {
    const userId = req.user.userId;

    const [purchases, user] = await Promise.all([
      Purchase.find({
        user: userId,
        status: "successful", // never show pending/failed records in history
      })
        .sort({ createdAt: -1 })
        .select(
          "title planId billingCycle type amount currency periodStart periodEnd createdAt txRef adId",
        )
        .lean(),
      User.findById(userId).select("subscription role").lean(),
    ]);

    // Clean up stale pending purchases older than 24 h — these are abandoned
    // checkout sessions that will never complete. Run async, non-blocking.
    Purchase.deleteMany({
      user: userId,
      status: "pending",
      createdAt: { $lt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
    }).catch(() => {});

    // Deduplicate by txRef
    const seen = new Set();
    const deduped = purchases.filter((p) => {
      if (seen.has(p.txRef)) return false;
      seen.add(p.txRef);
      return true;
    });

    // If vendor has an active subscription but no Purchase record yet
    // (e.g. admin-granted subscription), synthesise a record so the
    // history page is never empty for an active vendor
    const hasPurchaseRecord = deduped.some(
      (p) => p.type === "subscription" || p.planId === user?.subscription?.plan,
    );

    // Include admin users who have an active subscription (site owners who are also vendors)
    const hasActiveSubscription =
      user?.subscription?.plan &&
      user.subscription.plan !== "Basic" &&
      user.subscription.expiresAt &&
      new Date(user.subscription.expiresAt) > new Date();

    if (!hasPurchaseRecord && hasActiveSubscription) {
      deduped.unshift({
        _id: "synth-active",
        title: `${user.subscription.plan} Plan (active)`,
        planId: user.subscription.plan,
        billingCycle: user.subscription.billingCycle ?? "monthly",
        type: "subscription",
        amount: user.subscription.price ?? 0,
        currency: user.subscription.currency ?? "GHS",
        periodStart: user.subscription.startedAt,
        periodEnd: user.subscription.expiresAt,
        createdAt: user.subscription.startedAt,
        txRef: "synth-active",
        adId: null,
      });
    }

    res.status(200).json({
      purchases: deduped,
      // Current active subscription — used by the history page header
      activePlan: user?.subscription ?? null,
    });
  } catch (error) {
    logError("getPurchaseHistory", error);
    res.status(500).json({ message: "Failed to fetch purchase history" });
  }
};

// ── NOTIFICATIONS ─────────────────────────────────────────────────────────────
export const getNotifications = async (req, res) => {
  try {
    const userId = req.user.userId;
    const [notifications, unreadCount] = await Promise.all([
      Notification.find({ user: userId }).sort({ createdAt: -1 }).limit(20),
      Notification.countDocuments({ user: userId, isRead: false }),
    ]);
    res.status(200).json({ notifications, unreadCount });
  } catch {
    res.status(500).json({ message: "Failed to fetch notifications" });
  }
};

export const markNotificationsRead = async (req, res) => {
  try {
    await Notification.updateMany(
      { user: req.user.userId, isRead: false },
      { isRead: true },
    );
    res.status(200).json({ message: "All notifications marked as read" });
  } catch {
    res.status(500).json({ message: "Failed to mark notifications" });
  }
};
