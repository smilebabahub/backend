// utils/generateTokens.js — kept for existing imports. Signing lives in
// lib/authToken.js so every token carries tokenVersion + jti.
export {
  signAccessToken as generateAccessToken,
  signRefreshToken as generateRefreshToken,
} from "../lib/authToken.js";
