// models/bannedIdentityModel.js
//
// Emails and phone numbers of accounts removed for fraud, stored as
// SHA-256 hashes (never the raw value). Registration, Google/Facebook
// sign-up and phone changes check this so a removed fraudster can't
// simply sign up again with the same email or number.

import mongoose from "mongoose";
import crypto from "crypto";

const bannedIdentitySchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ["email", "phone"], required: true },
    hash: { type: String, required: true },
    reason: { type: String, default: "fraud", maxlength: 500 },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    bannedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true },
);

bannedIdentitySchema.index({ kind: 1, hash: 1 }, { unique: true });

export function normalizeEmail(email) {
  return String(email ?? "").trim().toLowerCase();
}
export function normalizePhone(phone) {
  // Digits only, last 9 — "+233 24 123 4567", "0241234567" and
  // "233241234567" all become the same key.
  const d = String(phone ?? "").replace(/\D/g, "");
  return d.length >= 9 ? d.slice(-9) : "";
}
export function identityHash(kind, value) {
  const v = kind === "email" ? normalizeEmail(value) : normalizePhone(value);
  if (!v) return null;
  return crypto.createHash("sha256").update(`${kind}:${v}`).digest("hex");
}

const BannedIdentity =
  mongoose.models.BannedIdentity || mongoose.model("BannedIdentity", bannedIdentitySchema);

/** True if this email (or phone) belongs to an account removed for fraud. */
export async function isBanned({ email, phone } = {}) {
  const hashes = [];
  const e = email ? identityHash("email", email) : null;
  const p = phone ? identityHash("phone", phone) : null;
  if (e) hashes.push({ kind: "email", hash: e });
  if (p) hashes.push({ kind: "phone", hash: p });
  if (!hashes.length) return false;
  return Boolean(await BannedIdentity.exists({ $or: hashes }));
}

export default BannedIdentity;
