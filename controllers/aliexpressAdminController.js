// controllers/aliexpressAdminController.js
//
//   GET /admin/aliexpress/status   keys present? live test call result
//   GET /admin/aliexpress/report   ?days=30  clicks (ours) + commission orders (AliExpress)

import AffiliateClick from "../models/affiliateClickModel.js";
import {
  aliexpressConfigured,
  aliexpressEnabled,
  testConnection,
  listCommissionOrders,
} from "../lib/aliexpress.js";

const mask = (v) => (v ? `${String(v).slice(0, 3)}…${String(v).slice(-2)}` : null);

export const aliexpressStatus = async (req, res) => {
  const test = await testConnection();
  res.json({
    configured: aliexpressConfigured(),
    enabled: aliexpressEnabled(),
    killSwitch: process.env.ALIEXPRESS_ENABLED === "false",
    appKey: mask(process.env.ALIEXPRESS_APP_KEY),
    trackingId: mask(process.env.ALIEXPRESS_TRACKING_ID),
    test,
  });
};

export const aliexpressReport = async (req, res) => {
  const days = Math.min(Math.max(Number.parseInt(req.query.days, 10) || 30, 1), 90);
  const since = new Date(Date.now() - days * 86400_000);

  const [clicks, uniqueVisitors, topProducts, byPlatform] = await Promise.all([
    AffiliateClick.countDocuments({ createdAt: { $gte: since } }),
    AffiliateClick.distinct("visitor", { createdAt: { $gte: since } }).then((v) => v.length),
    AffiliateClick.aggregate([
      { $match: { createdAt: { $gte: since } } },
      { $group: { _id: "$productId", clicks: { $sum: 1 }, title: { $last: "$title" } } },
      { $sort: { clicks: -1 } },
      { $limit: 10 },
    ]),
    AffiliateClick.aggregate([
      { $match: { createdAt: { $gte: since } } },
      { $group: { _id: "$platform", clicks: { $sum: 1 } } },
    ]),
  ]).catch(() => [0, 0, [], []]);

  let commission = null;
  let commissionError = null;
  if (aliexpressConfigured()) {
    try {
      commission = await listCommissionOrders({ days });
    } catch (err) {
      commissionError = `${err.message}${err.code ? ` (${err.code})` : ""}`;
    }
  }

  res.json({
    days,
    clicks,
    uniqueVisitors,
    byPlatform: Object.fromEntries(byPlatform.map((p) => [p._id, p.clicks])),
    topProducts: topProducts.map((p) => ({ productId: p._id, title: p.title, clicks: p.clicks })),
    commission,
    commissionError,
  });
};
