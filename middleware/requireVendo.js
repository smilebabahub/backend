// middleware/requireVendo.js
//
// Who may post / boost what. The rules live in lib/listingRules.js:
//
//   SmileStays            → any signed-in account
//   E-Commerce/Food/…     → a set-up seller (shop details done). No subscription.
//   Marketplace           → a set-up seller WITH an active subscription
//
// A 403 always carries a `code` the apps and website act on:
//   ONBOARDING_REQUIRED   → send them to /onboarding (shop setup)
//   SUBSCRIPTION_REQUIRED → send them to /subscribe, then back
//
// Nothing here trusts the token for role or plan — always read fresh.

import User from "../models/user.js";
import VendorOnboarding from "../models/vendorOnboardingModel.js";
import { listingModel, hasActiveSubscription, modelSummary } from "../lib/listingRules.js";

/** Finished shop setup (or an account that was a vendor before onboarding existed). */
export async function isSetUpSeller(user) {
  if (!user) return false;
  if (user.role === "admin" || user.role === "vendor") return true;
  const ob = await VendorOnboarding.findOne({ user: user._id }).select("status").lean();
  return ob?.status === "complete";
}

const SUB_REQUIRED = (expired) => ({
  code: "SUBSCRIPTION_REQUIRED",
  message: expired
    ? "Your subscription has expired. Renew it to post or promote Marketplace listings."
    : "Marketplace listings need an active subscription. Choose a plan to continue — E-Commerce, Food and SmileStays don't need one.",
  subscribeUrl: "/subscribe",
});

const ONBOARDING_REQUIRED = {
  code: "ONBOARDING_REQUIRED",
  message: "Finish setting up your shop first, so we know who you are and where to pay you.",
  onboardingUrl: "/onboarding",
};

/**
 * Decide for one category. Returns null when allowed, else { status, body }.
 * Exported so createAd/updateAd can re-check when the category changes.
 */
export async function postingDenial(userId, categoryMain) {
  const model = listingModel(categoryMain);
  if (model === "stays") return null;

  const user = await User.findById(userId).select("role subscription").lean();
  if (!user) return { status: 404, body: { message: "User not found" } };
  if (user.role === "admin") return null;

  if (!(await isSetUpSeller(user))) return { status: 403, body: { ...ONBOARDING_REQUIRED, model } };

  if (model === "marketplace" && !hasActiveSubscription(user)) {
    const expired = !!user.subscription?.expiresAt;
    return { status: 403, body: { ...SUB_REQUIRED(expired), model } };
  }
  return null;
}

/** POST /ads — category comes from the body. */
export const requirePostingAccess = async (req, res, next) => {
  try {
    if (!req.user?.userId) return res.status(401).json({ message: "Authentication required" });
    const denial = await postingDenial(req.user.userId, req.body?.category?.main);
    if (denial) return res.status(denial.status).json(denial.body);
    next();
  } catch (err) {
    console.error("requirePostingAccess:", err);
    res.status(500).json({ message: "Couldn't check your account. Please try again." });
  }
};

/** Routes on an existing ad (boost) — category comes from the ad
 *  (:id in the path, or adId in the body for boost payments). */
export const requireAccessForAd = async (req, res, next) => {
  try {
    if (!req.user?.userId) return res.status(401).json({ message: "Authentication required" });
    const { default: Ad } = await import("../models/adModel.js");
    const id = req.params?.id ?? req.body?.adId;
    if (!id || !/^[a-f0-9]{24}$/i.test(String(id))) return res.status(400).json({ message: "Which listing?" });
    const ad = await Ad.findById(id).select("category.main").lean();
    if (!ad) return res.status(404).json({ message: "Ad not found" });
    const denial = await postingDenial(req.user.userId, ad.category?.main);
    if (denial) return res.status(denial.status).json(denial.body);
    next();
  } catch (err) {
    console.error("requireAccessForAd:", err);
    res.status(500).json({ message: "Couldn't check your account. Please try again." });
  }
};

/**
 * Old name, kept for routes that really are "paid vendors only".
 * Same subscription check as Marketplace posting.
 */
export const requireVendor = async (req, res, next) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ message: "Authentication required" });
    const user = await User.findById(userId).select("role subscription").lean();
    if (!user) return res.status(404).json({ message: "User not found" });
    if (user.role === "admin") return next();
    if (!(await isSetUpSeller(user))) return res.status(403).json(ONBOARDING_REQUIRED);
    if (!hasActiveSubscription(user)) return res.status(403).json(SUB_REQUIRED(!!user.subscription?.expiresAt));
    next();
  } catch (error) {
    console.error("requireVendor error:", error);
    res.status(500).json({ message: "Authorization check failed" });
  }
};

export { modelSummary };
