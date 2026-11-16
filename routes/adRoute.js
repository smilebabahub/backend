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
import { requireVendor } from "../middleware/requireVendo.js";
import authMiddleware from "../middleware/authMiddleWare.js";

const router = express.Router();

// ── Public routes ──────────────────────────────────────────────────────────
router.get("/", getAds); // GET /ads
router.get("/suggestions", getSearchSuggestions); // GET /ads/suggestions?q=
router.get("/slug/:slug", getAdBySlug); // GET /ads/slug/:slug
router.post("/:id/callback", requestCallback);

// ── Vendor-only — must come BEFORE /:id or Express reads "my" as the id ───
// Own listings / pause: ownership is checked in the controller. No vendor
// subscription needed — SmileStays hosts manage their places here too.
router.get("/my", authMiddleware, getMyAds); // GET    /ads/my
// Posting a SmileStays listing needs no vendor subscription — any signed-in
// host can list a place (SmileStays earns from the booking commission).
// Everything else still goes through requireVendor.
const STAY_MAINS = new Set(["apartments", "properties", "hotels", "stays"]);
const requireVendorUnlessStay = (req, res, next) =>
  STAY_MAINS.has(String(req.body?.category?.main ?? "").toLowerCase())
    ? next()
    : requireVendor(req, res, next);

router.post("/", authMiddleware, requireVendorUnlessStay, createAd); // POST   /ads
router.get("/callbacks/mine", authMiddleware, getMyCallbacks);
router.patch("/callbacks/:id", authMiddleware, updateCallback);
router.post("/:id/boost", authMiddleware, requireVendor, boostAd); // POST   /ads/:id/boost
router.patch("/:id/sold", authMiddleware, requireVendor, markAsSold); // PATCH  /ads/:id/sold
router.patch("/:id/pause", authMiddleware, togglePause); // PATCH  /ads/:id/pause (owner only)

// ── Dynamic :id routes ─────────────────────────────────────────────────────
router.get("/:id", getAdById); // GET    /ads/:id
router.patch("/:id", authMiddleware, updateAd); // PATCH  /ads/:id
router.delete("/:id", authMiddleware, deleteAd); // DELETE /ads/:id


// ── Authenticated (any logged-in user) ─────────────────────────────────────
router.post("/:id/contact-click", authMiddleware, recordContactClick); // POST /ads/:id/contact-click

// ── Admin only ─────────────────────────────────────────────────────────────
router.patch("/:id/moderate", authMiddleware, moderateAd); // PATCH /ads/:id/moderate

export default router;
