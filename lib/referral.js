// lib/referral.js
//
// Marketer referral LINKS (www.smilebabahub.com/r/SMB-KWAME-4X9Z).
//
// THE RULES (one place, used by signup, the link page, and payment):
//
//   1. A person is attributed to ONE marketer, the first one whose link or
//      code they used. After that it's locked, so nobody can swap codes
//      later to get the discount again or move commission to a friend.
//      Only an admin can change it.
//   2. Attribution only sticks to someone who hasn't already paid for a
//      subscription. A paying vendor can't be "claimed" after the fact.
//   3. A marketer can't refer themselves (same email or phone).
//   4. Discount: 15% off the referred vendor's FIRST paid plan only.
//   5. Commission: 15% of the full price on EVERY paid subscription
//      payment the referred vendor makes, renewals included. This matches
//      what the marketer page promises.
//
// The code itself is still the key. The link just carries it, so old
// printed codes keep working: people can paste a link OR a code.

import Marketer from "../models/marketerModel.js";
import User from "../models/user.js";
import Purchase from "../models/purchaseModel.js";
import { cacheReferralCode, getReferralCode } from "./redis.js";
import { normalizePhone } from "./phone.js";

export const REFERRAL_DISCOUNT = 0.15;

const SITE = () =>
  (process.env.FRONTEND_URL || process.env.CLIENT_URL || "https://www.smilebabahub.com").replace(/\/+$/, "");

export const referralLink = (code) => `${SITE()}/r/${encodeURIComponent(code)}`;

/**
 * Accepts whatever someone pastes and returns the code, or null:
 *   "SMB-KWAME-4X9Z", "smb-kwame-4x9z", " SMB-KWAME-4X9Z ",
 *   "https://www.smilebabahub.com/r/SMB-KWAME-4X9Z",
 *   "smilebabahub.com/subscribe?ref=SMB-KWAME-4X9Z"
 */
export function parseReferralInput(input) {
  if (typeof input !== "string") return null;
  let s = input.trim();
  if (!s || s.length > 300) return null;
  const fromPath = s.match(/\/r\/([A-Za-z0-9-]{4,32})(?:[/?#]|$)/);
  const fromQuery = s.match(/[?&]ref=([A-Za-z0-9-]{4,32})(?:&|#|$)/);
  if (fromPath) s = fromPath[1];
  else if (fromQuery) s = fromQuery[1];
  s = s.toUpperCase();
  return /^[A-Z0-9][A-Z0-9-]{3,31}$/.test(s) ? s : null;
}

/** Active marketer for a code (Redis → DB), or null. */
export async function findActiveMarketer(codeOrInput) {
  const code = parseReferralInput(String(codeOrInput ?? ""));
  if (!code) return null;

  const cachedId = await getReferralCode(code);
  if (cachedId) {
    const m = await Marketer.findById(cachedId).select("name email phone referralCode isActive").lean();
    // The cache used to skip this check, so a deactivated marketer kept earning
    if (m?.isActive && m.referralCode === code) return m;
  }
  const m = await Marketer.findOne({ referralCode: code, isActive: true })
    .select("name email phone referralCode isActive")
    .lean();
  if (m) await cacheReferralCode(code, m._id);
  return m;
}

/** The marketer a user is attributed to (new field first, then the old one). */
export function attributedMarketerId(user) {
  return user?.referral?.marketer ?? user?.subscription?.referredBy ?? null;
}

/** Has this user ever completed a PAID subscription? */
export async function hasPaidSubscription(userId) {
  return Boolean(
    // Purchase rows are subscription payments only (boosts/orders live
    // elsewhere), so no type filter — the schema doesn't declare one.
    await Purchase.exists({ user: userId, status: "successful", amount: { $gt: 0 } }),
  );
}

/**
 * Attach a referral to a user, following the rules above.
 * @returns {{ ok: boolean, code?: string, marketer?: {name:string}, reason?: string, already?: boolean }}
 */
export async function attachReferral(userId, input, source = "link") {
  const marketer = await findActiveMarketer(input);
  if (!marketer) return { ok: false, reason: "INVALID_CODE" };

  const user = await User.findById(userId)
    .select("email phone country referral subscription.referredBy")
    .lean();
  if (!user) return { ok: false, reason: "NO_USER" };

  const current = attributedMarketerId(user);
  if (current) {
    const same = String(current) === String(marketer._id);
    return same
      ? { ok: true, already: true, code: marketer.referralCode, marketer: { name: marketer.name } }
      : { ok: false, reason: "ALREADY_REFERRED" };
  }

  // Self-referral
  const sameEmail =
    user.email && marketer.email && user.email.toLowerCase() === marketer.email.toLowerCase();
  const up = normalizePhone(user.phone, user.country);
  const mp = normalizePhone(marketer.phone);
  if (sameEmail || (up && mp && up === mp)) return { ok: false, reason: "SELF_REFERRAL" };

  if (await hasPaidSubscription(userId)) return { ok: false, reason: "ALREADY_PAYING" };

  // Atomic: only sets it if nobody else got there first
  const r = await User.updateOne(
    { _id: userId, "referral.marketer": { $in: [null, undefined] }, "subscription.referredBy": { $in: [null, undefined] } },
    {
      $set: {
        referral: { marketer: marketer._id, code: marketer.referralCode, at: new Date(), source },
      },
    },
  );
  if (r.modifiedCount === 0) return { ok: false, reason: "ALREADY_REFERRED" };
  return { ok: true, code: marketer.referralCode, marketer: { name: marketer.name } };
}

export const REASON_TEXT = {
  INVALID_CODE: "That referral link or code isn't valid.",
  ALREADY_REFERRED: "Your account is already linked to a referral.",
  SELF_REFERRAL: "You can't use your own referral link.",
  ALREADY_PAYING: "Referral links are for new vendors. Your account has already paid for a plan.",
  NO_USER: "Account not found.",
};
