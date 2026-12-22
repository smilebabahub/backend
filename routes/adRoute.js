// routes/adRoutes.js
import express from "express";
import {
  createAd,
  getAds,
  getAdById,
  getAdBySlug,
  updateAd,
  deleteAd,
  boostAd,
  markAsSold,
  togglePause,
  recordContactClick,
  getMyAds,
  moderateAd,
  getSearchSuggestions,
  requestCallback,
  getMyCallbacks,
  updateCallback,
} from "../controllers/adController.js";
import { requirePostingAccess, requireAccessForAd, postingDenial } from "../middleware/requireVendo.js";
import { listingModel, modelSummary } from "../lib/listingRules.js";
import authMiddleware, { optionalAuthenticate } from "../middleware/authMiddleWare.js";

const router = express.Router();

// ── Public routes ──────────────────────────────────────────────────────────
router.get("/", optionalAuthenticate, getAds); // GET /ads (signed-in: hides blocked users)
router.get("/suggestions", getSearchSuggestions); // GET /ads/suggestions?q=
router.get("/slug/:slug", optionalAuthenticate, getAdBySlug); // GET /ads/slug/:slug
router.post("/:id/callback", requestCallback);

// ── Own listings — must come BEFORE /:id or Express reads "my" as the id ──
// Ownership is checked in the controller; no subscription needed to see or
// manage what you've posted.
router.get("/my", authMiddleware, getMyAds); // GET    /ads/my

// Posting rules (lib/listingRules.js): SmileStays — anyone signed in;
// E-Commerce/Food/Pharmacy/Delivery — finished shop setup, 5% commission;
// Marketplace — active subscription.
router.post("/", authMiddleware, requirePostingAccess, createAd); // POST   /ads

// GET /ads/posting-check?category=real-estate — ask BEFORE the form is
// filled: { allowed, model, code?, message?, subscribeUrl?, onboardingUrl? }
router.get("/posting-check", authMiddleware, async (req, res) => {
  try {
    const category = String(req.query.category ?? "").slice(0, 40);
    const model = listingModel(category);
    const denial = await postingDenial(req.user.userId, category);
    res.set("Cache-Control", "no-store");
    if (denial) return res.json({ allowed: false, model, summary: modelSummary(category), ...denial.body });
    res.json({ allowed: true, model, summary: modelSummary(category) });
  } catch (err) {
    console.error("posting-check:", err);
    res.status(500).json({ message: "Couldn't check your account." });
  }
});
router.get("/callbacks/mine", authMiddleware, getMyCallbacks);
router.patch("/callbacks/:id", authMiddleware, updateCallback);
router.post("/:id/boost", authMiddleware, requireAccessForAd, boostAd); // POST   /ads/:id/boost
router.patch("/:id/sold", authMiddleware, markAsSold); // owner only (checked in controller) // PATCH  /ads/:id/sold
router.patch("/:id/pause", authMiddleware, togglePause); // PATCH  /ads/:id/pause (owner only)

// ── Dynamic :id routes ─────────────────────────────────────────────────────
router.get("/:id", optionalAuthenticate, getAdById); // GET    /ads/:id
router.patch("/:id", authMiddleware, updateAd); // PATCH  /ads/:id
router.delete("/:id", authMiddleware, deleteAd); // DELETE /ads/:id


// ── Authenticated (any logged-in user) ─────────────────────────────────────
router.post("/:id/contact-click", authMiddleware, recordContactClick); // POST /ads/:id/contact-click

// ── Admin only ─────────────────────────────────────────────────────────────
router.patch("/:id/moderate", authMiddleware, moderateAd); // PATCH /ads/:id/moderate

export default router;
