// lib/globalSettings.js — SmileBaba Global settings (admin → Global orders
// → Settings). Defaults are used until an admin saves something.
import AppSetting from "../models/appSetting.js";

export const GLOBAL_DEFAULTS = {
  markupPct: 10, // added on top of AliExpress's price
  shippingUsd: 0, // flat per order (most AliExpress items ship free)
  autoPlace: true, // place automatically when the store is verified + DS keys exist
  minStoreRating: 95, // % positive feedback for "verified"
  minStoreOrders: 100, // items sold for "verified"
  blockedShops: [], // never auto-place from these shop names
  maxOrderUsd: 500, // larger baskets always go to an admin
};

let cached = null;
let cachedAt = 0;

export async function getGlobalSettings() {
  if (cached && Date.now() - cachedAt < 60_000) return cached;
  const row = await AppSetting.findOne({ key: "global" }).lean().catch(() => null);
  cached = { ...GLOBAL_DEFAULTS, ...(row?.value ?? {}) };
  cachedAt = Date.now();
  return cached;
}

const clamp = (n, lo, hi, d) => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d;
};

export async function saveGlobalSettings(patch = {}) {
  const cur = await getGlobalSettings();
  const next = {
    markupPct: clamp(patch.markupPct ?? cur.markupPct, 0, 100, cur.markupPct),
    shippingUsd: clamp(patch.shippingUsd ?? cur.shippingUsd, 0, 500, cur.shippingUsd),
    autoPlace: typeof patch.autoPlace === "boolean" ? patch.autoPlace : cur.autoPlace,
    minStoreRating: clamp(patch.minStoreRating ?? cur.minStoreRating, 0, 100, cur.minStoreRating),
    minStoreOrders: clamp(patch.minStoreOrders ?? cur.minStoreOrders, 0, 1e7, cur.minStoreOrders),
    blockedShops: Array.isArray(patch.blockedShops)
      ? patch.blockedShops.map((s) => String(s).trim().slice(0, 80)).filter(Boolean).slice(0, 200)
      : cur.blockedShops,
    maxOrderUsd: clamp(patch.maxOrderUsd ?? cur.maxOrderUsd, 1, 100000, cur.maxOrderUsd),
  };
  await AppSetting.updateOne({ key: "global" }, { $set: { value: next } }, { upsert: true });
  cached = next;
  cachedAt = Date.now();
  return next;
}
