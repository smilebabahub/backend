// middleware/authMiddleWare.js
//
// Every protected route goes through here. It used to be a plain
// jwt.verify, which meant a signed-out, password-reset or "sign out
// everywhere" token kept working until it expired. Now it uses the same
// check as the socket and refresh: right secret, access type, the account's
// current tokenVersion and the logout blacklist.
//
// Reads the token from (in order):
//   1. Authorization: Bearer <token>   — axios on web and app
//   2. Cookie accessToken              — browser sessions
//   3. ?token=                         — GET only (EventSource can't set headers)
// req.user.userId is always set.

import { verifyAccessToken } from "../lib/authToken.js";

function readToken(req) {
  const h = req.headers.authorization ?? "";
  const header = h.startsWith("Bearer ") ? h.slice(7).trim() : null;
  const usable = (t) => (t && t !== "undefined" && t !== "null" ? t : null);
  return (
    usable(header) ??
    usable(req.cookies?.accessToken) ??
    (req.method === "GET" ? usable(typeof req.query?.token === "string" ? req.query.token : null) : null)
  );
}

const authMiddleware = async (req, res, next) => {
  const token = readToken(req);
  if (!token) return res.status(401).json({ message: "Not authenticated" });
  try {
    const decoded = await verifyAccessToken(token);
    req.user = { ...decoded, userId: decoded.userId };
    next();
  } catch {
    return res.status(401).json({ message: "Invalid or expired token" });
  }
};

/** Same check, but a guest (or a bad token) just carries on without req.user. */
export const optionalAuthenticate = async (req, _res, next) => {
  const token = readToken(req);
  if (token) {
    try {
      const decoded = await verifyAccessToken(token);
      req.user = { ...decoded, userId: decoded.userId };
    } catch {
      /* treat as guest */
    }
  }
  next();
};

export default authMiddleware;
export { authMiddleware as authenticate };
