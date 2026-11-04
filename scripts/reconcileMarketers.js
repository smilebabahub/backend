// scripts/reconcileMarketers.js
//
// Checks every marketer's numbers against the real records and fixes them.
//
//   DRY RUN (default, changes nothing):  node scripts/reconcileMarketers.js
//   APPLY:                                node scripts/reconcileMarketers.js --apply
//
// For each marketer it:
//   1. Finds successful PAID subscription payments by vendors they referred
//      that have NO commission row, and adds the
//      missing commission (15% of the plan's full price), so nobody is
//      underpaid because a webhook was missed.
//   2. Flags commission rows whose payment no longer shows as successful
//      (refunded/failed) — reported only, never removed automatically.
//   3. Recomputes the stored counters from the rows:
//        totalEarningsGHS/NGN, pendingPayoutGHS/NGN,
//        totalReferrals (= distinct paying vendors),
//        activeReferrals (= referred vendors with an active paid plan).
//   4. Copies old attributions (subscription.referredBy) into the new
//      user.referral field, so referral links and old codes agree.
//
// Safe to run more than once.

import mongoose from "mongoose";
import dotenv from "dotenv";
dotenv.config();

import Marketer from "../models/marketerModel.js";
import User from "../models/user.js";
import Purchase from "../models/purchaseModel.js";
import { PRICING } from "../config/pricing.js";

const APPLY = process.argv.includes("--apply");
const RATE = 0.15;
const r2 = (n) => Math.round(n * 100) / 100;

await mongoose.connect(process.env.MONGO_URI);
console.log(`✓ Connected — ${APPLY ? "APPLYING FIXES" : "DRY RUN (nothing will change)"}\n`);

// 4. Backfill user.referral from the legacy field
const legacy = await User.find({
  "subscription.referredBy": { $ne: null },
  $or: [{ "referral.marketer": null }, { referral: { $exists: false } }],
})
  .select("_id subscription.referredBy")
  .lean();
console.log(`Users with an old-style referral to copy over: ${legacy.length}`);
if (APPLY) {
  for (const u of legacy) {
    await User.updateOne(
      { _id: u._id, $or: [{ "referral.marketer": null }, { referral: { $exists: false } }] },
      { $set: { referral: { marketer: u.subscription.referredBy, code: null, at: null, source: "legacy" } } },
    );
  }
}

const marketers = await Marketer.find({}).lean();
const now = new Date();
let totalMissing = 0;

for (const m of marketers) {
  const rows = m.commissions ?? [];
  const haveRef = new Set(rows.map((c) => c.txRef));
  // Payments by vendors this marketer referred. Purchase.marketerId wasn't
  // saved before this release (undeclared field), so history comes from
  // the users' referral instead, plus any newer rows that do have it.
  const referredIds = await User.distinct("_id", {
    $or: [{ "referral.marketer": m._id }, { "subscription.referredBy": m._id }],
  });
  const paid = await Purchase.find({
    $or: [{ marketerId: m._id }, { user: { $in: referredIds } }],
    status: "successful",
    amount: { $gt: 0 },
  })
    .select("txRef user planId billingCycle amount currency createdAt")
    .lean();

  // 1. Missing commissions
  const missing = [];
  for (const p of paid) {
    if (haveRef.has(p.txRef)) continue;
    const full = PRICING?.[p.planId]?.[p.billingCycle]?.[p.currency];
    if (!(full > 0)) continue;
    missing.push({
      vendor: p.user,
      planId: p.planId,
      billingCycle: p.billingCycle,
      originalAmount: full,
      discountAmount: p.amount,
      commission: r2(full * RATE),
      currency: p.currency,
      txRef: p.txRef,
      paidOut: false,
      createdAt: p.createdAt ?? now,
    });
  }

  // 2. Rows whose payment isn't successful any more
  const paidRefs = new Set(paid.map((p) => p.txRef));
  const orphans = rows.filter((c) => !paidRefs.has(c.txRef));

  const all = [...rows, ...missing];
  const sum = (cur, pred) => r2(all.filter((c) => c.currency === cur && pred(c)).reduce((t, c) => t + (Number(c.commission) || 0), 0));
  const payingVendors = new Set(all.map((c) => String(c.vendor))).size;
  const activeReferrals = await User.countDocuments({
    $or: [{ "referral.marketer": m._id }, { "subscription.referredBy": m._id }],
    "subscription.expiresAt": { $gt: now },
    "subscription.plan": { $nin: [null, "Basic"] },
  });

  const next = {
    totalEarningsGHS: sum("GHS", () => true),
    totalEarningsNGN: sum("NGN", () => true),
    pendingPayoutGHS: sum("GHS", (c) => !c.paidOut),
    pendingPayoutNGN: sum("NGN", (c) => !c.paidOut),
    totalReferrals: payingVendors,
    activeReferrals,
  };
  const changed = Object.entries(next).filter(([k, v]) => Number(m[k] ?? 0) !== v);

  if (missing.length || orphans.length || changed.length) {
    console.log(`\n${m.name} (${m.referralCode})`);
    for (const x of missing) console.log(`  + missing commission ${x.currency} ${x.commission} for payment ${x.txRef}`);
    for (const o of orphans) console.log(`  ! commission ${o.currency} ${o.commission} has no successful payment (${o.txRef}) — check by hand`);
    for (const [k, v] of changed) console.log(`  ~ ${k}: ${m[k] ?? 0} → ${v}`);
  }
  totalMissing += missing.length;

  if (APPLY && (missing.length || changed.length)) {
    await Marketer.updateOne(
      { _id: m._id },
      { ...(missing.length ? { $push: { commissions: { $each: missing } } } : {}), $set: next },
    );
  }
}

console.log(`\nChecked ${marketers.length} marketers. Missing commissions found: ${totalMissing}.`);
if (!APPLY) console.log("Nothing was changed. Run with --apply to fix the numbers above.");
await mongoose.disconnect();
