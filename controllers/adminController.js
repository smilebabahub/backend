// controllers/adminController.js
import { escapeRegex } from "../lib/sanitize.js";
import User       from "../models/user.js";
import Purchase   from "../models/purchaseModel.js";
import Marketer   from "../models/marketerModel.js";
import Ad         from "../models/adModel.js";
import Stats      from "../models/statsModel.js";
import Analytics  from "../models/analytics.js";
import { logError, getErrors, clearErrors, getErrorSummary } from "../lib/errorLog.js";
import { safeRedis } from "../lib/redis.js";

// ── Helpers ───────────────────────────────────────────────────────────────
const parsePage  = (q) => Math.max(1, parseInt(q ?? "1",  10));
const parseLimit = (q) => Math.min(100, Math.max(1, parseInt(q ?? "20", 10)));

// ── GET /admin/overview ────────────────────────────────────────────────────
// Dashboard headline stats
export const getOverview = async (req, res) => {
  try {
    const country = req.query.country;   // "Ghana" | "Nigeria" | undefined (all)

    // Cache overview for 60s — headline stats don't need per-second accuracy
    const cacheKey = `admin:overview:${country || "all"}`;
    const cached = await safeRedis((c) => c.get(cacheKey));
    if (cached) return res.status(200).json(JSON.parse(cached));

    const [
      totalUsers,
      totalVendors,
      totalAdmins,
      totalAds,
      totalMarketers,
      revenueAgg,
      recentUsers,
      recentPurchases,
    ] = await Promise.all([
      User.countDocuments(),
      User.countDocuments({ role: "vendor" }),
      User.countDocuments({ role: "admin" }),
      Ad.countDocuments({ isActive: true }),
      Marketer.countDocuments({ isActive: true }),

      // Revenue — all successful purchases grouped by currency and type
      Purchase.aggregate([
        { $match: { status: "successful" } },
        {
          $group: {
            _id:   { currency: "$currency", type: { $ifNull: ["$type", "subscription"] } },
            total: { $sum: "$amount" },
          },
        },
      ]),

      // Last 5 signups
      User.find()
        .sort({ createdAt: -1 })
        .limit(5)
        .select("username email role country createdAt")
        .lean(),

      // Last 5 successful payments
      Purchase.find({ status: "successful" })
        .sort({ createdAt: -1 })
        .limit(5)
        .populate("user", "username email")
        .select("title amount currency type createdAt user")
        .lean(),
    ]);

    // Parse aggregation into separate buckets
    let subGHS = 0, subNGN = 0, boostGHS = 0, boostNGN = 0;
    for (const row of revenueAgg) {
      const cur   = row._id.currency;
      const type  = row._id.type;
      if (cur === "GHS" && type === "subscription") subGHS   = row.total;
      if (cur === "NGN" && type === "subscription") subNGN   = row.total;
      if (cur === "GHS" && type === "boost")        boostGHS = row.total;
      if (cur === "NGN" && type === "boost")        boostNGN = row.total;
    }

    const overviewPayload = {
      stats: {
        totalUsers,
        totalVendors,
        totalAdmins,
        totalAds,
        totalMarketers,
        // Total revenue = subscriptions + boosts
        revenueGHS:     subGHS + boostGHS,
        revenueNGN:     subNGN + boostNGN,
        // Breakdown
        subRevenueGHS:  subGHS,
        subRevenueNGN:  subNGN,
        boostRevenueGHS:boostGHS,
        boostRevenueNGN:boostNGN,
      },
      recentUsers,
      recentPurchases,
    };

    // Cache for 60s — avoids hammering DB on dashboard refreshes
    safeRedis((c) => c.setEx(cacheKey, 60, JSON.stringify(overviewPayload))).catch(() => {});
    res.status(200).json(overviewPayload);
  } catch (error) {
    logError("getOverview", error);
    res.status(500).json({ message: "Failed to load overview" });
  }
};

// ── GET /admin/users ───────────────────────────────────────────────────────
// Paginated user list with search + role filter
export const getUsers = async (req, res) => {
  try {
    const page    = parsePage(req.query.page);
    const limit   = parseLimit(req.query.limit);
    const skip    = (page - 1) * limit;
    const search  = req.query.search?.trim();
    const role    = req.query.role;     // "guest" | "vendor" | "admin" | undefined
    const country = req.query.country;  // "Ghana" | "Nigeria" | undefined

    const filter = {};
    if (role)    filter.role    = role;
    if (country) filter.country = country;
    if (search) {
      filter.$or = [
        { username: { $regex: escapeRegex(search), $options: "i" } },
        { email:    { $regex: escapeRegex(search), $options: "i" } },
        { phone:    { $regex: escapeRegex(search), $options: "i" } },
      ];
    }

    const [rawUsers, total, totalVendors, totalGuests] = await Promise.all([
      User.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .select("-password")          // keep loginHistory so we can extract country
        .lean(),
      User.countDocuments(filter),
      User.countDocuments({ ...filter, role: "vendor" }),
      User.countDocuments({ ...filter, role: "guest"  }),
    ]);

    // Enrich country: prefer root field, fall back to last loginHistory entry
    const users = rawUsers.map((u) => {
      const lastLogin   = u.loginHistory?.[u.loginHistory.length - 1];
      const rawCountry  = u.country || lastLogin?.country || "";
      const enriched    = rawCountry.toLowerCase().includes("nigeria") ? "Nigeria"
                        : rawCountry.toLowerCase().includes("ghana")   ? "Ghana"
                        : rawCountry || null;
      // Strip loginHistory from response — not needed by frontend
      const { loginHistory: _, ...rest } = u;
      return { ...rest, country: enriched };
    });

    res.status(200).json({
      users,
      meta: {
        page, limit, total, pages: Math.ceil(total / limit),
        totalVendors, totalGuests,
      },
    });
  } catch (error) {
    console.error("getUsers error:", error);
    res.status(500).json({ message: "Failed to fetch users" });
  }
};

// ── GET /admin/users/:id ──────────────────────────────────────────────────
export const getUserDetail = async (req, res) => {
  try {
    const user = await User.findById(req.params.id)
      .select("-password")
      .lean();
    if (!user) return res.status(404).json({ message: "User not found" });

    // Their purchase history
    const purchases = await Purchase.find({ user: req.params.id, status: "successful" })
      .sort({ createdAt: -1 })
      .select("title amount currency createdAt txRef")
      .lean();

    // Their active ads
    const ads = await Ad.find({ postedBy: req.params.id, isActive: true })
      .sort({ createdAt: -1 })
      .select("title price category boost createdAt")
      .lean();

    res.status(200).json({ user, purchases, ads });
  } catch (error) {
    console.error("getUserDetail error:", error);
    res.status(500).json({ message: "Failed to fetch user" });
  }
};

// ── PATCH /admin/users/:id/role ───────────────────────────────────────────
// Manually set a user's role (e.g. suspend → guest, grant vendor)
export const setUserRole = async (req, res) => {
  try {
    const { role } = req.body;
    if (!["guest", "vendor", "admin"].includes(role)) {
      return res.status(400).json({ message: "Invalid role" });
    }
    const user = await User.findByIdAndUpdate(
      req.params.id, { role }, { new: true }
    ).select("-password");
    if (!user) return res.status(404).json({ message: "User not found" });
    res.status(200).json({ message: "Role updated", user });
  } catch (error) {
    res.status(500).json({ message: "Failed to update role" });
  }
};

// ── GET /admin/subscriptions ──────────────────────────────────────────────
// All successful purchases/subscriptions
export const getSubscriptions = async (req, res) => {
  try {
    const page     = parsePage(req.query.page);
    const limit    = parseLimit(req.query.limit);
    const skip     = (page - 1) * limit;
    const search   = req.query.search?.trim();
    const currency = req.query.currency;   // "GHS" | "NGN"
    const planId   = req.query.planId;

    const type   = req.query.type;     // "subscription" | "boost" | undefined
    const status = req.query.status ?? "successful";  // allow filtering by any status

    const filter = {};
    if (status)   filter.status   = status;
    if (currency) filter.currency = currency;
    if (planId)   filter.planId   = planId;
    if (type)     filter.type     = type;

    // If searching, match user first
    if (search) {
      const matchedUsers = await User.find({
        $or: [
          { username: { $regex: escapeRegex(search), $options: "i" } },
          { email:    { $regex: escapeRegex(search), $options: "i" } },
        ],
      }).select("_id").lean();
      filter.user = { $in: matchedUsers.map((u) => u._id) };
    }

    const [purchases, total] = await Promise.all([
      Purchase.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate("user", "username email phone")
        .lean(),
      Purchase.countDocuments(filter),
    ]);

    // Revenue summary for the filtered set
    const revenuePipeline = [
      { $match: filter },
      { $group: {
        _id:       "$currency",
        total:     { $sum: "$amount" },
        count:     { $sum: 1 },
      }},
    ];
    const revenueByCurrency = await Purchase.aggregate(revenuePipeline);

    res.status(200).json({
      purchases,
      meta:     { page, limit, total, pages: Math.ceil(total / limit) },
      revenue:  revenueByCurrency,
    });
  } catch (error) {
    console.error("getSubscriptions error:", error);
    res.status(500).json({ message: "Failed to fetch subscriptions" });
  }
};

// ── GET /admin/marketers ──────────────────────────────────────────────────
export const getMarketers = async (req, res) => {
  try {
    const page   = parsePage(req.query.page);
    const limit  = parseLimit(req.query.limit);
    const skip   = (page - 1) * limit;
    const search = req.query.search?.trim();

    const filter = {};
    if (search) {
      filter.$or = [
        { name:         { $regex: escapeRegex(search), $options: "i" } },
        { email:        { $regex: escapeRegex(search), $options: "i" } },
        { referralCode: { $regex: escapeRegex(search), $options: "i" } },
      ];
    }

    const [marketers, total] = await Promise.all([
      Marketer.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .select("-password")
        .lean(),
      Marketer.countDocuments(filter),
    ]);

    // Total earnings across all marketers
    const totals = await Marketer.aggregate([
      { $group: {
        _id:              null,
        totalEarningsGHS: { $sum: "$totalEarningsGHS" },
        totalEarningsNGN: { $sum: "$totalEarningsNGN" },
        pendingGHS:       { $sum: "$pendingPayoutGHS" },
        pendingNGN:       { $sum: "$pendingPayoutNGN" },
        totalReferrals:   { $sum: "$totalReferrals"   },
      }},
    ]);

    res.status(200).json({
      marketers,
      meta:   { page, limit, total, pages: Math.ceil(total / limit) },
      totals: totals[0] ?? {},
    });
  } catch (error) {
    console.error("getMarketers error:", error);
    res.status(500).json({ message: "Failed to fetch marketers" });
  }
};

// ── PATCH /admin/marketers/:id/payout ────────────────────────────────────
// Mark all pending commissions as paid out
export const markMarketerPaidOut = async (req, res) => {
  try {
    const { currency } = req.body;   // "GHS" | "NGN"
    if (!["GHS", "NGN"].includes(currency)) {
      return res.status(400).json({ message: "currency must be GHS or NGN" });
    }
    const pendingField = currency === "NGN" ? "pendingPayoutNGN" : "pendingPayoutGHS";

    await Marketer.findByIdAndUpdate(req.params.id, {
      [pendingField]:  0,
      "commissions.$[elem].paidOut": true,
    }, {
      arrayFilters: [{ "elem.paidOut": false, "elem.currency": currency }],
    });

    res.status(200).json({ message: "Marked as paid out" });
  } catch (error) {
    res.status(500).json({ message: "Failed to update payout" });
  }
};

// ── GET /admin/ads ────────────────────────────────────────────────────────
export const getAds = async (req, res) => {
  try {
    const page     = parsePage(req.query.page);
    const limit    = parseLimit(req.query.limit);
    const skip     = (page - 1) * limit;
    const search   = req.query.search?.trim();
    const category = req.query.category;
    const boosted  = req.query.boosted;

    const filter = {};
    if (category)           filter["category.main"] = category;
    if (boosted === "true") filter["boost.isBoosted"] = true;
    if (search) {
      filter.$or = [
        { title:       { $regex: escapeRegex(search), $options: "i" } },
        { description: { $regex: escapeRegex(search), $options: "i" } },
      ];
    }

    const [ads, total] = await Promise.all([
      Ad.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate("postedBy", "username email")
        .select("title category price boost isActive isSold createdAt postedBy")
        .lean(),
      Ad.countDocuments(filter),
    ]);

    res.status(200).json({
      ads,
      meta: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  } catch (error) {
    res.status(500).json({ message: "Failed to fetch ads" });
  }
};

// ── GET /admin/stats/trend ────────────────────────────────────────────────
// Returns last N days of daily snapshots for trend charts.
// Used by admin dashboard to show revenue / users / ads over time.
export const getStatsTrend = async (req, res) => {
  try {
    const country = req.query.country ?? "Ghana";
    const days    = Math.min(90, Math.max(7, parseInt(req.query.days ?? "30", 10)));

    // Build date range
    const dates = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      dates.push(d.toISOString().split("T")[0]);
    }

    const snapshots = await Stats.find({
      country,
      date: { $in: dates },
    }).sort({ date: 1 }).lean();

    // Fill gaps with zeros so charts don't skip days
    const map = Object.fromEntries(snapshots.map((s) => [s.date, s]));
    const trend = dates.map((date) => map[date] ?? {
      date,
      country,
      newUsers:       0,
      totalVendors:   0,
      newAds:         0,
      revenueGHS:     0,
      revenueNGN:     0,
      totalViews:     0,
      totalContacts:  0,
    });

    res.status(200).json({ trend, days, country });
  } catch (error) {
    console.error("getStatsTrend error:", error);
    res.status(500).json({ message: "Failed to fetch stats" });
  }
};

// ── GET /admin/analytics/period ───────────────────────────────────────────
// Returns aggregated stats for daily / weekly / monthly views.
// period=daily  → last 30 days, grouped by day
// period=weekly → last 12 weeks, grouped by week
// period=monthly → last 12 months, grouped by month
export const getPeriodAnalytics = async (req, res) => {
  try {
    const period  = req.query.period ?? "daily";   // daily | weekly | monthly
    const country = req.query.country;             // optional country filter

    const now = new Date();
    let startDate, groupFormat, labelFormat;

    if (period === "monthly") {
      startDate   = new Date(now);
      startDate.setMonth(startDate.getMonth() - 11);
      startDate.setDate(1);
      groupFormat = "%Y-%m";
      labelFormat = "%b %Y";
    } else if (period === "weekly") {
      startDate = new Date(now);
      startDate.setDate(startDate.getDate() - 83); // 12 weeks
      groupFormat = null; // use $week
      labelFormat = null;
    } else {
      startDate = new Date(now);
      startDate.setDate(startDate.getDate() - 29); // 30 days
      groupFormat = "%Y-%m-%d";
      labelFormat = "%d %b";
    }

    // Page views:
    //   daily   → Analytics collection (last 24h TTL, so only today's data available)
    //             For days beyond 24h we fall back to Stats daily snapshots.
    //   weekly  → Stats collection (daily snapshots aggregated to weeks)
    //   monthly → Stats collection (daily snapshots aggregated to months)
    //
    // Analytics TTL is 24h — never query it for ranges > 1 day.

    let viewsAgg = [];
    if (period === "daily") {
      // Last 30 days from Stats snapshots (totalViews field)
      const statsMatch = { date: { $gte: startDate.toISOString().split("T")[0] } };
      if (country) statsMatch.country = country;
      const snapshots = await Stats.find(statsMatch)
        .sort({ date: 1 })
        .select("date totalViews")
        .lean();
      viewsAgg = snapshots.map((s) => ({ _id: s.date, count: s.totalViews ?? 0 }));

    } else if (period === "weekly") {
      // Aggregate Stats daily snapshots into ISO weeks
      const statsMatch = { createdAt: { $gte: startDate } };
      if (country) statsMatch.country = country;
      viewsAgg = await Stats.aggregate([
        { $match: country ? { country, date: { $gte: startDate.toISOString().split("T")[0] } }
                          : { date: { $gte: startDate.toISOString().split("T")[0] } } },
        { $addFields: { dateObj: { $dateFromString: { dateString: "$date" } } } },
        { $group: {
          _id:   { year: { $isoWeekYear: "$dateObj" }, week: { $isoWeek: "$dateObj" } },
          count: { $sum: "$totalViews" },
        }},
        { $sort: { "_id.year": 1, "_id.week": 1 } },
        { $limit: 12 },
      ]);

    } else {
      // Monthly — aggregate Stats into months
      viewsAgg = await Stats.aggregate([
        { $match: country ? { country, date: { $gte: startDate.toISOString().split("T")[0] } }
                          : { date: { $gte: startDate.toISOString().split("T")[0] } } },
        { $addFields: { month: { $substr: ["$date", 0, 7] } } },
        { $group: { _id: "$month", count: { $sum: "$totalViews" } } },
        { $sort: { "_id": 1 } },
      ]);
    }

    // New user registrations
    const userMatch = { createdAt: { $gte: startDate } };
    if (country) userMatch.country = country;

    const usersAgg = period === "weekly"
      ? await User.aggregate([
          { $match: userMatch },
          { $group: {
            _id:   { year: { $isoWeekYear: "$createdAt" }, week: { $isoWeek: "$createdAt" } },
            count: { $sum: 1 },
          }},
          { $sort: { "_id.year": 1, "_id.week": 1 } },
          { $limit: 12 },
        ])
      : await User.aggregate([
          { $match: userMatch },
          { $group: {
            _id:   { $dateToString: { format: groupFormat, date: "$createdAt" } },
            count: { $sum: 1 },
          }},
          { $sort: { "_id": 1 } },
        ]);

    // Revenue per period
    const revAgg = period === "weekly"
      ? await Purchase.aggregate([
          { $match: { status: "successful", createdAt: { $gte: startDate } } },
          { $group: {
            _id:      { year: { $isoWeekYear: "$createdAt" }, week: { $isoWeek: "$createdAt" }, currency: "$currency" },
            total:    { $sum: "$amount" },
          }},
          { $sort: { "_id.year": 1, "_id.week": 1 } },
        ])
      : await Purchase.aggregate([
          { $match: { status: "successful", createdAt: { $gte: startDate } } },
          { $group: {
            _id:   { period: { $dateToString: { format: groupFormat, date: "$createdAt" } }, currency: "$currency" },
            total: { $sum: "$amount" },
          }},
          { $sort: { "_id.period": 1 } },
        ]);

    // Marketer registrations
    const marketerAgg = period === "weekly"
      ? await Marketer.aggregate([
          { $match: { createdAt: { $gte: startDate } } },
          { $group: {
            _id:   { year: { $isoWeekYear: "$createdAt" }, week: { $isoWeek: "$createdAt" } },
            count: { $sum: 1 },
          }},
          { $sort: { "_id.year": 1, "_id.week": 1 } },
          { $limit: 12 },
        ])
      : await Marketer.aggregate([
          { $match: { createdAt: { $gte: startDate } } },
          { $group: {
            _id:   { $dateToString: { format: groupFormat, date: "$createdAt" } },
            count: { $sum: 1 },
          }},
          { $sort: { "_id": 1 } },
        ]);

    const keyOf = (item) => period === "weekly"
      ? `${item._id.year}-W${String(item._id.week).padStart(2,"0")}`
      : item._id;

    const labelOf = (item) => {
      if (period === "weekly") return `W${item._id.week}`;
      if (period === "monthly") {
        const d = new Date(item._id + "-01");
        return d.toLocaleDateString("en-GH", { month: "short", year: "2-digit" });
      }
      const d = new Date(item._id);
      return d.toLocaleDateString("en-GH", { month: "short", day: "numeric" });
    };

    // Build unified keys list from views (most complete)
    const keys   = viewsAgg.map(keyOf);
    const labels = viewsAgg.map(labelOf);

    const viewMap     = Object.fromEntries(viewsAgg.map((r) => [keyOf(r), r.count]));
    const userMap     = Object.fromEntries(usersAgg.map((r) => [keyOf(r), r.count]));
    const marketerMap = Object.fromEntries(marketerAgg.map((r) => [keyOf(r), r.count]));

    // Revenue maps by currency
    const revGHSMap = {}, revNGNMap = {};
    for (const r of revAgg) {
      const k = period === "weekly"
        ? `${r._id.year}-W${String(r._id.week).padStart(2,"0")}`
        : r._id.period;
      if (r._id.currency === "GHS") revGHSMap[k] = (revGHSMap[k] ?? 0) + r.total;
      if (r._id.currency === "NGN") revNGNMap[k] = (revNGNMap[k] ?? 0) + r.total;
    }

    // Ensure all keys present in every series
    const allKeys = [...new Set([
      ...keys,
      ...usersAgg.map(keyOf),
      ...marketerAgg.map(keyOf),
    ])].sort();

    const result = allKeys.map((k, i) => ({
      key:       k,
      label:     labels[keys.indexOf(k)] ?? k,
      views:     viewMap[k]     ?? 0,
      newUsers:  userMap[k]     ?? 0,
      marketers: marketerMap[k] ?? 0,
      revenueGHS:revGHSMap[k]  ?? 0,
      revenueNGN:revNGNMap[k]  ?? 0,
    }));

    res.status(200).json({ period, country: country ?? "all", data: result });
  } catch (err) {
    console.error("getPeriodAnalytics error:", err);
    res.status(500).json({ message: "Failed to fetch period analytics" });
  }
};

// ── GET /admin/marketers/stats ─────────────────────────────────────────────
// Country breakdown + registration timeline for marketers.
export const getMarketerStats = async (req, res) => {
  try {
    const now = new Date();

    const [
      totalGH, totalNG, totalAll,
      activeGH, activeNG,
      newToday, newWeek, newMonth,
      topByReferrals,
      registrationsByDay,
    ] = await Promise.all([
      Marketer.countDocuments({ country: "Ghana"   }),
      Marketer.countDocuments({ country: "Nigeria" }),
      Marketer.countDocuments(),
      Marketer.countDocuments({ country: "Ghana",   isActive: true }),
      Marketer.countDocuments({ country: "Nigeria", isActive: true }),
      Marketer.countDocuments({ createdAt: { $gte: new Date(now - 86400000) } }),
      Marketer.countDocuments({ createdAt: { $gte: new Date(now - 7 * 86400000) } }),
      Marketer.countDocuments({ createdAt: { $gte: new Date(now - 30 * 86400000) } }),

      // Top 5 marketers by referrals
      Marketer.find({ isActive: true })
        .sort({ totalReferrals: -1 })
        .limit(5)
        .select("name email country referralCode totalReferrals totalEarningsGHS totalEarningsNGN")
        .lean(),

      // Daily registrations last 30 days
      Marketer.aggregate([
        { $match: { createdAt: { $gte: new Date(now - 30 * 86400000) } } },
        { $group: {
          _id:   { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
          count: { $sum: 1 },
        }},
        { $sort: { "_id": 1 } },
      ]),
    ]);

    // Fill last 30 days
    const days = [];
    for (let i = 29; i >= 0; i--) {
      const d = new Date(now);
      d.setDate(d.getDate() - i);
      const key   = d.toISOString().split("T")[0];
      const found = registrationsByDay.find((r) => r._id === key);
      days.push({
        date:  key,
        label: d.toLocaleDateString("en-GH", { month: "short", day: "numeric" }),
        count: found?.count ?? 0,
      });
    }

    res.status(200).json({
      counts: {
        total: totalAll, gh: totalGH, ng: totalNG,
        activeGH, activeNG,
        newToday, newWeek, newMonth,
      },
      topByReferrals,
      registrations: days,
    });
  } catch (err) {
    console.error("getMarketerStats error:", err);
    res.status(500).json({ message: "Failed to fetch marketer stats" });
  }
};

// ── GET /admin/system/health ───────────────────────────────────────────────
// System health check — DB, Redis, email, storage, payment gateway.
export const getSystemHealth = async (req, res) => {
  const checks = [];
  const t = (label, fn) => ({ label, fn });

  const start = Date.now();

  // MongoDB
  try {
    await User.findOne().select("_id").lean().maxTimeMS(2000);
    checks.push({ service: "MongoDB", status: "ok", ms: Date.now() - start });
  } catch (e) {
    checks.push({ service: "MongoDB", status: "error", error: e.message });
  }

  // Redis
  const redisStart = Date.now();
  try {
    const { safeRedis } = await import("../lib/redis.js");
    await safeRedis((c) => c.ping());
    checks.push({ service: "Redis", status: "ok", ms: Date.now() - redisStart });
  } catch (e) {
    checks.push({ service: "Redis", status: "error", error: e.message });
  }

  // Cloudinary env vars present
  checks.push({
    service:  "Cloudinary",
    status:   process.env.CLOUDINARY_API_KEY ? "ok" : "warning",
    note:     process.env.CLOUDINARY_API_KEY ? "Credentials present" : "CLOUDINARY_API_KEY not set",
  });

  // Flutterwave
  checks.push({
    service:  "Flutterwave (GH)",
    status:   process.env.FLW_SECRET_KEY_GH ? "ok" : "warning",
    note:     process.env.FLW_SECRET_KEY_GH ? "Key present" : "FLW_SECRET_KEY_GH not set",
  });
  checks.push({
    service:  "Flutterwave (NG)",
    status:   process.env.FLW_SECRET_KEY_NG ? "ok" : "warning",
    note:     process.env.FLW_SECRET_KEY_NG ? "Key present" : "FLW_SECRET_KEY_NG not set",
  });

  // Gmail SMTP
  checks.push({
    service: "Gmail SMTP",
    status:  process.env.EMAIL_USER && process.env.EMAIL_PASS ? "ok" : "warning",
    note:    process.env.EMAIL_USER ? `Configured as ${process.env.EMAIL_USER}` : "EMAIL_USER not set",
  });

  // Pending purchases older than 24h (indicates payment flow issues)
  const stalePending = await Purchase.countDocuments({
    status: "pending",
    createdAt: { $lt: new Date(Date.now() - 24 * 3600000) },
  });
  checks.push({
    service: "Payment flow",
    status:  stalePending > 10 ? "warning" : "ok",
    note:    `${stalePending} stale pending purchase${stalePending !== 1 ? "s" : ""}`,
    value:   stalePending,
  });

  // Ads with no expiresAt (data quality)
  const adsNoExpiry = await Ad.countDocuments({ isActive: true, expiresAt: null });
  checks.push({
    service: "Ad data quality",
    status:  adsNoExpiry > 0 ? "warning" : "ok",
    note:    `${adsNoExpiry} active ad${adsNoExpiry !== 1 ? "s" : ""} without expiry date`,
    value:   adsNoExpiry,
  });

  // Failed emails in last 24h (approximate from log — we track none currently,
  // so check if EMAIL env is set as a proxy)
  const overall = checks.every((c) => c.status !== "error") ? "healthy"
                : checks.some((c) => c.status === "error")  ? "degraded"
                : "warning";

  res.status(200).json({
    overall,
    uptime:   Math.floor(process.uptime()),
    checks,
    ts:       new Date().toISOString(),
    errorSummary: getErrorSummary(60),
  });
};

// ── GET /admin/system/report ───────────────────────────────────────────────
// Generate a summary report for a given period (week | month).
// Returns JSON — the frontend can render or trigger a download.
export const generateReport = async (req, res) => {
  try {
    const period = req.query.period ?? "week"; // week | month
    const now    = new Date();
    const since  = period === "month"
      ? new Date(now.getFullYear(), now.getMonth() - 1, now.getDate())
      : new Date(now - 7 * 86400000);

    const [
      newUsers, newVendors, newMarketers, newAds,
      revenueAgg,
      topAds, topPages,
      failedPayments, successPayments,
    ] = await Promise.all([
      User.countDocuments({ createdAt: { $gte: since } }),
      User.countDocuments({ role: "vendor", createdAt: { $gte: since } }),
      Marketer.countDocuments({ createdAt: { $gte: since } }),
      Ad.countDocuments({ createdAt: { $gte: since } }),

      Purchase.aggregate([
        { $match: { status: "successful", createdAt: { $gte: since } } },
        { $group: { _id: "$currency", total: { $sum: "$amount" }, count: { $sum: 1 } } },
      ]),

      Ad.find({ isActive: true }).sort({ views: -1 }).limit(10)
        .select("title views contactClicks location.country category.main postedBy")
        .populate("postedBy", "username")
        .lean(),

      Analytics.aggregate([
        { $match: { createdAt: { $gte: since } } },
        { $group: { _id: "$path", views: { $sum: 1 } } },
        { $sort: { views: -1 } }, { $limit: 10 },
      ]),

      Purchase.countDocuments({ status: "failed",  createdAt: { $gte: since } }),
      Purchase.countDocuments({ status: "successful", createdAt: { $gte: since } }),
    ]);

    const revenue = {};
    for (const r of revenueAgg) revenue[r._id] = { total: r.total, count: r.count };

    res.status(200).json({
      period,
      generatedAt: now.toISOString(),
      since:       since.toISOString(),
      summary: {
        newUsers, newVendors, newMarketers, newAds,
        revenue,
        successPayments, failedPayments,
        paymentSuccessRate: successPayments + failedPayments > 0
          ? Math.round((successPayments / (successPayments + failedPayments)) * 100)
          : 100,
      },
      topAds: topAds.map((a) => ({
        title:        a.title,
        views:        a.views,
        contactClicks:a.contactClicks,
        conversion:   a.views > 0 ? ((a.contactClicks / a.views) * 100).toFixed(1) : "0",
        country:      a.location?.country,
        category:     a.category?.main,
        vendor:       a.postedBy?.username,
      })),
      topPages: topPages.map((p) => ({ path: p._id, views: p.views })),
    });
  } catch (err) {
    logError("generateReport", err, { period: req.query.period });
    res.status(500).json({ message: "Failed to generate report" });
  }
};

// ── PATCH /admin/subscriptions/:userId/grant ──────────────────────────────
// Admin manually grants or corrects a vendor subscription.
// Used when a payment succeeded on Flutterwave but didn't reflect in the DB.
export const grantSubscription = async (req, res) => {
  try {
    const { userId }      = req.params;
    const { planId, billingCycle, notes } = req.body;

    if (!planId || !billingCycle) {
      return res.status(400).json({ message: "planId and billingCycle are required" });
    }

    const { PRICING, PLAN_NAMES } = await import("../config/pricing.js");

    if (!PRICING[planId]) {
      return res.status(400).json({ message: `Unknown planId: ${planId}` });
    }

    const user = await User.findById(userId).select("username email role subscription").lean();
    if (!user) return res.status(404).json({ message: "User not found" });

    const now       = new Date();
    const expiresAt = billingCycle === "monthly"
      ? new Date(new Date(now).setMonth(now.getMonth() + 1))
      : new Date(new Date(now).setFullYear(now.getFullYear() + 1));

    const title = `${PLAN_NAMES[planId] ?? planId} ${
      billingCycle === "monthly" ? "Monthly" : "Yearly"
    } Plan`;

    // Update user role + subscription
    const currentRole = user.role === "admin" ? "admin" : "vendor";
    await User.findByIdAndUpdate(userId, {
      $set: {
        role:         currentRole,
        isSubscribed: true,
        subscription: {
          plan:        planId,
          billingCycle,
          price:       0,             // admin grant — no payment
          currency:    "GHS",
          startedAt:   now,
          expiresAt,
          status:      "active",
          grantedBy:   req.user?.userId ?? "admin",
          grantNotes:  notes ?? "Admin grant",
        },
      },
    });

    // Create an audit Purchase record so history shows the grant
    const txRef = `admin-grant-${userId}-${Date.now()}`;
    await Purchase.findOneAndUpdate(
      { txRef },
      {
        $setOnInsert: { createdAt: now },
        $set: {
          user:          userId,
          txRef,
          type:          "subscription",
          transactionId: "admin-grant",
          title:         `[Admin Grant] ${title}`,
          planId,
          billingCycle,
          amount:        0,
          currency:      "GHS",
          status:        "successful",
          periodStart:   now,
          periodEnd:     expiresAt,
        },
      },
      { upsert: true, new: true }
    );

    // Bust cache
    safeRedis((c) => Promise.all([
      c.del("admin:overview:all"),
      c.del("admin:overview:Ghana"),
      c.del("admin:overview:Nigeria"),
    ])).catch(() => {});

    // Notify the user
    await Notification.findOneAndUpdate(
      { dedupeKey: `grant-${txRef}` },
      {
        user:        userId,
        type:        "subscription_activated",
        title:       "Subscription activated by admin",
        message:     `Your ${title} has been activated by the SmileBaba team.`,
        actionUrl:   "/vendor/dashboard",
        actionLabel: "Go to dashboard",
        dedupeKey:   `grant-${txRef}`,
      },
      { upsert: true }
    );

    // Log admin action
    logError("adminGrant", null, {
      grantedTo:    userId,
      grantedBy:    req.user?.userId,
      planId,
      billingCycle,
      notes,
    });

    res.status(200).json({
      message:   `${title} granted to ${user.username ?? user.email}`,
      expiresAt,
      txRef,
    });
  } catch (error) {
    logError("grantSubscription", error);
    res.status(500).json({ message: "Failed to grant subscription" });
  }
};

// ── GET /admin/system/errors ───────────────────────────────────────────────
// Returns recent in-process errors for the admin system page.
export const getSystemErrors = async (req, res) => {
  const limit  = Math.min(200, parseInt(req.query.limit ?? "100", 10));
  const source = req.query.source ?? null;
  res.status(200).json({
    errors:  getErrors(limit, source),
    summary: getErrorSummary(60),
  });
};

// ── DELETE /admin/system/errors ────────────────────────────────────────────
export const clearSystemErrors = async (req, res) => {
  clearErrors();
  res.status(200).json({ message: "Error log cleared" });
};

// ── GET /admin/stats/conversion ───────────────────────────────────────────
// Top ads by conversion rate (contactClicks / views).
// Helps admins identify high-performing listings and advise vendors.
export const getConversionStats = async (req, res) => {
  try {
    const country = req.query.country;
    const limit   = parseLimit(req.query.limit ?? "20");

    const filter = { isActive: true, views: { $gt: 0 } };
    if (country) filter["location.country"] = country;

    const ads = await Ad.find(filter)
      .select("title category price views contactClicks postedBy boost location")
      .populate("postedBy", "username")
      .sort({ views: -1 })
      .limit(limit * 5)    // fetch more then sort in-memory for accuracy
      .lean();

    // Compute conversion rate and sort
    const withRate = ads
      .map((ad) => ({
        _id:            ad._id,
        title:          ad.title,
        category:       ad.category?.main,
        country:        ad.location?.country,
        vendor:         ad.postedBy?.username ?? "—",
        views:          ad.views ?? 0,
        contacts:       ad.contactClicks ?? 0,
        conversionRate: ad.views > 0
          ? +((ad.contactClicks / ad.views) * 100).toFixed(1)
          : 0,
        isBoosted:      ad.boost?.isBoosted ?? false,
      }))
      .sort((a, b) => b.conversionRate - a.conversionRate)
      .slice(0, limit);

    res.status(200).json({ ads: withRate });
  } catch (error) {
    console.error("getConversionStats error:", error);
    res.status(500).json({ message: "Failed to fetch conversion stats" });
  }
};

// ── POST /admin/email/send — send email to individual user or marketer ─────
export const sendAdminEmail = async (req, res) => {
  try {
    const { recipientType, recipientId, subject, message } = req.body;
    if (!recipientId || !subject || !message) {
      return res.status(400).json({ message: "recipientId, subject and message are required" });
    }

    let to, name;

    if (recipientType === "marketer") {
      const m = await Marketer.findById(recipientId).select("email name").lean();
      if (!m) return res.status(404).json({ message: "Marketer not found" });
      to   = m.email;
      name = m.name;
    } else {
      const u = await User.findById(recipientId).select("email username").lean();
      if (!u) return res.status(404).json({ message: "User not found" });
      to   = u.email;
      name = u.username;
    }

    const { sendAdminDirectEmail } = await import("../lib/emailService.js");
    await sendAdminDirectEmail({ to, name, subject, message });

    res.status(200).json({ message: `Email sent to ${to}` });
  } catch (error) {
    console.error("sendAdminEmail error:", error);
    res.status(500).json({ message: "Failed to send email" });
  }
};

// ── POST /admin/email/bulk — bulk email to vendors, guests, or marketers ──
//
// Gmail SMTP limits:
//   Free accounts:    500 emails / day, ~20/min before throttling
//   Workspace:       2000 emails / day, ~100/min
//
// Strategy: send ONE email every 3 s (20/min) so we never trigger the 421
// temporary block. For 312 recipients that's ~16 minutes — perfectly fine
// since this runs async after the 202 response.
export const sendBulkEmail = async (req, res) => {
  // Respond immediately — bulk send runs fully async
  res.status(202).json({ message: "Bulk email job started" });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // One email every 3 000 ms = 20 / min — safely under Gmail's threshold
  const DELAY_MS = 3_000;

  try {
    const { audience, country, subject, message } = req.body;
    const { sendAdminDirectEmail } = await import("../lib/emailService.js");

    let recipients = [];

    if (audience === "marketers") {
      recipients = await Marketer.find({ isActive: true })
        .select("email name").lean();
    } else {
      const filter = {};
      if (audience === "vendors")      filter.role = "vendor";
      else if (audience === "users")   filter.role = { $in: ["guest", "vendor"] };
      // "all" — no role filter
      if (country) filter.country = country;
      recipients = await User.find(filter).select("email username").lean();
    }

    console.log(
      `[bulk email] Starting job: ${recipients.length} recipients, ` +
      `subject: "${subject}", delay: ${DELAY_MS}ms`
    );

    let sent = 0, failed = 0, skipped = 0;

    // Import MX validator to skip addresses that will definitely bounce
    const { validateEmail } = await import("../lib/validateEmail.js");

    for (const r of recipients) {
      const name  = r.name ?? r.username ?? "there";
      const email = r.email?.trim().toLowerCase();

      if (!email) { skipped++; continue; }

      // Quick format check — skip obviously invalid addresses without DNS call
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        console.warn(`[bulk email] Skipping invalid address: ${email}`);
        skipped++;
        continue;
      }

      // DNS MX check — skip addresses whose domain has no mail servers
      // (catches @gmail.com addresses that don't exist at the domain level
      //  and any typo domains like @gmial.com)
      try {
        const check = await validateEmail(email);
        if (!check.valid) {
          console.warn(`[bulk email] Skipping ${email}: ${check.reason}`);
          skipped++;
          await sleep(DELAY_MS);
          continue;
        }
      } catch {
        // validateEmail never throws but guard anyway
      }

      try {
        await sendAdminDirectEmail({ to: email, name, subject, message });
        sent++;
      } catch (err) {
        failed++;
        console.error(`[bulk email] Failed for ${email}:`, err.message);
      }

      // Throttle — one email per DELAY_MS
      await sleep(DELAY_MS);
    }

    console.log(
      `[bulk email] Done — sent: ${sent}, failed: ${failed}, ` +
      `skipped (invalid): ${skipped} / ${recipients.length} total`
    );
  } catch (err) {
    console.error("[bulk email] Job error:", err);
  }
};

// ══════════════════════════════════════════════════════════════════════════
// BUSINESS ANALYTICS — DETAILED REPORTING FOR DECISION MAKING
// ══════════════════════════════════════════════════════════════════════════

// ── GET /admin/analytics/business ─────────────────────────────────────────
// Comprehensive business analytics combining revenue, growth, retention,
// product performance and geographic insights.
// Query params: country (Ghana|Nigeria|all), days (7|14|30|90)
export const getBusinessAnalytics = async (req, res) => {
  try {
    const country = req.query.country ?? "all";
    const days    = Math.min(90, Math.max(7, parseInt(req.query.days ?? "30", 10)));
    const since   = new Date(Date.now() - days * 86400000);
    const prev    = new Date(Date.now() - days * 2 * 86400000);

    const countryFilter  = (field = "country") =>
      country !== "all" ? { [field]: country } : {};

    const purchaseMatch  = { status: "successful", createdAt: { $gte: since } };
    const prevPurchMatch = { status: "successful", createdAt: { $gte: prev, $lt: since } };
    if (country !== "all") { purchaseMatch.currency  = country === "Ghana" ? "GHS" : "NGN"; prevPurchMatch.currency = purchaseMatch.currency; }

    const [
      // Revenue
      revenueByType,
      revenuePrev,
      revenueByPlan,
      revenueByDay,
      revenueByBillingCycle,

      // Users & growth
      newUsersCount,
      prevUsersCount,
      usersByRole,
      usersByCountry,
      vendorsByPlan,

      // Ads & engagement
      adsByCategory,
      topViewedAds,
      adConversionByCategory,
      newAdsCount,
      prevAdsCount,

      // Payments
      paymentSuccessRate,
      paymentsByGateway,
      avgOrderValue,

      // Marketers & referrals
      marketerRevenue,
      topMarketers,
      referralConversion,

      // Retention
      activeVendors,
      expiringVendors,
      churnedVendors,
    ] = await Promise.all([

      // ── Revenue by type (subscription vs boost) ──────────────────────────
      Purchase.aggregate([
        { $match: purchaseMatch },
        { $group: {
          _id:   { type: "$type", currency: "$currency" },
          total: { $sum: "$amount" },
          count: { $sum: 1 },
        }},
      ]),

      // ── Previous period revenue (for % change) ───────────────────────────
      Purchase.aggregate([
        { $match: prevPurchMatch },
        { $group: { _id: "$currency", total: { $sum: "$amount" } } },
      ]),

      // ── Revenue broken down by subscription plan ─────────────────────────
      Purchase.aggregate([
        { $match: { ...purchaseMatch, type: "subscription" } },
        { $group: {
          _id:   { planId: "$planId", currency: "$currency" },
          total: { $sum: "$amount" },
          count: { $sum: 1 },
          avgAmount: { $avg: "$amount" },
        }},
        { $sort: { total: -1 } },
      ]),

      // ── Daily revenue trend ───────────────────────────────────────────────
      Purchase.aggregate([
        { $match: purchaseMatch },
        { $group: {
          _id: {
            date:     { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
            currency: "$currency",
          },
          total: { $sum: "$amount" },
          count: { $sum: 1 },
        }},
        { $sort: { "_id.date": 1 } },
      ]),

      // ── Monthly vs annual billing split ──────────────────────────────────
      Purchase.aggregate([
        { $match: { ...purchaseMatch, type: "subscription" } },
        { $group: {
          _id:   "$billingCycle",
          total: { $sum: "$amount" },
          count: { $sum: 1 },
        }},
      ]),

      // ── New user registrations ────────────────────────────────────────────
      User.countDocuments({
        createdAt: { $gte: since },
        ...countryFilter("country"),
      }),
      User.countDocuments({
        createdAt: { $gte: prev, $lt: since },
        ...countryFilter("country"),
      }),

      // ── Users by role ─────────────────────────────────────────────────────
      User.aggregate([
        { $match: country !== "all" ? { country } : {} },
        { $group: { _id: "$role", count: { $sum: 1 } } },
      ]),

      // ── Users by country ──────────────────────────────────────────────────
      User.aggregate([
        { $group: { _id: "$country", count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),

      // ── Active vendors by subscription plan ──────────────────────────────
      User.aggregate([
        { $match: {
          role: "vendor",
          "subscription.expiresAt": { $gt: new Date() },
          ...countryFilter("country"),
        }},
        { $group: { _id: "$subscription.plan", count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),

      // ── Ads by category ───────────────────────────────────────────────────
      Ad.aggregate([
        { $match: country !== "all" ? { "location.country": country } : {} },
        { $group: {
          _id:          "$category.main",
          total:        { $sum: 1 },
          active:       { $sum: { $cond: ["$isActive", 1, 0] } },
          totalViews:   { $sum: "$views" },
          totalContacts:{ $sum: "$contactClicks" },
          boosted:      { $sum: { $cond: ["$boost.isBoosted", 1, 0] } },
        }},
        { $sort: { total: -1 } },
      ]),

      // ── Top 10 best performing ads ────────────────────────────────────────
      Ad.find({
        isActive: true,
        views: { $gt: 0 },
        ...(country !== "all" ? { "location.country": country } : {}),
      })
        .sort({ views: -1 })
        .limit(10)
        .select("title category.main location.country views contactClicks boost.isBoosted price.amount price.currency postedBy createdAt")
        .populate("postedBy", "username")
        .lean(),

      // ── Contact conversion rate by category ──────────────────────────────
      Ad.aggregate([
        { $match: {
          isActive: true,
          views: { $gt: 10 },
          ...(country !== "all" ? { "location.country": country } : {}),
        }},
        { $group: {
          _id:          "$category.main",
          totalViews:   { $sum: "$views" },
          totalContacts:{ $sum: "$contactClicks" },
          adCount:      { $sum: 1 },
        }},
        { $addFields: {
          conversionRate: {
            $cond: [
              { $gt: ["$totalViews", 0] },
              { $multiply: [{ $divide: ["$totalContacts", "$totalViews"] }, 100] },
              0,
            ],
          },
        }},
        { $sort: { conversionRate: -1 } },
      ]),

      // ── New ads posted in period ──────────────────────────────────────────
      Ad.countDocuments({
        createdAt: { $gte: since },
        ...(country !== "all" ? { "location.country": country } : {}),
      }),
      Ad.countDocuments({
        createdAt: { $gte: prev, $lt: since },
        ...(country !== "all" ? { "location.country": country } : {}),
      }),

      // ── Payment success vs fail ───────────────────────────────────────────
      Purchase.aggregate([
        { $match: { createdAt: { $gte: since }, ...(country !== "all" ? { currency: country === "Ghana" ? "GHS" : "NGN" } : {}) } },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),

      // ── Revenue by gateway (gh/ng/intl) ──────────────────────────────────
      Purchase.aggregate([
        { $match: purchaseMatch },
        { $group: {
          _id:   "$currency",
          total: { $sum: "$amount" },
          count: { $sum: 1 },
        }},
      ]),

      // ── Average order value ───────────────────────────────────────────────
      Purchase.aggregate([
        { $match: purchaseMatch },
        { $group: { _id: "$currency", avg: { $avg: "$amount" }, count: { $sum: 1 } } },
      ]),

      // ── Marketer commission totals ────────────────────────────────────────
      Purchase.aggregate([
        { $match: { ...purchaseMatch, marketerId: { $ne: null } } },
        { $group: {
          _id:        "$currency",
          totalComm:  { $sum: { $multiply: ["$amount", 0.15] } },
          totalRev:   { $sum: "$amount" },
          count:      { $sum: 1 },
        }},
      ]),

      // ── Top 5 marketers by revenue generated ─────────────────────────────
      Purchase.aggregate([
        { $match: { ...purchaseMatch, marketerId: { $ne: null } } },
        { $group: {
          _id:     "$marketerId",
          revenue: { $sum: "$amount" },
          count:   { $sum: 1 },
          currency:{ $first: "$currency" },
        }},
        { $sort: { revenue: -1 } },
        { $limit: 5 },
        { $lookup: {
          from:         "marketers",
          localField:   "_id",
          foreignField: "_id",
          as:           "marketer",
        }},
        { $unwind: { path: "$marketer", preserveNullAndEmptyArrays: true } },
        { $project: {
          name:     { $ifNull: ["$marketer.name", "Unknown"] },
          revenue:  1,
          count:    1,
          currency: 1,
          commission: { $multiply: ["$revenue", 0.15] },
        }},
      ]),

      // ── Referral → vendor conversion ─────────────────────────────────────
      Marketer.aggregate([
        { $group: {
          _id:         null,
          totalCodes:  { $sum: 1 },
          usedCodes:   { $sum: { $cond: [{ $gt: ["$totalReferrals", 0] }, 1, 0] } },
          totalRefs:   { $sum: "$totalReferrals" },
          totalEarned: { $sum: "$totalEarned" },
        }},
      ]),

      // ── Currently active vendors ──────────────────────────────────────────
      User.countDocuments({
        role: "vendor",
        "subscription.expiresAt": { $gt: new Date() },
        "subscription.plan": { $ne: "Basic" },
        ...countryFilter("country"),
      }),

      // ── Vendors expiring in next 7 days ───────────────────────────────────
      User.countDocuments({
        role: "vendor",
        "subscription.expiresAt": {
          $gt: new Date(),
          $lt: new Date(Date.now() + 7 * 86400000),
        },
        ...countryFilter("country"),
      }),

      // ── Vendors whose subscription expired in period (churn) ─────────────
      User.countDocuments({
        role: "vendor",
        "subscription.expiresAt": {
          $gte: since,
          $lt: new Date(),
        },
        ...countryFilter("country"),
      }),
    ]);

    // ── Post-process revenue ──────────────────────────────────────────────
    const revByCurrency = {};
    for (const r of revenueByType) {
      const c = r._id.currency;
      if (!revByCurrency[c]) revByCurrency[c] = { subscription: 0, boost: 0, total: 0, count: 0 };
      revByCurrency[c][r._id.type] += r.total;
      revByCurrency[c].total       += r.total;
      revByCurrency[c].count       += r.count;
    }

    const prevRevByCurrency = {};
    for (const r of revenuePrev) {
      prevRevByCurrency[r._id] = r.total;
    }

    const revenueChange = {};
    for (const [cur, data] of Object.entries(revByCurrency)) {
      const prev = prevRevByCurrency[cur] ?? 0;
      revenueChange[cur] = prev > 0
        ? +((data.total - prev) / prev * 100).toFixed(1)
        : data.total > 0 ? 100 : 0;
    }

    // ── Post-process daily revenue into a unified trend ───────────────────
    const dailyRevMap = {};
    for (const r of revenueByDay) {
      const date = r._id.date;
      if (!dailyRevMap[date]) dailyRevMap[date] = { date, GHS: 0, NGN: 0, count: 0 };
      dailyRevMap[date][r._id.currency] = r.total;
      dailyRevMap[date].count += r.count;
    }
    const dailyRevenue = Object.values(dailyRevMap).sort((a, b) => a.date.localeCompare(b.date));

    // ── Payment funnel ────────────────────────────────────────────────────
    const paymentFunnel = {};
    for (const p of paymentSuccessRate) paymentFunnel[p._id] = p.count;
    const totalPay  = Object.values(paymentFunnel).reduce((a, b) => a + b, 0);
    const successPay = paymentFunnel["successful"] ?? 0;

    // ── User growth % ────────────────────────────────────────────────────
    const userGrowthPct = prevUsersCount > 0
      ? +((newUsersCount - prevUsersCount) / prevUsersCount * 100).toFixed(1)
      : newUsersCount > 0 ? 100 : 0;

    // ── Ad growth % ──────────────────────────────────────────────────────
    const adGrowthPct = prevAdsCount > 0
      ? +((newAdsCount - prevAdsCount) / prevAdsCount * 100).toFixed(1)
      : newAdsCount > 0 ? 100 : 0;

    res.status(200).json({
      meta: { country, days, generatedAt: new Date().toISOString() },

      revenue: {
        byCurrency:    revByCurrency,
        changePercent: revenueChange,
        byPlan:        revenueByPlan.map((r) => ({
          plan:     r._id.planId,
          currency: r._id.currency,
          total:    r.total,
          count:    r.count,
          avgValue: +r.avgAmount.toFixed(0),
        })),
        byBillingCycle: revenueByBillingCycle.map((r) => ({
          cycle: r._id ?? "unknown",
          total: r.total,
          count: r.count,
        })),
        dailyTrend: dailyRevenue,
        avgOrderValue: avgOrderValue.map((r) => ({
          currency: r._id,
          avg:      +r.avg.toFixed(0),
          count:    r.count,
        })),
        byGateway: paymentsByGateway.map((r) => ({
          currency: r._id,
          total:    r.total,
          count:    r.count,
        })),
      },

      growth: {
        newUsers:      newUsersCount,
        userGrowthPct,
        newAds:        newAdsCount,
        adGrowthPct,
        usersByRole:   usersByRole.reduce((acc, r) => { acc[r._id] = r.count; return acc; }, {}),
        usersByCountry:usersByCountry.map((r) => ({ country: r._id, count: r.count })),
        vendorsByPlan: vendorsByPlan.map((r) => ({ plan: r._id, count: r.count })),
      },

      engagement: {
        byCategory:           adsByCategory,
        topAds:               topViewedAds.map((a) => ({
          title:          a.title,
          category:       a.category?.main,
          country:        a.location?.country,
          views:          a.views,
          contacts:       a.contactClicks,
          conversion:     a.views > 0 ? +((a.contactClicks / a.views) * 100).toFixed(1) : 0,
          boosted:        a.boost?.isBoosted ?? false,
          price:          a.price?.amount,
          currency:       a.price?.currency,
          vendor:         a.postedBy?.username ?? "—",
          postedAt:       a.createdAt,
        })),
        conversionByCategory: adConversionByCategory.map((r) => ({
          category:       r._id,
          views:          r.totalViews,
          contacts:       r.totalContacts,
          conversionRate: +r.conversionRate.toFixed(1),
          adCount:        r.adCount,
        })),
      },

      payments: {
        total:         totalPay,
        successful:    successPay,
        failed:        paymentFunnel["failed"] ?? 0,
        pending:       paymentFunnel["pending"] ?? 0,
        successRate:   totalPay > 0 ? +((successPay / totalPay) * 100).toFixed(1) : 0,
      },

      marketers: {
        commissionByCurrency: marketerRevenue.map((r) => ({
          currency:   r._id,
          totalRev:   r.totalRev,
          commission: +r.totalComm.toFixed(0),
          count:      r.count,
        })),
        topMarketers,
        referralStats: referralConversion[0] ?? {
          totalCodes: 0, usedCodes: 0, totalRefs: 0, totalEarned: 0,
        },
      },

      retention: {
        activeVendors,
        expiringInWeek: expiringVendors,
        churnedInPeriod: churnedVendors,
        churnRate: activeVendors + churnedVendors > 0
          ? +((churnedVendors / (activeVendors + churnedVendors)) * 100).toFixed(1)
          : 0,
      },
    });
  } catch (err) {
    logError("getBusinessAnalytics", err);
    res.status(500).json({ message: "Failed to load business analytics" });
  }
};