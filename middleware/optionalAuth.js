// middleware/optionalAuth.js
// Attaches req.user when a valid token is present; never rejects. A guest
// reporting a scam shouldn't hit a 401. (Used to verify with JWT_SECRET,
// which isn't the secret tokens are signed with, so it never recognised
// anyone.)
import { optionalAuthenticate } from "./authMiddleWare.js";
export default optionalAuthenticate;
