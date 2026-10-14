// middleware/optionalAuth.js
// Attaches req.user when a valid token is present, otherwise carries on as a
// guest. Previously verified with JWT_SECRET while tokens are signed with
// JWT_ACCESS_SECRET, so it never recognised anyone — and it ignored cookies.

import { readAccessToken, verifyAccessToken } from "../lib/authToken.js";

export default async function optionalAuth(req, _res, next) {
  const token = readAccessToken(req);
  if (token) {
    try {
      const decoded = await verifyAccessToken(token);
      req.user = { ...decoded, userId: decoded.userId };
    } catch {
      /* invalid / expired → treat as guest */
    }
  }
  next();
}
