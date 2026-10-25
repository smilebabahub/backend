// scripts/moveRealEstateToMarketplace.js
//
// SmileStays is for short stays and hotels only. Houses and flats for
// rent by the month/year, houses for sale, land and commercial property
// belong in the Marketplace under the new "real-estate" category.
//
// This finds listings currently filed under SmileStays ("apartments" /
// "properties") that are really real estate, and moves them.
//
//   DRY RUN (default — changes nothing, prints what it would do):
//     node scripts/moveRealEstateToMarketplace.js
//
//   APPLY:
//     node scripts/moveRealEstateToMarketplace.js --apply
//
// Safe to run more than once. Each moved listing keeps a note of where it
// came from (category.movedFrom) so it can be put back by hand if needed.
//
// How a listing is judged:
//   1. Clear short-stay words (per night, hotel, guest house, short let,
//      Airbnb…) or sub "short-stay"  → STAYS, never moved.
//   2. Real-estate subcategory (land, buy, commercial…) or words like
//      "for sale", "plot", "acre", "per month", "yearly", "years advance"
//      → MOVED to real-estate.
//   3. Anything else → left in SmileStays and LISTED as "review" so an
//      admin can decide (the script never guesses on these).

import mongoose from "mongoose";
import dotenv from "dotenv";
dotenv.config();

const APPLY = process.argv.includes("--apply");

const STAY_WORDS =
  /\b(per\s*night|\/\s*night|nightly|a\s*night|hotel|guest\s*-?house|short[\s-]*(let|stay)|airbnb|lodge|resort|motel|holiday|vacation|weekend\s*stay|serviced)\b/i;
const SALE_WORDS =
  /\b(for\s*sale|selling|sell|plots?|acres?|land|freehold|leasehold|title\s*deed|indenture|documents?\s*available)\b/i;
const RENT_WORDS =
  /\b(per\s*month|\/\s*month|monthly|yearly|per\s*(year|annum)|\/\s*(yr|year)|years?\s*advance|months?\s*advance|rent\s*advance|to\s*let|for\s*rent|long[\s-]*term)\b/i;
const COMMERCIAL_WORDS = /\b(office\s*space|shop\s*space|warehouse|commercial|store\s*for\s*rent)\b/i;

// Old SmileStays subcategory → new real-estate subcategory
const SUB_MAP = {
  land: "land",
  buy: "house-sale",
  commercial: "commercial",
  mansion: "house-sale",
  townhouse: "house-rent",
  duplex: "house-rent",
  condo: "apartment-rent",
  "self-contained": "apartment-rent",
  "chamber-hall": "apartment-rent",
  "2-bedroom": "apartment-rent",
  "3-bedroom-plus": "house-rent",
  "long-term": "apartment-rent",
};
const SURE_REAL_ESTATE_SUBS = new Set(["land", "buy", "commercial", "long-term"]);

function decide(ad) {
  const sub = String(ad.category?.sub ?? "").toLowerCase();
  const text = `${ad.title ?? ""} ${ad.description ?? ""}`;

  if (sub === "short-stay" || sub === "vacation" || STAY_WORDS.test(text)) {
    return { action: "keep" };
  }
  if (SURE_REAL_ESTATE_SUBS.has(sub)) {
    return { action: "move", sub: SUB_MAP[sub] };
  }
  if (SALE_WORDS.test(text)) {
    return { action: "move", sub: /\b(plots?|acres?|land)\b/i.test(text) ? "land" : "house-sale" };
  }
  if (COMMERCIAL_WORDS.test(text)) return { action: "move", sub: "commercial" };
  if (RENT_WORDS.test(text)) {
    return { action: "move", sub: SUB_MAP[sub] ?? (/\bhouse\b/i.test(text) ? "house-rent" : "apartment-rent") };
  }
  return { action: "review" };
}

await mongoose.connect(process.env.MONGO_URI);
console.log(`✓ Connected — ${APPLY ? "APPLYING CHANGES" : "DRY RUN (nothing will change)"}\n`);

const Ad = mongoose.model("Ad", new mongoose.Schema({}, { strict: false }), "ads");

const ads = await Ad.find({ "category.main": { $in: ["apartments", "properties"] } })
  .select("_id title description category isActive")
  .lean();

const moved = [], kept = [], review = [];
for (const ad of ads) {
  const d = decide(ad);
  const row = `${ad._id}  [${ad.category?.sub ?? "-"}]  ${String(ad.title ?? "").slice(0, 70)}`;
  if (d.action === "keep") kept.push(row);
  else if (d.action === "review") review.push(row);
  else {
    moved.push(`${row}  →  real-estate/${d.sub}`);
    if (APPLY) {
      await Ad.updateOne(
        { _id: ad._id },
        {
          $set: {
            "category.main": "real-estate",
            "category.sub": d.sub,
            "category.movedFrom": `${ad.category?.main ?? ""}/${ad.category?.sub ?? ""}`,
          },
        },
      );
    }
  }
}

console.log(`Checked ${ads.length} SmileStays listings\n`);
console.log(`── ${APPLY ? "MOVED" : "WOULD MOVE"} to Marketplace → Real Estate (${moved.length}) ──`);
moved.forEach((r) => console.log("  " + r));
console.log(`\n── Staying in SmileStays (${kept.length}) ──`);
kept.forEach((r) => console.log("  " + r));
console.log(`\n── NEEDS A HUMAN LOOK (${review.length}) — left in SmileStays ──`);
review.forEach((r) => console.log("  " + r));
console.log(
  "\nTo move one of the 'review' listings by hand, in MongoDB Atlas run:\n" +
    '  db.ads.updateOne({ _id: ObjectId("<id>") }, { $set: { "category.main": "real-estate", "category.sub": "house-rent" } })\n',
);
if (!APPLY) console.log("Nothing was changed. Run again with --apply to move the listings above.");

await mongoose.disconnect();
