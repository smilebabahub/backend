// scripts/fixAdCurrency.js
//
// Every listing is priced in its own country's currency: Ghana → GHS (₵),
// Nigeria → NGN (₦). Older ads (and some SmileStays listings) were saved
// with the wrong one, so a Lagos apartment showed "₵". New and edited ads
// are already forced right by the backend; this fixes what's stored.
//
//   DRY RUN (default):  node scripts/fixAdCurrency.js
//   APPLY:              node scripts/fixAdCurrency.js --apply
//
// Only the currency label changes — amounts are NOT converted. If a host
// typed a cedi amount on a Nigerian listing, the list printed here tells
// you which ones to check by hand.

import mongoose from "mongoose";
import dotenv from "dotenv";
dotenv.config();

const APPLY = process.argv.includes("--apply");
await mongoose.connect(process.env.MONGO_URI);
console.log(`✓ Connected — ${APPLY ? "APPLYING" : "DRY RUN (nothing will change)"}\n`);

const Ad = mongoose.models.AdLoose || mongoose.model("AdLoose", new mongoose.Schema({}, { strict: false }), "ads");
const WANT = { Ghana: "GHS", Nigeria: "NGN" };

let fixed = 0;
for (const [country, cur] of Object.entries(WANT)) {
  const wrong = await Ad.find({ "location.country": country, "price.currency": { $ne: cur } })
    .select("title price location.country category.main")
    .lean();
  for (const a of wrong) {
    console.log(`  ${a._id}  ${country}  ${a.price?.currency ?? "—"} → ${cur}  ${a.price?.amount ?? ""}  ${a.category?.main ?? ""}  "${String(a.title ?? "").slice(0, 50)}"`);
  }
  if (APPLY && wrong.length) {
    const r = await Ad.updateMany(
      { _id: { $in: wrong.map((a) => a._id) } },
      { $set: { "price.currency": cur } },
    );
    fixed += r.modifiedCount ?? 0;
  } else fixed += wrong.length;
}
console.log(`\n${APPLY ? "Fixed" : "Would fix"} ${fixed} listing(s).`);
await mongoose.disconnect();
