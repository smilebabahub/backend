// routes/marketerRoutes.js
import express from "express";
import {
  registerMarketer,
  loginMarketer,
  getMarketerDashboard,
  validateReferralCode,
  updatePayoutDetails,
  getMyReferral,
  claimReferral,
  myReferralStatus,
} from "../controllers/marketerController.js";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { authenticate } from "../middleware/authMiddleWare.js";
import { resolveClientIP } from "../lib/resolveIp.js";
import { checkReferralCode } from "../controllers/paymentController.js";
import {
  appUpdatesSSE,
  marketerStatsSSE,
  triggerDeploy,
} from "../controllers/updatesController.js";
import jwt from "jsonwebtoken";

const keyByIp = (req) => {
  const ip = resolveClientIP(req) || req.ip || "127.0.0.1";
  try {
    return ipKeyGenerator(ip);
  } catch {
    return ip;
  }
};
// Login/register used to have no limit at all — open to password guessing
const marketerAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: keyByIp,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many attempts. Please try again in 15 minutes." },
});
const referralLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  keyGenerator: keyByIp,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many requests. Slow down a little." },
});

// ── Marketer auth middleware ───────────────────────────────────────────────
const authenticateMarketer = (req, res, next) => {
  const headerToken = req.headers.authorization?.split(" ")[1];
  const cookieToken = req.cookies?.marketerAccessToken;
  const token = headerToken ?? cookieToken;

  if (!token) return res.status(401).json({ message: "Not authenticated" });

  try {
    const decoded = jwt.verify(token, process.env.JWT_ACCESS_SECRET, { algorithms: ["HS256"] });
    if (decoded.role !== "marketer")
      return res.status(403).json({ message: "Not a marketer account" });
    req.marketer = decoded;
    next();
  } catch {
    res.status(401).json({ message: "Invalid or expired token" });
  }
};

const router = express.Router();

// ── Auth ───────────────────────────────────────────────────────────────────
router.post("/register", marketerAuthLimiter, registerMarketer);
router.post("/login", marketerAuthLimiter, loginMarketer);

// ── Dashboard ──────────────────────────────────────────────────────────────
router.get("/dashboard", authenticateMarketer, getMarketerDashboard);
router.patch("/payout", authenticateMarketer, updatePayoutDetails);
router.get("/me/referral", authenticateMarketer, getMyReferral); // link + QR + share text

// ── Referral links (public validate; signed-in claim/status) ───────────────
router.get("/referral/:code/validate", referralLimiter, validateReferralCode);
router.post("/referral/claim", authenticate, referralLimiter, claimReferral);
router.get("/referral/mine", authenticate, myReferralStatus);

// Name of a marketer by id — the subscription page shows who referred you.
// (Imported "../models/marketer.js", which doesn't exist, so it always 500'd.)
router.get("/referral/by-id/:id", referralLimiter, async (req, res) => {
  try {
    const { id } = req.params;
    if (!/^[0-9a-fA-F]{24}$/.test(id)) return res.status(400).json({ message: "Invalid id" });
    const Marketer = (await import("../models/marketerModel.js")).default;
    const m = await Marketer.findById(id).select("name").lean();
    if (!m) return res.status(404).json({ message: "Marketer not found" });
    res.json({ name: String(m.name).split(/\s+/)[0] });
  } catch {
    res.status(500).json({ message: "Server error" });
  }
});

// ── SSE: live stats for marketer dashboard ─────────────────────────────────
router.get("/stream", authenticateMarketer, marketerStatsSSE);

export default router;

// ── App update routes (separate file but exported here for convenience) ────
export const updatesRouter = express.Router();

// Handle CORS preflight — browsers send OPTIONS before EventSource connects
updatesRouter.options("/app", (req, res) => {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization",
    );
  }
  res.sendStatus(204);
});

// SSE stream — frontend connects once and listens for deploy events.
// IMPORTANT: 426 means Socket.IO's upgrade handler is racing this route.
// Ensure server.js mounts /smilebaba/updates BEFORE socket.io attaches.
updatesRouter.get("/app", appUpdatesSSE);

// Called by CI/CD on deploy
updatesRouter.post("/deploy", triggerDeploy);

// Also expose referral code check on payment routes for frontend
export { checkReferralCode };
