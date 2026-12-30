// lib/aliexpress.js
//
// AliExpress Affiliate (Portals) API client — server side only.
//
// HOW THE MONEY WORKS
//   We show AliExpress products in SmileBaba's own pages. When someone taps
//   "Buy on AliExpress" they go through a promotion link tied to OUR
//   tracking id; AliExpress pays SmileBaba a commission on what they buy.
//   We never take payment for these items and never place orders.
//
// SECURITY
//   · App key/secret and tracking id live only in env (Render). Nothing in
//     this file sends them to a browser or the app.
//   · Callers can't choose which API method runs — only the functions
//     exported here, each with its own validated inputs.
//   · Everything that comes back is reduced to a fixed set of fields;
//     links and images are kept only if they point at AliExpress hosts, so
//     a bad upstream response can't turn into an open redirect or XSS.
//   · Responses are cached in memory, so a traffic spike doesn't turn into
//     an AliExpress rate-limit ban.
//
// ENV
//   ALIEXPRESS_APP_KEY       App Key from openservice.aliexpress.com
//   ALIEXPRESS_APP_SECRET    App Secret (never commit, never log)
//   ALIEXPRESS_TRACKING_ID   Tracking ID from portals.aliexpress.com
//   ALIEXPRESS_ENABLED       "false" hides the AliExpress shop everywhere (kill switch)
//   ALIEXPRESS_GATEWAY       optional, default https://api-sg.aliexpress.com/sync
//
// SIGNING (AliExpress Open Platform, "sha256")
//   sort every parameter except `sign` by name → join name+value with no
//   separators → HMAC-SHA256 with the app secret → uppercase hex.

import crypto from "crypto";
import { fetchMidRate } from "./fxRates.js";

const GATEWAY = process.env.ALIEXPRESS_GATEWAY || "https://api-sg.aliexpress.com/sync";

export function aliexpressConfigured() {
  return Boolean(
    process.env.ALIEXPRESS_APP_KEY &&
      process.env.ALIEXPRESS_APP_SECRET &&
      process.env.ALIEXPRESS_TRACKING_ID,
  );
}
export function aliexpressEnabled() {
  return process.env.ALIEXPRESS_ENABLED !== "false" && aliexpressConfigured();
}

// ── Signing ───────────────────────────────────────────────────────────────
export function signParams(params, secret) {
  const base = Object.keys(params)
    .filter((k) => k !== "sign" && params[k] !== undefined && params[k] !== null && params[k] !== "")
    .sort()
    .map((k) => `${k}${params[k]}`)
    .join("");
  return crypto.createHmac("sha256", secret).update(base, "utf8").digest("hex").toUpperCase();
}

// ── Cache (in-process, capped) ────────────────────────────────────────────
const cache = new Map();
const MAX_ENTRIES = 800;
function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (Date.now() > hit.exp) {
    cache.delete(key);
    return undefined;
  }
  return hit.value;
}
function cacheSet(key, value, ttlMs) {
  if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value); // oldest first
  cache.set(key, { value, exp: Date.now() + ttlMs });
}
export function _clearAliexpressCache() {
  cache.clear();
}

// ── Raw call ──────────────────────────────────────────────────────────────
export class AliExpressError extends Error {
  constructor(message, code, requestId) {
    super(message);
    this.code = code;
    this.requestId = requestId;
  }
}

/** Only these methods can ever be called. */
const ALLOWED_METHODS = new Set([
  "aliexpress.affiliate.product.query",
  "aliexpress.affiliate.hotproduct.query",
  "aliexpress.affiliate.productdetail.get",
  "aliexpress.affiliate.link.generate",
  "aliexpress.affiliate.category.get",
  "aliexpress.affiliate.order.list",
]);

async function call(method, business = {}) {
  if (!ALLOWED_METHODS.has(method)) throw new AliExpressError("Method not allowed", "METHOD_NOT_ALLOWED");
  if (!aliexpressConfigured()) throw new AliExpressError("AliExpress isn't configured", "NOT_CONFIGURED");

  const params = {
    app_key: process.env.ALIEXPRESS_APP_KEY,
    method,
    sign_method: "sha256",
    timestamp: String(Date.now()),
    ...Object.fromEntries(
      Object.entries(business).filter(([, v]) => v !== undefined && v !== null && v !== ""),
    ),
  };
  params.sign = signParams(params, process.env.ALIEXPRESS_APP_SECRET);

  let res;
  try {
    res = await fetch(GATEWAY, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(12_000),
    });
  } catch (err) {
    throw new AliExpressError(`AliExpress unreachable: ${err.message}`, "NETWORK");
  }
  const data = await res.json().catch(() => null);
  if (!data) throw new AliExpressError(`AliExpress returned HTTP ${res.status}`, "BAD_RESPONSE");

  // Gateway-level errors come in two shapes
  if (data.error_response) {
    const e = data.error_response;
    throw new AliExpressError(e.msg || e.sub_msg || "AliExpress error", e.code || e.sub_code, e.request_id);
  }
  if (data.code && data.code !== "0" && !data[`${method.replace(/\./g, "_")}_response`]) {
    throw new AliExpressError(data.message || "AliExpress error", data.code, data.request_id);
  }

  const body = data[`${method.replace(/\./g, "_")}_response`];
  const resp = body?.resp_result;
  if (!resp) throw new AliExpressError("Unexpected AliExpress response", "BAD_RESPONSE", data.request_id);
  if (Number(resp.resp_code) !== 200) {
    // 405 = "no results" on several affiliate methods — treat as empty
    if (Number(resp.resp_code) === 405) return {};
    throw new AliExpressError(resp.resp_msg || "AliExpress error", `RESP_${resp.resp_code}`, body?.request_id);
  }
  return resp.result ?? {};
}

// ── Sanitising what comes back ────────────────────────────────────────────
const IMG_HOST = /^https:\/\/([a-z0-9-]+\.)*(alicdn\.com|aliexpress-media\.com|aliexpress\.com)\//i;
const LINK_HOST = /^https:\/\/([a-z0-9-]+\.)*(aliexpress\.com|aliexpress\.us|aliexpress\.ru)\//i;

function cleanImg(u) {
  if (typeof u !== "string") return null;
  let url = u.trim();
  if (url.startsWith("//")) url = `https:${url}`;
  url = url.replace(/^http:\/\//i, "https://");
  return IMG_HOST.test(url) && url.length < 600 ? url : null;
}
export function cleanLink(u) {
  if (typeof u !== "string") return null;
  const url = u.trim().replace(/^http:\/\//i, "https://");
  return LINK_HOST.test(url) && url.length < 2000 ? url : null;
}
const num = (v) => {
  const n = Number(String(v ?? "").replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) ? n : 0;
};
const text = (v, max = 300) =>
  typeof v === "string"
    ? v.replace(/<[^>]*>/g, "").replace(/[\u0000-\u001f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, max)
    : "";

const CURRENCY = { Ghana: "GHS", Nigeria: "NGN" };
const SHIP_TO = { Ghana: "GH", Nigeria: "NG" };
export const countryCode = (country) => SHIP_TO[country] ?? "GH";

async function usdTo(currency) {
  try {
    return await fetchMidRate("USD", currency);
  } catch {
    return null;
  }
}

/** One product, in the shape both the app and website render. */
function normalise(p, { rate, currency }) {
  const id = String(p.product_id ?? "").replace(/\D/g, "");
  if (!id) return null;
  const image = cleanImg(p.product_main_image_url);
  if (!image) return null;

  const usd = num(p.target_sale_price ?? p.sale_price ?? p.app_sale_price);
  const usdWas = num(p.target_original_price ?? p.original_price);
  const toLocal = (v) => (rate && v ? Math.round(v * rate) : null);

  const smalls = p.product_small_image_urls?.string ?? p.product_small_image_urls ?? [];
  const images = [image, ...(Array.isArray(smalls) ? smalls : [])]
    .map(cleanImg)
    .filter(Boolean)
    .filter((v, i, a) => a.indexOf(v) === i)
    .slice(0, 8);

  return {
    id,
    source: "aliexpress",
    title: text(p.product_title, 200),
    image,
    images,
    price: {
      usd,
      usdWas: usdWas > usd ? usdWas : null,
      local: toLocal(usd),
      localWas: usdWas > usd ? toLocal(usdWas) : null,
      currency,
      approximate: true,
    },
    discount: text(p.discount, 8) || null, // e.g. "35%"
    rating: num(p.evaluate_rate) || null, // % positive, e.g. 96.4
    orders: Math.round(num(p.lastest_volume)) || 0,
    shipDays: num(p.ship_to_days) || null,
    category: text(p.second_level_category_name || p.first_level_category_name, 60) || null,
    shop: text(p.shop_name, 80) || null,
    // Kept server-side for /go — not needed by clients, so not sent
    _link: cleanLink(p.promotion_link),
  };
}

function publicShape(item) {
  if (!item) return item;
  const { _link, ...rest } = item;
  return rest;
}

// ── Public functions ──────────────────────────────────────────────────────
const SORTS = {
  popular: "LAST_VOLUME_DESC",
  price_asc: "SALE_PRICE_ASC",
  price_desc: "SALE_PRICE_DESC",
};

const FIELDS =
  "product_id,product_title,product_main_image_url,product_small_image_urls,target_sale_price,target_original_price,target_sale_price_currency,discount,evaluate_rate,lastest_volume,promotion_link,first_level_category_name,second_level_category_name,shop_name,ship_to_days";

/**
 * Search / browse.
 * @param {{ q?: string, page?: number, sort?: string, country?: string }} opts
 */
// ── Segments ─────────────────────────────────────────────────────────
// Fixed shopping sections for SmileBaba Global (app + website show the same
// tabs). Each maps to search words; a search inside a segment adds them.
export const GLOBAL_SEGMENTS = [
  { id: "all", label: "All", emoji: "✨", words: "" },
  { id: "phones", label: "Phones & gadgets", emoji: "📱", words: "phone accessories gadgets" },
  { id: "women", label: "Women", emoji: "👗", words: "women fashion clothing" },
  { id: "men", label: "Men", emoji: "👔", words: "men fashion clothing" },
  { id: "beauty", label: "Beauty", emoji: "💄", words: "beauty makeup skincare" },
  { id: "hair", label: "Hair & wigs", emoji: "💇🏾‍♀️", words: "human hair wigs" },
  { id: "shoes", label: "Shoes & bags", emoji: "👟", words: "shoes handbags" },
  { id: "home", label: "Home & kitchen", emoji: "🏠", words: "home kitchen gadgets" },
  { id: "watches", label: "Watches & jewelry", emoji: "⌚", words: "watches jewelry" },
  { id: "kids", label: "Kids & baby", emoji: "🧸", words: "baby kids toys" },
  { id: "computers", label: "Computers", emoji: "💻", words: "computer laptop accessories" },
  { id: "sports", label: "Sports", emoji: "⚽", words: "sports fitness outdoor" },
  { id: "car", label: "Car", emoji: "🚗", words: "car accessories" },
];
const SEGMENT_WORDS = Object.fromEntries(GLOBAL_SEGMENTS.map((g) => [g.id, g.words]));

export async function searchProducts({ q = "", page = 1, sort = "popular", country = "Ghana", segment = "all" } = {}) {
  const typed = text(q, 80);
  const segWords = SEGMENT_WORDS[segment] ?? "";
  // A search inside a segment narrows it ("red" in Women → "red women fashion clothing")
  const keywords = text([typed, segWords].filter(Boolean).join(" "), 120);
  const pageNo = Math.min(Math.max(Number.parseInt(page, 10) || 1, 1), 50);
  const sortKey = SORTS[sort] ? sort : "popular";
  const ship = countryCode(country);
  const currency = CURRENCY[country] ?? "GHS";

  const key = `search:${ship}:${sortKey}:${pageNo}:${keywords.toLowerCase()}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const common = {
    fields: FIELDS,
    page_no: pageNo,
    page_size: 40,
    target_currency: "USD",
    target_language: "EN",
    tracking_id: process.env.ALIEXPRESS_TRACKING_ID,
    ship_to_country: ship,
    sort: SORTS[sortKey],
  };

  // Why the shop could be empty even with working keys: AliExpress only
  // returns products it has flagged as shipping to Ghana/Nigeria, and "hot
  // products" is a small curated list that's often empty for GH/NG. So we
  // step down until something comes back:
  //   1. what was asked, shipping to this country
  //   2. (browse only) a popular search, shipping to this country
  //   3. the same without the shipping filter — the product page then says
  //      to confirm delivery on AliExpress
  const has = (r) => (r?.products?.product?.length ?? 0) > 0;
  const browseWords = "best seller";
  let shipsConfirmed = true;
  let result = keywords
    ? await call("aliexpress.affiliate.product.query", { ...common, keywords })
    : await call("aliexpress.affiliate.hotproduct.query", common).catch(() => ({}));
  if (!keywords && !has(result)) {
    result = await call("aliexpress.affiliate.product.query", { ...common, keywords: browseWords });
  }
  if (!has(result)) {
    const { ship_to_country: _drop, ...anywhere } = common;
    result = await call("aliexpress.affiliate.product.query", { ...anywhere, keywords: keywords || browseWords });
    shipsConfirmed = false;
    if (!has(result)) {
      console.warn(`[aliexpress] no products for "${keywords || "(browse)"}" (${ship}) even without the shipping filter — check the tracking id / app status in AliExpress Portals`);
    }
  }

  const rate = await usdTo(currency);
  const raw = result?.products?.product ?? [];
  const items = raw.map((p) => normalise(p, { rate, currency })).filter(Boolean);

  // Remember each item's tracked link for /go, without another API call
  for (const it of items) if (it._link) cacheSet(`link:${it.id}`, it._link, 6 * 60 * 60 * 1000);

  const total = Number(result?.total_record_count) || 0;
  const out = {
    items: items.map(publicShape),
    page: pageNo,
    hasMore: items.length > 0 && pageNo * 40 < Math.min(total || 2000, 2000),
    currency,
    // false = AliExpress didn't confirm delivery to this country for these
    shipsConfirmed,
    rateNote: rate ? null : "Prices in USD (exchange rate unavailable)",
  };
  // Don't hold an empty page for long — it may just be a hiccup
  cacheSet(key, out, (items.length ? 15 : 1) * 60 * 1000);
  return out;
}

/** One product's detail. Returns null if AliExpress doesn't have it (or won't ship it). */
export async function getProduct(id, { country = "Ghana" } = {}) {
  const pid = String(id ?? "");
  if (!/^\d{6,20}$/.test(pid)) return null;
  const ship = countryCode(country);
  const currency = CURRENCY[country] ?? "GHS";

  const key = `product:${ship}:${pid}`;
  const cached = cacheGet(key);
  if (cached !== undefined) return cached;

  const result = await call("aliexpress.affiliate.productdetail.get", {
    product_ids: pid,
    fields: FIELDS,
    target_currency: "USD",
    target_language: "EN",
    tracking_id: process.env.ALIEXPRESS_TRACKING_ID,
    country: ship,
  });
  let p = result?.products?.product?.[0];
  if (!p) {
    // Same step-down as search: show it, and say to confirm delivery there
    const again = await call("aliexpress.affiliate.productdetail.get", {
      product_ids: pid,
      fields: FIELDS,
      target_currency: "USD",
      target_language: "EN",
      tracking_id: process.env.ALIEXPRESS_TRACKING_ID,
    }).catch(() => ({}));
    p = again?.products?.product?.[0];
    if (p) p.__shipsUnconfirmed = true;
  }
  const rate = await usdTo(currency);
  const item = p ? normalise(p, { rate, currency }) : null;
  if (item) item.shipsConfirmed = !p.__shipsUnconfirmed;
  if (item?._link) cacheSet(`link:${pid}`, item._link, 6 * 60 * 60 * 1000);
  const out = item ? publicShape(item) : null;
  cacheSet(key, out, (out ? 60 : 10) * 60 * 1000);
  return out;
}

/**
 * The tracked "Buy on AliExpress" link for a product. Always built on the
 * server from the product id — never from a URL a client sent — so this
 * can't be abused as an open redirect.
 */
export async function getTrackedLink(id) {
  const pid = String(id ?? "");
  if (!/^\d{6,20}$/.test(pid)) return null;

  const cached = cacheGet(`link:${pid}`);
  if (cached) return cached;

  const result = await call("aliexpress.affiliate.link.generate", {
    promotion_link_type: 0,
    source_values: `https://www.aliexpress.com/item/${pid}.html`,
    tracking_id: process.env.ALIEXPRESS_TRACKING_ID,
  });
  const link = cleanLink(result?.promotion_links?.promotion_link?.[0]?.promotion_link);
  if (link) cacheSet(`link:${pid}`, link, 6 * 60 * 60 * 1000);
  return link;
}

/**
 * Admin: live check. "Connected" isn't enough — it also reports how many
 * products AliExpress actually returns for each country, which is what the
 * shop shows. A working key with 0 products usually means the tracking id
 * isn't approved yet, or the app hasn't been granted the affiliate APIs.
 */
export async function testConnection() {
  if (!aliexpressConfigured()) return { ok: false, code: "NOT_CONFIGURED", message: "Set ALIEXPRESS_APP_KEY, ALIEXPRESS_APP_SECRET and ALIEXPRESS_TRACKING_ID on Render." };
  const base = {
    page_size: 10,
    page_no: 1,
    fields: "product_id,product_title,product_main_image_url",
    target_currency: "USD",
    target_language: "EN",
    tracking_id: process.env.ALIEXPRESS_TRACKING_ID,
  };
  const count = (r) => Number(r?.products?.product?.length ?? 0);
  const step = async (label, method, extra) => {
    try {
      return { label, products: count(await call(method, { ...base, ...extra })) };
    } catch (err) {
      return { label, products: 0, error: `${err.message}${err.code ? ` (${err.code})` : ""}` };
    }
  };
  const checks = await Promise.all([
    step("Search, ships to Ghana", "aliexpress.affiliate.product.query", { keywords: "phone case", ship_to_country: "GH" }),
    step("Search, ships to Nigeria", "aliexpress.affiliate.product.query", { keywords: "phone case", ship_to_country: "NG" }),
    step("Search, any country", "aliexpress.affiliate.product.query", { keywords: "phone case" }),
    step("Hot products, Ghana", "aliexpress.affiliate.hotproduct.query", { ship_to_country: "GH" }),
  ]);
  const anyProducts = checks.some((c) => c.products > 0);
  const firstError = checks.find((c) => c.error)?.error;
  return {
    ok: anyProducts,
    sample: checks[0].products,
    checks,
    message: anyProducts
      ? null
      : firstError
        ? `AliExpress answered with an error: ${firstError}`
        : "Keys work, but AliExpress returned no products. In portals.aliexpress.com check the tracking id is approved, and in openservice.aliexpress.com that the app has the Affiliate API permissions.",
  };
}

/**
 * Admin: affiliate orders (commission) for the last N days.
 * AliExpress reports these in its own time zone (US Pacific), with a
 * delay of a few hours; treat the numbers as an estimate until AliExpress
 * marks them settled in the Portals dashboard.
 */
export async function listCommissionOrders({ days = 30 } = {}) {
  const span = Math.min(Math.max(Number(days) || 30, 1), 90);
  const fmt = (d) =>
    new Intl.DateTimeFormat("sv-SE", {
      timeZone: "America/Los_Angeles",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    })
      .format(d)
      .replace("T", " ");
  const end = new Date();
  const start = new Date(end.getTime() - span * 86400_000);

  const orders = [];
  for (let page = 1; page <= 10; page++) {
    const r = await call("aliexpress.affiliate.order.list", {
      start_time: fmt(start),
      end_time: fmt(end),
      status: "Payment Completed",
      page_no: page,
      page_size: 50,
      fields:
        "order_id,order_status,paid_amount,paid_time,estimated_paid_commission,commission_rate,product_title,product_id,settled_currency",
    });
    const list = r?.orders?.order ?? [];
    for (const o of list) {
      orders.push({
        orderId: text(String(o.order_id ?? ""), 30),
        status: text(o.order_status, 40),
        paid: num(o.paid_amount),
        commission: num(o.estimated_paid_commission),
        rate: text(o.commission_rate, 10),
        paidAt: text(o.paid_time, 30),
        product: text(o.product_title, 120),
        currency: text(o.settled_currency, 5) || "USD",
      });
    }
    if (list.length < 50) break;
  }
  return {
    days: span,
    count: orders.length,
    totalPaid: Math.round(orders.reduce((s, o) => s + o.paid, 0) * 100) / 100,
    totalCommission: Math.round(orders.reduce((s, o) => s + o.commission, 0) * 100) / 100,
    orders: orders.slice(0, 200),
  };
}
