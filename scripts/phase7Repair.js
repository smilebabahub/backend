// scripts/phase7Repair.js
//
// One-off clean-up after the Phase 7 pricing change. Fixes the damage the old
// rules did:
//
//   1. Sellers turned into "guest" when their free plan ran out → back to
//      seller ("vendor"), so they can see and manage their own orders.
//      Only accounts that finished shop setup or have a shop name.
//   2. Shop / Food / Pharmacy / Delivery listings that were given the free
//      plan's 3-day life → now last 365 days from when they were posted
//      (re-activated if they had been switched off only for expiring).
//
//   DRY RUN (default):  node scripts/phase7Repair.js
//   APPLY:              node scripts/phase7Repair.js --apply
//
// Marketplace listings are left alone — they follow the seller's plan.

import mongoose from "mongoose";
import dotenv from "dotenv";
dotenv.config();
const { COMMISSION_CATS, NON_PLAN_LISTING_DAYS } = await import("../lib/listingRules.js");

const APPLY = process.argv.includes("--apply");
await mongoose.connect(process.env.MONGO_URI);
console.log(`✓ Connected — ${APPLY ? "APPLYING" : "DRY RUN (nothing will change)"}\n`);

const loose = (name, coll) =>
  mongoose.models[name] || mongoose.model(name, new mongoose.Schema({}, { strict: false }), coll);
const User = loose("UserR", "users");
const Ad = loose("AdR", "ads");
const Onb = loose("OnbR", "vendoronboardings");

// 1 ── sellers demoted to guest
const done = await Onb.find({ status: "complete" }).select("user").lean();
const doneIds = done.map((d) => d.user);
const demoted = await User.find({
  role: "guest",
  $or: [{ _id: { $in: doneIds } }, { storeName: { $exists: true, $nin: [null, ""] } }],
})
  .select("username storeName email")
  .lean();
console.log(`1. ${demoted.length} seller account(s) to restore:`);
for (const u of demoted.slice(0, 50)) console.log(`   ${u._id}  ${u.storeName || u.username}`);
if (demoted.length > 50) console.log(`   … and ${demoted.length - 50} more`);
if (APPLY && demoted.length) {
  await User.updateMany({ _id: { $in: demoted.map((u) => u._id) } }, { $set: { role: "vendor" } });
}

// 2 ── commission listings with a short plan life
const cutoff = new Date(Date.now() + 30 * 86400_000);
const shortAds = await Ad.find({
  "category.main": { $in: [...COMMISSION_CATS] },
  isSold: { $ne: true },
  expiresAt: { $lt: cutoff },
})
  .select("title createdAt expiresAt isActive category.main")
  .lean();
console.log(`\n2. ${shortAds.length} shop/food listing(s) to extend to ${NON_PLAN_LISTING_DAYS} days:`);
for (const a of shortAds.slice(0, 50)) {
  console.log(`   ${a._id}  ${a.category?.main}  expires ${a.expiresAt?.toISOString?.().slice(0, 10)}  "${String(a.title ?? "").slice(0, 40)}"`);
}
if (APPLY) {
  for (const a of shortAds) {
    let until = new Date(new Date(a.createdAt).getTime() + NON_PLAN_LISTING_DAYS * 86400_000);
    if (until < cutoff) until = new Date(Date.now() + NON_PLAN_LISTING_DAYS * 86400_000);
    await Ad.updateOne(
      { _id: a._id },
      { $set: { expiresAt: until, "subscription.expiresAt": until, "subscription.listingDays": NON_PLAN_LISTING_DAYS, "subscription.package": "Commission" } },
    );
  }
}

console.log(APPLY ? "\n✓ Applied." : "\nNothing changed. Run again with --apply.");
await mongoose.disconnect();
