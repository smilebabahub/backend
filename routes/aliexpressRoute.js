// routes/aliexpressRoute.js
//
// Public AliExpress catalogue (affiliate) — mounted at /smilebaba/aliexpress
//
//   GET /status                → { enabled }            (clients hide the shop when false)
//   GET /products?q=&page=&sort=&country=
//   GET /products/:id?country=
//   GET /link/:id              → { url }  tracked link (the app opens it)
//   GET /go/:id                → 302 to the tracked link (website buttons)
//
// No login needed to browse. Every request is rate-limited per IP, inputs
// are validated, and the tracked link is always built on the server from
// the product id — a client can't make us redirect anywhere else.

import express from "express";
import crypto from "crypto";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import optionalAuth from "../middleware/optionalAuth.js";
import { resolveClientIP } from "../lib/resolveIp.js";
import AffiliateClick from "../models/affiliateClickModel.js";
import {
  aliexpressEnabled,
  searchProducts,
  GLOBAL_SEGMENTS,
  getProduct,
  getTrackedLink,
} from "../lib/aliexpress.js";

const router = express.Router();

const keyByIp = (req) => {
  const ip = resolveClientIP(req) || req.ip || "127.0.0.1";
  try {
    return ipKeyGenerator(ip);
  } catch {
    return ip;
  }
};
const browseLimiter = rateLimit({
  windowMs: 60_000,
  max: 90,
  keyGenerator: keyByIp,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many requests. Slow down a little." },
});
const clickLimiter = rateLimit({
  windowMs: 60_000,
  max: 30,
  keyGenerator: keyByIp,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many requests. Slow down a little." },
});

const COUNTRIES = new Set(["Ghana", "Nigeria"]);
const pickCountry = (req) => {
  const c = String(req.query.country ?? "");
  if (COUNTRIES.has(c)) return c;
  const cf = String(req.headers["cf-ipcountry"] ?? "").toUpperCase();
  return cf === "NG" ? "Nigeria" : "Ghana";
};

function disabled(res) {
  return res.status(200).json({ enabled: false, items: [], page: 1, hasMore: false });
}

function upstreamFailed(res, err, what) {
  console.error(`[aliexpress] ${what} failed: ${err.code ?? ""} ${err.message}`);
  return res.status(502).json({ message: "Couldn't reach the AliExpress shop right now. Try again shortly." });
}

router.get("/status", (req, res) => {
  res.set("Cache-Control", "public, max-age=300");
  res.json({ enabled: aliexpressEnabled() });
});

// Shopping sections (tabs) — same list for the app and the website
router.get("/segments", (req, res) => {
  res.set("Cache-Control", "public, max-age=3600");
  res.json({ segments: GLOBAL_SEGMENTS.map(({ id, label, emoji }) => ({ id, label, emoji })) });
});

router.get("/products", browseLimiter, async (req, res) => {
  if (!aliexpressEnabled()) return disabled(res);
  const q = typeof req.query.q === "string" ? req.query.q : "";
  if (q.length > 80) return res.status(400).json({ message: "Search is too long." });
  try {
    const out = await searchProducts({
      q,
      page: req.query.page,
      sort: typeof req.query.sort === "string" ? req.query.sort : "popular",
      country: pickCountry(req),
      segment: typeof req.query.segment === "string" ? req.query.segment.slice(0, 20) : "all",
    });
    res.set("Cache-Control", "public, max-age=300");
    res.json({ enabled: true, ...out });
  } catch (err) {
    upstreamFailed(res, err, "search");
  }
});

router.get("/products/:id", browseLimiter, async (req, res) => {
  if (!aliexpressEnabled()) return res.status(404).json({ message: "Not available", enabled: false });
  if (!/^\d{6,20}$/.test(req.params.id)) return res.status(400).json({ message: "Invalid product" });
  try {
    const item = await getProduct(req.params.id, { country: pickCountry(req) });
    if (!item) {
      return res.status(404).json({ message: "This product isn't available or doesn't ship to your country." });
    }
    res.set("Cache-Control", "public, max-age=600");
    res.json({ enabled: true, item });
  } catch (err) {
    upstreamFailed(res, err, "detail");
  }
});

async function recordClick(req, id, platform) {
  try {
    const salt = process.env.JWT_ACCESS_SECRET || "salt";
    const visitor = crypto
      .createHash("sha256")
      .update(`${salt}:${resolveClientIP(req) ?? ""}:${req.headers["user-agent"] ?? ""}`)
      .digest("hex")
      .slice(0, 32);
    const country = pickCountry(req);
    await AffiliateClick.create({
      productId: id,
      title: typeof req.query.t === "string" ? req.query.t.replace(/[<>]/g, "").slice(0, 200) : "",
      user: req.user?.userId ?? null,
      country: COUNTRIES.has(country) ? country : "Other",
      platform,
      visitor,
    });
  } catch (e) {
    console.warn("[aliexpress] click log:", e.message);
  }
}

// App: returns the link; the app opens it (hands off to the AliExpress app if installed)
router.get("/link/:id", clickLimiter, optionalAuth, async (req, res) => {
  if (!aliexpressEnabled()) return res.status(404).json({ message: "Not available" });
  if (!/^\d{6,20}$/.test(req.params.id)) return res.status(400).json({ message: "Invalid product" });
  try {
    const url = await getTrackedLink(req.params.id);
    if (!url) return res.status(404).json({ message: "This product isn't available right now." });
    recordClick(req, req.params.id, "app");
    res.set("Cache-Control", "no-store");
    res.json({ url });
  } catch (err) {
    upstreamFailed(res, err, "link");
  }
});

// Website: a plain link the browser follows
router.get("/go/:id", clickLimiter, optionalAuth, async (req, res) => {
  const back = (process.env.CLIENT_URL || "https://www.smilebabahub.com").replace(/\/+$/, "");
  if (!aliexpressEnabled() || !/^\d{6,20}$/.test(req.params.id)) return res.redirect(302, `${back}/ecommerce`);
  try {
    const url = await getTrackedLink(req.params.id);
    if (!url) return res.redirect(302, `${back}/ecommerce/global/${req.params.id}?unavailable=1`);
    recordClick(req, req.params.id, "web");
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer-when-downgrade");
    return res.redirect(302, url);
  } catch (err) {
    console.error(`[aliexpress] go failed: ${err.code ?? ""} ${err.message}`);
    return res.redirect(302, `${back}/ecommerce/global/${req.params.id}?unavailable=1`);
  }
});

export default router;
