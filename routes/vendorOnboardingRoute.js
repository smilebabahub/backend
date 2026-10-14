// routes/vendorOnboardingRoute.js
import express from "express";
import { authenticate } from "../middleware/authMiddleWare.js";
import {
  getMyOnboarding,
  saveStep,
  completeOnboarding,
  getVendorList,
  suspendVendor,
} from "../controllers/vendorOnboardingController.js";
import { requireAdmin } from "../middleware/requireAdmin.js";

const router = express.Router();

router.get("/me", authenticate, getMyOnboarding);
router.patch("/step/:step", authenticate, saveStep);
router.post("/complete", authenticate, completeOnboarding);

// Admin
router.get("/vendors", authenticate, requireAdmin, getVendorList);
router.patch("/:id/suspend", authenticate, requireAdmin, suspendVendor);

export default router;
