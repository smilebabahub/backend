// middleware/authMiddleWare.js
//
// Verifies the access token (Authorization: Bearer … or accessToken cookie).
//
// Changed in Phase 1:
//   • No more ?token= in the query string — morgan logged every URL, so
//     tokens ended up in Render logs. (SSE routes have their own handlers.)
//   • Checks tokenVersion + logout blacklist via lib/authToken.js, so a
//     password reset or logout actually ends the session.
//   • Rejects marketer tokens (same secret, no userId) on user routes.

import { readAccessToken, verifyAccessToken } from "../lib/authToken.js";

const authMiddleware = async (req, res, next) => {
  const token = readAccessToken(req);
  if (!token) {
    return res.status(401).json({ message: "Not authenticated" });
  }
  try {
    const decoded = await verifyAccessToken(token);
    req.user = { ...decoded, userId: decoded.userId };
    req.token = decoded; // logout uses this to revoke the exact token
    next();
  } catch {
    return res.status(401).json({ message: "Invalid or expired token" });
  }
};

export default authMiddleware;
export { authMiddleware as authenticate };
