// scripts/normalizePhones.js
//
// Rewrites stored phone numbers into one format (+233… / +234…), so
// lookups, SMS and duplicate checks work no matter how the number was
// typed ("024 123 4567", "233241234567", "+233 24-123-4567" …).
//
//   DRY RUN (default):  node scripts/normalizePhones.js
//   APPLY:              node scripts/normalizePhones.js --apply
//
// Numbers that can't be read are LEFT AS THEY ARE and listed for you.
// Numbers shared by more than one account are listed too (not merged).

import mongoose from "mongoose";
import dotenv from "dotenv";
dotenv.config();
import { normalizePhone } from "../lib/phone.js";

const APPLY = process.argv.includes("--apply");
await mongoose.connect(process.env.MONGO_URI);
console.log(`✓ Connected — ${APPLY ? "APPLYING" : "DRY RUN (nothing will change)"}\n`);

const loose = (name, coll) => mongoose.models[name] || mongoose.model(name, new mongoose.Schema({}, { strict: false }), coll);
const User = loose("User", "users");
const Marketer = loose("MarketerLoose", "marketers");
const Ad = loose("AdLoose", "ads");

async function run(Model, label, fields, countryOf = (d) => d.country) {
  let changed = 0, bad = [], seen = new Map();
  const cursor = Model.find({ $or: fields.map((f) => ({ [f]: { $nin: [null, ""] } })) })
    .select([...fields, "country", "location.country"].join(" "))
    .lean()
    .cursor();
  for await (const d of cursor) {
    const set = {};
    for (const f of fields) {
      const v = f.split(".").reduce((o, k) => o?.[k], d);
      if (!v || typeof v !== "string") continue;
      const n = normalizePhone(v, countryOf(d));
      if (!n) { bad.push(`${d._id} ${f}="${v}"`); continue; }
      if (n !== v) set[f] = n;
      if (f === "phone") seen.set(n, [...(seen.get(n) ?? []), String(d._id)]);
    }
    if (Object.keys(set).length) {
      changed++;
      if (APPLY) await Model.updateOne({ _id: d._id }, { $set: set });
    }
  }
  console.log(`${label}: ${changed} to update, ${bad.length} unreadable`);
  bad.slice(0, 50).forEach((b) => console.log(`   ? ${b}`));
  const dups = [...seen.entries()].filter(([, ids]) => ids.length > 1);
  if (dups.length) {
    console.log(`   ${dups.length} numbers are on more than one ${label.toLowerCase()} account:`);
    dups.slice(0, 30).forEach(([n, ids]) => console.log(`   = ${n.slice(0, -4)}•••• → ${ids.join(", ")}`));
  }
}

await run(User, "Users", ["phone", "whatsapp", "storePhone"]);
await run(Marketer, "Marketers", ["phone"], () => undefined);
await run(Ad, "Listings", ["contact.phone", "contact.whatsapp"], (d) => d.location?.country);

if (!APPLY) console.log("\nNothing was changed. Run with --apply to update the numbers above.");
await mongoose.disconnect();
