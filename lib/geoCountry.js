// lib/geoCountry.js — IP → country code, only when Cloudflare didn't say.
// Replaces http://ip-api.com (plain http: the answer could be tampered with
// in transit, and every lookup leaked the visitor's IP unencrypted).
import axios from "axios";

const cache = new Map(); // ip → { code, at }
const TTL = 6 * 3600_000;

export async function countryCodeForIp(ip) {
  const clean = String(ip ?? "").replace(/^::ffff:/, "").trim();
  if (!clean || clean === "::1" || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(clean)) return null;
  const hit = cache.get(clean);
  if (hit && Date.now() - hit.at < TTL) return hit.code;
  try {
    const { data } = await axios.get(`https://ipapi.co/${encodeURIComponent(clean)}/country/`, {
      timeout: 2500,
      responseType: "text",
    });
    const code = /^[A-Z]{2}$/.test(String(data).trim()) ? String(data).trim() : null;
    cache.set(clean, { code, at: Date.now() });
    if (cache.size > 5000) cache.delete(cache.keys().next().value);
    return code;
  } catch {
    return null;
  }
}
