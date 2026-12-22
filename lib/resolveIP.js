// lib/resolveIp.js — THE way to get a visitor's IP. Used by every rate
// limiter, the login lockout logs, analytics and fraud checks.
//
// IP spoofing, and why the old helpers were unsafe:
//   They fell back to X-Real-IP and the LEFTMOST X-Forwarded-For entry.
//   Anyone can send those headers ("X-Forwarded-For: 1.2.3.4"), so a script
//   could claim a new IP on every request and walk straight past every
//   rate limit (login, OTP, password reset, contact forms).
//
// What is trustworthy:
//   · CF-Connecting-IP — Cloudflare sits in front of Render and OVERWRITES
//     this header with the real visitor, whatever the visitor sent.
//   · req.ip — Express reads X-Forwarded-For from the RIGHT, skipping only
//     the proxies we told it about ("trust proxy", set in index.js), so the
//     entry it returns was written by our own proxy, not the visitor.
//   Nothing else is.
//
//   · x-sb-client-ip from OUR website's /api proxy (Vercel) — only when it
//     also carries x-sb-proxy-secret equal to WEB_PROXY_SECRET. Without it,
//     every website login would look like it came from one Vercel IP.
//
// WEB_PROXY_SECRET env: long random string, same value on Render and Vercel.
// IP_SOURCE env (optional):
//   "cloudflare" (default) — CF-Connecting-IP, else req.ip
//   "proxy"                — req.ip only (use if you ever leave Cloudflare)
// Check it once after deploy: GET /smilebaba/admin/ip-check (admin only)
// should show your real IP as `chosen`.

import crypto from "node:crypto";

const isIp = (s) => typeof s === "string" && /^[0-9a-f:.]{3,45}$/i.test(s.trim());

/** true when the request came through our own website proxy */
function fromOurProxy(req) {
  const want = process.env.WEB_PROXY_SECRET;
  const got = req.headers?.["x-sb-proxy-secret"];
  if (!want || want.length < 16 || typeof got !== "string") return false;
  const a = crypto.createHash("sha256").update(want).digest();
  const b = crypto.createHash("sha256").update(got).digest();
  return crypto.timingSafeEqual(a, b);
}

export function resolveClientIP(req) {
  const relayed = req.headers?.["x-sb-client-ip"];
  if (isIp(relayed) && fromOurProxy(req)) return relayed.trim();
  const mode = (process.env.IP_SOURCE || "cloudflare").toLowerCase();
  if (mode !== "proxy") {
    const cf = req.headers?.["cf-connecting-ip"];
    if (isIp(cf)) return cf.trim();
  }
  const ip = req.ip || req.socket?.remoteAddress || "";
  return String(ip).replace(/^::ffff:/, "");
}

/** Country from Cloudflare (same trust as the IP). null if unknown. */
export function cloudflareCountry(req) {
  if ((process.env.IP_SOURCE || "cloudflare").toLowerCase() === "proxy") return null;
  const c = String(req.headers?.["cf-ipcountry"] ?? "").toUpperCase();
  return /^[A-Z]{2}$/.test(c) && c !== "XX" && c !== "T1" ? c : null;
}

/** For the admin check page — never shown to normal users. */
export function ipDiagnostics(req) {
  return {
    chosen: resolveClientIP(req),
    viaWebsiteProxy: fromOurProxy(req),
    mode: process.env.IP_SOURCE || "cloudflare",
    cfConnectingIp: req.headers?.["cf-connecting-ip"] ?? null,
    cfCountry: req.headers?.["cf-ipcountry"] ?? null,
    reqIp: req.ip ?? null,
    xForwardedFor: req.headers?.["x-forwarded-for"] ?? null,
    note: "`chosen` must be YOUR public IP (compare with whatismyip.com). If it is a 10.x/172.x/Cloudflare address, set IP_SOURCE or TRUST_PROXY_HOPS on Render.",
  };
}

export default resolveClientIP;
