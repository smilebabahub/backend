// config/promoPricing.js
// Promotional campaign pricing — separate from subscription + boost pricing.
// Promo = paid video featured across TV, Radio, and social channels.

export const PROMO_TIERS = {
  starter: {
    label: "Starter",
    days: 7,
    badge: null,
    usd: 49,
    prices: { GHS: 749, NGN: 94898 },
    channels: ["tv", "radio", "social"],
    perks: [
      "1 week TV rotation",
      "Radio voiceover ad",
      "10 second video production",
      "Facebook + Instagram posts",
      "Basic analytics report",
    ],
  },
  growth: {
    label: "Growth",
    days: 14,
    badge: "Most Popular",
    usd: 159,
    prices: { GHS: 2499, NGN: 316621 },
    channels: ["tv", "radio", "social", "web"],
    perks: [
      "2 weeks TV rotation",
      "Radio + voiceover ad",
      "30 second video production",
      "All social platforms",
      "Featured on homepage",
      "Boosted ad listing",
      "Detailed analytics",
    ],
  },
  enterprise: {
    label: "Enterprise",
    days: 30,
    badge: "Best Value",
    usd: 259,
    prices: { GHS: 3999, NGN: 506670 },
    channels: ["tv", "radio", "social", "web"],
    perks: [
      "1 month TV rotation",
      "Daily radio plays",
      "All social + paid ads",
      "1 minute video production",
      "Homepage banner takeover",
      "Verified vendor badge",
      "Dedicated campaign manager",
      "Custom analytics dashboard",
    ],
  },
};

export const PROMO_TIER_NAMES = {
  starter: "Starter Promo",
  growth: "Growth Promo",
  enterprise: "Enterprise Promo",
};

// ─── Legacy helpers (keep for backwards compat) ────────────────────────
export function getPromoPrice(tier) {
  const t = PROMO_TIERS[tier];
  return t ? usdOf(tier, t) : null;
}

export function getPromoDays(tier) {
  return PROMO_TIERS[tier]?.days ?? 7;
}

// ─── Promotions are priced in US dollars for everyone ─────────────────
// One price list whatever the country (advertisers compare in dollars, and
// it's how TV/radio slots are sold). People in Ghana/Nigeria still PAY in
// cedis or naira (mobile money works) at the day's rate — see
// routes/promotionRoutes.js POST /:id/pay. `prices` above are legacy.
// Override per tier with env, e.g. PROMO_USD_GROWTH=149.
const usdOf = (id, t) => {
  const env = Number(process.env[`PROMO_USD_${String(id).toUpperCase()}`]);
  return Number.isFinite(env) && env > 0 ? env : t.usd;
};

// Returns the tiers as an ARRAY (shape the frontend expects):
//   [{ id, label, price, days, perks, currency:"USD", currencySymbol:"$", channels, badge? }]
export function tiersFor() {
  return Object.entries(PROMO_TIERS).map(([id, t]) => ({
    id,
    label: t.label,
    days: t.days,
    price: usdOf(id, t),
    currency: "USD",
    currencySymbol: "$",
    channels: t.channels ?? [],
    perks: t.perks ?? [],
    ...(t.badge ? { badge: t.badge } : {}),
  }));
}

// Returns { id, label, days, amount (USD), currency:"USD", channels, perks, badge? }
export function tierFor(id) {
  const t = PROMO_TIERS[id];
  if (!t) return null;
  return {
    id,
    label: t.label,
    days: t.days,
    amount: usdOf(id, t),
    currency: "USD",
    channels: t.channels ?? [],
    perks: t.perks ?? [],
    ...(t.badge ? { badge: t.badge } : {}),
  };
}
