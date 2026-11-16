// scripts/findBrokenImages.js
//
// Finds listings whose photos no longer exist on Cloudinary.
//
// Why there are some: until Phase 6, editing a listing (even just its price)
// deleted ALL of its previous photos from Cloudinary, including the ones it
// kept showing. Those photos now return 403/404. The bug is fixed in
// controllers/adController.js; this script finds the damage.
//
//   LIST (default):  node scripts/findBrokenImages.js
//   RESTORE:         node scripts/findBrokenImages.js --restore
//
// --restore asks Cloudinary to bring the deleted files back. That only works
// if "Backup" was switched on in Cloudinary (Settings → Backup) before they
// were deleted. Whatever can't be restored is listed, so you can ask those
// vendors to re-upload.
//
// Read-only on your database. Uses the Cloudinary Admin API (about one call
// per 100 photos), well within the free plan's hourly limit.

import mongoose from "mongoose";
import dotenv from "dotenv";
dotenv.config();
const { default: cloudinary } = await import("../lib/cloudinary.js");

const RESTORE = process.argv.includes("--restore");
await mongoose.connect(process.env.MONGO_URI);
console.log(`✓ Connected — ${RESTORE ? "RESTORE mode" : "LIST only (nothing changes)"}\n`);

const Ad = mongoose.models.AdLoose || mongoose.model("AdLoose", new mongoose.Schema({}, { strict: false }), "ads");
const User = mongoose.models.UserLoose || mongoose.model("UserLoose", new mongoose.Schema({}, { strict: false }), "users");

// publicId from a delivery URL: .../image/upload/[transforms/][v123/]folder/name.ext
function idFromUrl(url) {
  const m = String(url ?? "").match(/res\.cloudinary\.com\/[^/]+\/image\/upload\/(.+)$/);
  if (!m) return null;
  const parts = m[1].split("/").filter((p) => !/^[a-z]{1,3}_/.test(p) || p.includes("."));
  const i = parts.findIndex((p) => /^v\d+$/.test(p));
  return parts.slice(i >= 0 ? i + 1 : 0).join("/").replace(/\.[a-z0-9]+$/i, "") || null;
}

// publicId → [{ adId, title, postedBy }]
const owners = new Map();
for await (const ad of Ad.find({ "images.0": { $exists: true } }).select("title images postedBy").lean().cursor()) {
  for (const img of ad.images ?? []) {
    const url = typeof img === "string" ? img : img?.url;
    const id = (typeof img === "object" && img?.publicId) || idFromUrl(url);
    if (!id) continue;
    if (!owners.has(id)) owners.set(id, []);
    owners.get(id).push({ adId: String(ad._id), title: ad.title, postedBy: ad.postedBy });
  }
}
const ids = [...owners.keys()];
console.log(`Checking ${ids.length} Cloudinary photos…`);

const missing = [];
for (let i = 0; i < ids.length; i += 100) {
  const batch = ids.slice(i, i + 100);
  const r = await cloudinary.api.resources_by_ids(batch, { max_results: 100 });
  const found = new Set((r.resources ?? []).map((x) => x.public_id));
  for (const id of batch) if (!found.has(id)) missing.push(id);
}

if (!missing.length) {
  console.log("✓ Every photo exists. Nothing to do.");
  await mongoose.disconnect();
  process.exit(0);
}

let restored = new Set();
if (RESTORE) {
  for (let i = 0; i < missing.length; i += 100) {
    try {
      const r = await cloudinary.api.restore(missing.slice(i, i + 100));
      for (const [id, v] of Object.entries(r ?? {})) if (!v?.error) restored.add(id);
    } catch (e) {
      console.log(`  ! Restore failed: ${e?.error?.message ?? e.message}`);
    }
  }
  console.log(`Restored ${restored.size} of ${missing.length} missing photo(s).`);
}

// Group what's still broken by listing, with the vendor's contact
const byAd = new Map();
for (const id of missing) {
  if (restored.has(id)) continue;
  for (const o of owners.get(id)) {
    if (!byAd.has(o.adId)) byAd.set(o.adId, { ...o, n: 0 });
    byAd.get(o.adId).n++;
  }
}
if (!byAd.size) {
  console.log("✓ All missing photos were restored.");
} else {
  const users = new Map(
    (await User.find({ _id: { $in: [...byAd.values()].map((a) => a.postedBy) } }).select("username storeName phone").lean())
      .map((u) => [String(u._id), u]),
  );
  console.log(`\n${byAd.size} listing(s) still have missing photos — ask these vendors to re-upload:\n`);
  for (const a of byAd.values()) {
    const u = users.get(String(a.postedBy)) ?? {};
    console.log(`  ${a.adId}  ${a.n} photo(s)  "${String(a.title ?? "").slice(0, 45)}"  — ${u.storeName || u.username || "?"} ${u.phone ?? ""}`);
  }
  if (!RESTORE) console.log("\nTry restoring first:  node scripts/findBrokenImages.js --restore");
}
await mongoose.disconnect();
