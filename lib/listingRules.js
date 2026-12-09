// lib/listingRules.js
//
// THE ONE PLACE that decides how SmileBaba earns from a listing, and what a
// seller needs before posting it. Routes, controllers, orders and bookings
// all read from here, so the rules can't drift apart again.
//
//   SmileStays (apartments)            → no subscription · 10% of each booking
//   E-Commerce shop, Food, Pharmacy,   → no subscription · 5% of each sale
//   Delivery                             (seller must finish shop setup so
//                                         we know where to pay them)
//   Marketplace — everything else      → active subscription required
//   (vehicles, real estate, services,     · no commission
//   jobs, events, general…)
//
// To change a rate or move a category, change it here only.

export const STAY_CATS = new Set(["apartments", "properties", "hotels", "stays"]);

export const COMMISSION_CATS = new Set([
  "ecommerce",
  "phones",
  "fashion",
  "home-office",
  "food",
  "pharmacy",
  "delivery",
]);

export const RATES = {
  stays: 0.1,
  commission: 0.05,
  marketplace: 0,
};

/** How long a listing stays up when no subscription plan sets it. */
export const NON_PLAN_LISTING_DAYS = 365;

const main = (c) => String(c ?? "").trim().toLowerCase();

/** "stays" | "commission" | "marketplace" */
export function listingModel(categoryMain) {
  const c = main(categoryMain);
  if (STAY_CATS.has(c)) return "stays";
  if (COMMISSION_CATS.has(c)) return "commission";
  return "marketplace";
}

export const commissionRateFor = (categoryMain) => RATES[listingModel(categoryMain)];

export const needsSubscription = (categoryMain) => listingModel(categoryMain) === "marketplace";

/** True when the user has a live plan (any plan, the free one included). */
export function hasActiveSubscription(user) {
  const s = user?.subscription;
  if (!s?.plan || !s?.expiresAt) return false;
  if (s.status && !["active", "trialing"].includes(String(s.status))) return false;
  return new Date(s.expiresAt) > new Date();
}

/** Copy the apps and website show next to each choice. */
export function modelSummary(categoryMain) {
  const m = listingModel(categoryMain);
  if (m === "stays") return "No subscription. SmileBaba takes 10% of each paid booking.";
  if (m === "commission") return "No subscription. SmileBaba takes 5% of each paid order.";
  return "Marketplace listings need an active subscription. No commission on sales.";
}
