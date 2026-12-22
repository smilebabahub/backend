// routes/adminRoutes.js
import express from "express";
import { ipDiagnostics } from "../lib/resolveIp.js";
import {
  adminList as globalAdminList,
  adminUpdate as globalAdminUpdate,
  adminGetSettings as globalAdminGetSettings,
  adminSaveSettings as globalAdminSaveSettings,
} from "../controllers/globalOrderController.js";
import { authenticate } from "../middleware/authMiddleWare.js";
import { requireAdmin } from "../middleware/requireAdmin.js";
import {
  getOverview,
  getUsers,
  getUserDetail,
  setUserRole,
  getSubscriptions,
  getMarketers,
  markMarketerPaidOut,
  getAds,
  getStatsTrend,
  getConversionStats,
  sendAdminEmail,
} from "../controllers/adminController.js";
import {
  sendBulkEmail,
  createCampaign,
  previewCampaignAudience,
  listCampaigns,
  pauseCampaign,
  resumeCampaign,
  cancelCampaign,
} from "../controllers/campaignController.js";
import {
  getLiveAnalytics,
  getHourlyViews,
} from "../controllers/analyticsController.js";
import {
  getPeriodAnalytics,
  getMarketerStats,
  getBusinessAnalytics,
  getSystemHealth,
  generateReport,
  grantSubscription,
  getSystemErrors,
  clearSystemErrors,
} from "../controllers/adminController.js";
import {
  createBroadcast,
  previewAudience,
  getBroadcasts,
  resumeBroadcast,
} from "../controllers/broadcastController.js";
import {
  listHosts,
  createHost,
  getHost,
  resendInvite,
  createStayForHost,
  updateStayForHost,
} from "../controllers/adminHostController.js";
import {
  aliexpressStatus,
  aliexpressReport,
} from "../controllers/aliexpressAdminController.js";
import {
  suspendUser,
  unsuspendUser,
  removeUserForFraud,
  getUserAudit,
} from "../controllers/adminModerationController.js";

const router = express.Router();
router.use(authenticate, requireAdmin);

// IP check — confirm rate limits see real visitor IPs (lib/resolveIp.js)
router.get("/ip-check", (req, res) => res.json(ipDiagnostics(req)));

// SmileBaba Global — orders to place on AliExpress, and pricing settings
router.get("/global/orders", globalAdminList);
router.patch("/global/orders/:id", globalAdminUpdate);
router.get("/global/settings", globalAdminGetSettings);
router.patch("/global/settings", globalAdminSaveSettings);

router.get("/overview", getOverview);
router.get("/stats/trend", getStatsTrend);
router.get("/stats/conversion", getConversionStats);
router.get("/users", getUsers);
router.get("/users/:id", getUserDetail);
router.patch("/users/:id/role", setUserRole);
// Fraud / abuse moderation (admin only — router.use above)
router.patch("/users/:id/suspend", suspendUser);
router.patch("/users/:id/unsuspend", unsuspendUser);
router.delete("/users/:id", removeUserForFraud);
router.get("/users/:id/audit", getUserAudit);
router.get("/subscriptions", getSubscriptions);
router.patch("/subscriptions/:userId/grant", grantSubscription);
router.get("/marketers", getMarketers);
router.patch("/marketers/:id/payout", markMarketerPaidOut);
router.get("/ads", getAds);

// Email
router.post("/email/send", sendAdminEmail);
router.post("/email/bulk", sendBulkEmail); // now creates a tracked campaign

// SmileStays hosts onboarded by the team
router.get("/hosts", listHosts);
router.post("/hosts", createHost);
router.get("/hosts/:id", getHost);
router.post("/hosts/:id/invite", resendInvite);
router.post("/hosts/:id/stays", createStayForHost);
router.patch("/hosts/:id/stays/:adId", updateStayForHost);

// AliExpress affiliate shop
router.get("/aliexpress/status", aliexpressStatus);
router.get("/aliexpress/report", aliexpressReport);

// Email campaigns (bulk email that actually finishes, with progress)
router.get("/campaigns", listCampaigns);
router.get("/campaigns/preview", previewCampaignAudience);
router.post("/campaigns", createCampaign);
router.post("/campaigns/:id/pause", pauseCampaign);
router.post("/campaigns/:id/resume", resumeCampaign);
router.post("/campaigns/:id/cancel", cancelCampaign);

// Analytics
router.get("/analytics/live", getLiveAnalytics);
router.get("/analytics/hourly", getHourlyViews);
router.get("/analytics/period", authenticate, requireAdmin, getPeriodAnalytics);
router.get(
  "/analytics/business",
  authenticate,
  requireAdmin,
  getBusinessAnalytics,
);
router.get("/marketers/stats", authenticate, requireAdmin, getMarketerStats);
router.get("/system/health", authenticate, requireAdmin, getSystemHealth);
router.get("/system/report", authenticate, requireAdmin, generateReport);
router.get("/system/errors", authenticate, requireAdmin, getSystemErrors);
router.delete("/system/errors", authenticate, requireAdmin, clearSystemErrors);

router.get("/broadcasts", authenticate, getBroadcasts);
router.get("/broadcasts/preview", authenticate, previewAudience);
router.post("/broadcasts", authenticate, createBroadcast);
router.post("/broadcasts/:id/resume", authenticate, resumeBroadcast);

// (A second /admin/live handler lived here. It could never run — index.js
// answers /smilebaba/admin/live first — so it was removed.)

export default router;
