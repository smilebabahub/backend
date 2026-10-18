// lib/sanitize.js
// Small, dependency-free input hardening used across the API.

/**
 * Escape user text before putting it in a $regex. Unescaped input like
 * "(a+)+$" makes MongoDB backtrack for seconds (ReDoS) — on a PUBLIC
 * search endpoint that's a one-request outage. Also caps length.
 */
export function escapeRegex(input, max = 80) {
  return String(input ?? "")
    .slice(0, max)
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Removes any object key that starts with "$" from req.body, recursively.
 * Stops operator injection like {"email": {"$ne": null}} reaching a query,
 * on every route at once instead of relying on each handler to cast.
 * (Express 5's default query parser doesn't build nested objects, so
 * req.query is already flat strings.)
 */
function strip(value, depth = 0) {
  if (depth > 20 || value === null || typeof value !== "object") return value;
  if (Buffer.isBuffer(value)) return value; // raw webhook bodies
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) value[i] = strip(value[i], depth + 1);
    return value;
  }
  for (const k of Object.keys(value)) {
    if (k.startsWith("$") || k === "__proto__" || k === "constructor" || k === "prototype") {
      delete value[k];
    } else {
      value[k] = strip(value[k], depth + 1);
    }
  }
  return value;
}

export function stripMongoOperators(req, _res, next) {
  if (req.body && typeof req.body === "object") strip(req.body);
  next();
}
