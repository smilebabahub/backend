import { escapeRegex } from "../lib/sanitize.js";
// controllers/adController.js
import { normalizePhone } from "../lib/phone.js";
import { logError } from "../lib/errorLog.js";
import mongoose from "mongoose";
import Ad, { coverOf } from "../models/adModel.js";
import { STAY_CATS, COMMISSION_CATS, listingModel, NON_PLAN_LISTING_DAYS } from "../lib/listingRules.js";
import { postingDenial } from "../middleware/requireVendo.js";
import CallbackRequest from "../models/callbackRequestModel.js";
import { notify } from "../lib/notify.js";
import { sendAdminDirectEmail } from "../lib/emailService.js";
import User from "../models/user.js";
import Notification from "../models/notificationModel.js";
import {
  PRICING,
  PLAN_NAMES,
  getPlanLimit,
  getPlanDurationDays,
} from "../config/pricing.js";
import cloudinary, { deleteImages } from "../lib/cloudinary.js";
import {
  bustFeedCache,
  getFeedCache,
  setFeedCache,
  feedCacheKey,
} from "../lib/redis.js";
import { hiddenFor } from "../lib/blocks.js";

// ── Helpers ────────────────────────────────────────────────────────────────

/** Calculate listing expiry date based on vendor's subscription plan */
// Plan sort priority — higher = shown first in feed
// Used to pre-compute subscription.planPriority on every ad
export const PLAN_PRIORITY = {
  premium: 3, // SuperSmile   — unlimited, 60d
  popular: 2, // HappySmile   — 10 ads, 30d
  standard: 1, // BasicSmile   — 5 ads, 30d
  Basic: 0, // Smile (free) — 1 ad, 3d
};

const clean = (v, max = 300) =>
  typeof v === "string" ? v.trim().slice(0, max) : undefined;

function getExpiryDate(planId) {
  const days = getPlanDurationDays(planId);
  return new Date(Date.now() + days * 86400000);
}

/**
 * Vendor fields the ad detail page needs.
 *
 * The contact gate on mobile decides whether to show a phone number based
 * on the vendor's live subscription, so the detail endpoints have to
 * populate it. The feed deliberately does not — it only needs a name and
 * an avatar, and joining subscription data on every card is wasted work.
 */
const VENDOR_DETAIL_FIELDS =
  "username profilePicture phone whatsapp storeName storeSlug storePhone " +
  "isSubscribed subscription.plan subscription.expiresAt";

/** Build the standard ad response shape — strip internal fields */
export function serializeAd(ad) {
  const obj = ad.toObject ? ad.toObject() : ad;
  return {
    ...obj,
    isExpired: obj.expiresAt ? new Date(obj.expiresAt) < new Date() : false,
    daysLeft: obj.expiresAt
      ? Math.max(
          0,
          Math.ceil((new Date(obj.expiresAt) - Date.now()) / 86400000),
        )
      : null,
    planPriority: obj.subscription?.planPriority ?? 0,
    plan: obj.subscription?.plan ?? "Basic",
    // coverOf handles images stored as plain URL strings too (some admin
    // onboarded stays) — the old version returned null for those, so the
    // SmileStays grid showed no pictures.
    coverImage: coverOf(obj.images),
  };
}

/**
 * What buyers see. How long a listing has left is the seller's business —
 * shoppers saw "Expires 9 Dec (3d left)" on product pages, which reads like
 * a deadline and puts them off. The owner and admins still get it.
 */
export function publicAd(ad, viewer) {
  const obj = serializeAd(ad);
  const ownerId = String(obj.postedBy?._id ?? obj.postedBy ?? "");
  if (viewer?.userId && (String(viewer.userId) === ownerId || viewer.role === "admin")) return obj;
  const { expiresAt, isExpired, daysLeft, ...rest } = obj;
  if (rest.subscription && typeof rest.subscription === "object") {
    const { expiresAt: _e, startedAt: _s, listingDays: _l, ...sub } = rest.subscription;
    rest.subscription = sub;
  }
  return rest;
}

// ── CREATE AD ──────────────────────────────────────────────────────────────
// POST /ads
// ── Nigerian state names — used to infer country from region ──────────────
const NG_STATES = new Set([
  "Lagos",
  "Abuja FCT",
  "Kano",
  "Oyo",
  "Rivers",
  "Kaduna",
  "Delta",
  "Ogun",
  "Anambra",
  "Imo",
  "Plateau",
  "Edo",
  "Borno",
  "Enugu",
  "Katsina",
  "Adamawa",
  "Cross River",
  "Akwa Ibom",
  "Sokoto",
  "Kwara",
  "Osun",
  "Ondo",
  "Bauchi",
  "Niger",
  "Gombe",
  "Kebbi",
  "Zamfara",
  "Yobe",
  "Taraba",
  "Ebonyi",
  "Ekiti",
  "Nassarawa",
  "Bayelsa",
  "Jigawa",
  "Benue",
  "Abia",
  "Kogi",
]);

// Well-known Nigerian cities that are unambiguous
const NG_CITIES = new Set([
  "Ikeja",
  "Lekki",
  "Victoria Island",
  "Surulere",
  "Yaba",
  "Ajah",
  "Festac",
  "Ikorodu",
  "Gbagada",
  "Oshodi",
  "Agege",
  "Alimosho",
  "Badagry",
  "Epe",
  "Port Harcourt",
  "Aba",
  "Onitsha",
  "Warri",
  "Benin City",
  "Calabar",
  "Uyo",
  "Enugu City",
  "Owerri",
  "Kaduna City",
  "Ibadan",
  "Kano City",
  "Abuja",
  "Maiduguri",
  "Ilorin",
  "Abeokuta",
  "Akure",
  "Osogbo",
]);

const GH_REGIONS = new Set([
  "Greater Accra",
  "Ashanti",
  "Western",
  "Eastern",
  "Central",
  "Northern",
  "Upper East",
  "Upper West",
  "Volta",
  "Brong-Ahafo",
  "Western North",
  "Ahafo",
  "Bono East",
  "Oti",
  "North East",
  "Savannah",
]);

/**
 * Infer the correct country from location + price signals.
 *
 * Priority (highest → lowest confidence):
 *   1. NGN currency          — unambiguous Nigerian signal
 *   2. Region is a Nigerian state — e.g. "Lagos", "Kano"
 *   3. City is a known Nigerian city — e.g. "Lekki", "Ikeja"
 *   4. +234 phone / 0xxx Nigerian local format
 *   5. GHS currency          — Ghana signal, but lower than region
 *      (because Nigerian vendors sometimes pick wrong currency)
 *   6. Region is a Ghanaian region
 *   7. Explicit location.country (least trusted — often stale)
 *
 * Why region beats currency:
 *   Nigerian vendors on a Ghana-defaulted account often post with GHS
 *   but enter their real state (Lagos, Abuja etc.). The region is a
 *   much more reliable signal in that scenario.
 */
function inferCountry(location, price, contact) {
  const currency = (price?.currency || "").toUpperCase();
  const region = (location?.region || "").trim();
  const city = (location?.city || "").trim();
  const phone = (contact?.phone || location?.phone || "").replace(/\s/g, "");
  const whatsapp = (contact?.whatsapp || "").replace(/\s/g, "");

  // 1. NGN currency — strongest Nigerian signal
  if (currency === "NGN") return { country: "Nigeria", countryCode: "NG" };

  // 2. Nigerian state in region field
  if (NG_STATES.has(region)) return { country: "Nigeria", countryCode: "NG" };

  // 3. Known Nigerian city
  if (NG_CITIES.has(city)) return { country: "Nigeria", countryCode: "NG" };

  // 4. Phone number signals
  // +234 international, 234xxx direct, 0xxx Nigerian local (07x, 08x, 09x)
  const isNGPhone = (p) =>
    p.startsWith("+234") || p.startsWith("234") || /^0[789]\d{9}$/.test(p); // Nigerian mobile: 080xxxxxxxx, 090xxxxxxxx

  if (isNGPhone(phone) || isNGPhone(whatsapp)) {
    return { country: "Nigeria", countryCode: "NG" };
  }

  // 5. GHS currency — Ghana signal, but only if nothing above said Nigeria
  if (currency === "GHS") return { country: "Ghana", countryCode: "GH" };

  // 6. Ghanaian region
  if (GH_REGIONS.has(region)) return { country: "Ghana", countryCode: "GH" };

  // 7. Explicit location.country (least trusted)
  if (location?.country === "Nigeria")
    return { country: "Nigeria", countryCode: "NG" };

  // Default
  return { country: "Ghana", countryCode: "GH" };
}


// ── Input cleaning shared by create / update / admin-onboarding ───────────
// Phone numbers in one format; images only over https (a javascript: or
// http: URL in a listing could be used against buyers); sane lengths.
export function cleanContact(contact, country) {
  if (!contact || typeof contact !== "object") return { error: "Add a contact name and phone number." };
  const name = typeof contact.name === "string" ? contact.name.replace(/[<>]/g, "").trim().slice(0, 80) : "";
  const phone = normalizePhone(contact.phone, country);
  if (!name) return { error: "Add a contact name." };
  if (!phone) return { error: "Enter a valid contact phone number, e.g. 024 123 4567." };
  let whatsapp = null;
  if (contact.whatsapp) {
    whatsapp = normalizePhone(contact.whatsapp, country);
    if (!whatsapp) return { error: "Enter a valid WhatsApp number, or leave it empty." };
  }
  return { value: { name, phone, whatsapp, showPhone: contact.showPhone !== false } };
}

export function cleanImages(images) {
  if (!Array.isArray(images)) return [];
  return images
    .slice(0, 10)
    .map((i) => (typeof i === "string" ? { url: i } : i))
    .filter((i) => i && typeof i.url === "string" && /^https:\/\/[^\s"'<>]+$/i.test(i.url) && i.url.length < 1000)
    .map((i) => ({ url: i.url, isCover: !!i.isCover, publicId: typeof i.publicId === "string" ? i.publicId.slice(0, 200) : null }));
}

// SmileStays categories. Posting a stay needs no vendor subscription and
// doesn't count against a plan's listing limit (the 5% booking commission
// is how SmileStays earns).
export { STAY_CATS };
const COUNTRY_CURRENCY = { Ghana: "GHS", Nigeria: "NGN" };
const STAY_LISTING_DAYS = 365;

/** "Up to N guests" for a stay — from maxGuests or an attribute. */
export function readMaxGuests(body) {
  const fromAttr = Array.isArray(body?.attributes)
    ? body.attributes.find((a) => ["maxGuests", "max guests", "guests"].includes(String(a?.key)))?.value
    : undefined;
  const n = Number.parseInt(body?.maxGuests ?? fromAttr, 10);
  return Number.isFinite(n) && n >= 1 && n <= 500 ? n : null;
}

export const createAd = async (req, res) => {
  try {
    const userId = req.user.userId;
    const isStay = STAY_CATS.has(String(req.body?.category?.main ?? "").toLowerCase());
    // Only Marketplace listings run on a subscription plan (limit + length).
    // Stays and commission listings (shop, food…) stay up a year and don't
    // count against plan slots — SmileBaba earns from each sale instead.
    const model = listingModel(req.body?.category?.main);
    const usesPlan = model === "marketplace";
    const longListing = () => new Date(Date.now() + NON_PLAN_LISTING_DAYS * 86400_000);

    const user = await User.findById(userId).select("role subscription");
    if (!user) return res.status(404).json({ message: "User not found" });

    const planId = user.subscription?.plan ?? "Basic";
    const planName = PLAN_NAMES[planId] ?? "Smile";
    const expiresAt = getExpiryDate(planId);

    // ── Plan limit check — count active listings ──────────────────────────
    // Stays are exempt, and don't use up a vendor's product slots either.
    const limit = getPlanLimit(planId);
    if (usesPlan && isFinite(limit)) {
      const activeCount = await Ad.countDocuments({
        postedBy: userId,
        isActive: true,
        expiresAt: { $gt: new Date() },
        "category.main": { $nin: [...STAY_CATS, ...COMMISSION_CATS] },
      });
      if (activeCount >= limit) {
        return res.status(403).json({
          message:
            `Your ${PLAN_NAMES[planId]} plan allows ${limit} active listing${limit === 1 ? "" : "s"}. ` +
            `You currently have ${activeCount}. Upgrade your plan to post more.`,
          code: "PLAN_LIMIT_REACHED",
          limit,
          current: activeCount,
          planId,
          upgradeUrl: "/subscribe",
        });
      }
    }

    const {
      title,
      description,
      category,
      attributes,
      images,
      location,
      contact,
      price,
      negotiable,
      delivery,
      condition,
      tags,
      videoUrl,
    } = req.body;

    // ── Validate the basics (a missing price used to crash with a 500) ──────
    const amount = Number(price?.amount);
    if (typeof title !== "string" || title.trim().length < 3) {
      return res.status(400).json({ message: "Give the listing a title." });
    }
    if (!Number.isFinite(amount) || amount < 0 || amount > 1e10) {
      return res.status(400).json({ message: "Enter a valid price." });
    }
    if (!["GHS", "NGN"].includes(price?.currency)) {
      return res.status(400).json({ message: "Choose GHS or NGN for the price." });
    }

    // ── Infer correct country — region/city/phone beats stale currency ──────
    const { country, countryCode } = inferCountry(location, price, contact);
    // Currency always follows the listing's country (₵ in Ghana, ₦ in
    // Nigeria) — a Nigerian stay priced "GHS" by mistake showed as ₵.
    const listingCurrency = COUNTRY_CURRENCY[country] ?? price.currency;

    const maxGuests = isStay ? readMaxGuests(req.body) : null;
    if (isStay && !maxGuests) {
      return res.status(400).json({ message: "How many guests can stay? Enter the maximum number of guests.", field: "maxGuests" });
    }
    const cleanedContact = cleanContact(contact, country);
    if (cleanedContact.error) return res.status(400).json({ message: cleanedContact.error });
    const resolvedLocation = {
      ...location,
      country,
      countryCode,
    };

    const ad = await Ad.create({
      title,
      description,
      slug: null,
      category,
      attributes: attributes ?? [],
      images: cleanImages(images),
      videoUrl: videoUrl ?? null,
      price: {
        amount,
        currency: listingCurrency,
      },
      ...(isStay ? { maxGuests } : {}),
      negotiable: negotiable ?? "not_sure",
      location: resolvedLocation,
      contact: cleanedContact.value,
      delivery: delivery ?? { available: false, option: "pickup_only" },
      condition: condition ?? "not_applicable",
      tags: Array.isArray(tags)
        ? tags
        : typeof tags === "string"
          ? tags
              .split(",")
              .map((t) => t.trim())
              .filter(Boolean)
          : [],
      subscription: {
        plan: planId,
        package: isStay ? "SmileStays" : usesPlan ? planName : "Commission",
        startedAt: new Date(),
        expiresAt: usesPlan ? expiresAt : longListing(),
        listingDays: usesPlan ? getPlanDurationDays(planId) : NON_PLAN_LISTING_DAYS,
      },
      moderation: { status: "approved" },
      isActive: true,
      postedBy: userId,
      expiresAt: usesPlan ? expiresAt : longListing(),
    });

    res.status(201).json({
      message: "Ad posted successfully.",
      ad: serializeAd(ad),
    });

    // Bust feed cache for the correct country
    bustFeedCache(country).catch(() => {});
  } catch (error) {
    logError("createAd", error);
    res.status(500).json({ message: "Failed to create ad" });
  }
};

// ── GET ALL ADS (public feed) ──────────────────────────────────────────────
// GET /ads
//
// Query params:
//   country, category, sub, leaf, minPrice, maxPrice, currency, condition,
//   city, region, search, negotiable, sort, page, limit,
//   userId / postedBy   — vendor-scoped feed (storefront, "more from seller")
//   vendorTier=high     — only HappySmile + SuperSmile vendors
//
// `category` accepts a comma-separated list, so one request can span a
// vertical that maps to several real categories:
//     ?category=phones,fashion,home-office
//
// Sorts:
//   newest    — boost → fresh → plan tier → newest      (default)
//   popular   — boost → fresh → plan tier → most viewed
//   premium   — same as newest; plan tier already leads
//   trending  — demand score (see TREND_WEIGHTS below)
//   oldest / price_asc / price_desc — literal, no plan weighting
export const getAds = async (req, res) => {
  try {
    const {
      country,
      category,
      sub,
      userId, // mobile calls this
      postedBy, // accept either name (postedBy is our canonical field)
      vendorTier, // "high" = SuperSmile + HappySmile

      leaf,
      minPrice,
      maxPrice,
      currency,
      condition,
      city,
      region,
      search,
      negotiable,
      sort = "newest",
      page = 1,
      limit = 20,
    } = req.query;

    // ── Country filter ─────────────────────────────────────────────────────
    const resolvedCountry = String(country || "").trim() || "Ghana";

    // ── Feed cache — serve from Redis when no complex filters are active ───
    // Cache only unfiltered feeds (country + category + sort + page + limit).
    // Search, price range, condition filters are too granular to cache usefully.
    const isSimpleFeed =
      !search &&
      !minPrice &&
      !maxPrice &&
      !condition &&
      !city &&
      !region &&
      !negotiable &&
      !currency &&
      !sub &&
      !userId &&
      !postedBy &&
      !vendorTier &&
      !leaf &&
      req.query.includeStays !== "1" &&
      req.query.excludeStays !== "1";

    // Signed-in viewers don't see listings from people they've blocked (or
    // who blocked them). Those feeds are personal, so they skip the cache.
    const hiddenPosters = req.user?.userId ? await hiddenFor(req.user.userId) : [];

    if (isSimpleFeed && hiddenPosters.length === 0) {
      const key = feedCacheKey({
        country: resolvedCountry,
        category,
        sort,
        page,
        limit,
      });
      const cached = await getFeedCache(key);
      if (cached) {
        res.set("Cache-Control", "no-cache, no-store, must-revalidate");
        return res.status(200).json(cached);
      }
    }
    const now = new Date();
    // Capped: ?limit=100000 used to load the whole collection in one go
    const lim = Math.min(Math.max(Number.parseInt(limit, 10) || 20, 1), 60);
    const pageNo = Math.min(Math.max(Number.parseInt(page, 10) || 1, 1), 500);
    const skip = (pageNo - 1) * lim;

    // ── Build filter conditions ─────────────────────────────────────────────
    // All conditions collected into $and so multiple $or clauses don't clobber each other.
    const andClauses = [];

    // STRICT country match — switching country must filter accordingly.
    // Ads with missing/empty country are excluded from country-filtered feeds.
    andClauses.push({ "location.country": resolvedCountry });

    // Moderation: approved, no moderation field (old records), or pending-but-active.
    // isActive:true is the primary ground truth — trust it even if status says pending.
    andClauses.push({
      $or: [
        { "moderation.status": "approved" },
        { "moderation.status": { $exists: false } },
        { "moderation.status": null },
        { "moderation.status": "" },
        { "moderation.status": "pending", isActive: true },
      ],
    });

    if (hiddenPosters.length) andClauses.push({ postedBy: { $nin: hiddenPosters } });

    const baseFilter = {
      isActive: true,
      isSold: false,
      isPaused: false,
      $and: andClauses,
    };

    // Optional field filters (flat — no $or conflict)
    if (region)
      baseFilter["location.region"] = { $regex: escapeRegex(region), $options: "i" };
    if (city) baseFilter["location.city"] = { $regex: escapeRegex(city), $options: "i" };

    // Category accepts one value or a comma-separated list. A single value
    // behaves exactly as before, so nothing existing changes.
    // No category asked for = the general Marketplace feed. SmileStays
    // has its own section, so stays stay out of it (search still finds
    // everything; ?includeStays=1 opts back in).
    // ?excludeStays=1 (Marketplace page/search) keeps them out even when
    // searching.
    if ((!category && !search && req.query.includeStays !== "1") || (!category && req.query.excludeStays === "1")) {
      baseFilter["category.main"] = { $nin: [...STAY_CATS] };
    }
    if (category) {
      const cats = String(category)
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);
      if (cats.length > 1) baseFilter["category.main"] = { $in: cats };
      else if (cats.length === 1) baseFilter["category.main"] = cats[0];
    }

    if (sub) baseFilter["category.sub"] = sub;
    if (leaf) baseFilter["category.leaf"] = leaf;
    if (condition) baseFilter.condition = condition;
    if (negotiable) baseFilter.negotiable = negotiable;
    if (currency) baseFilter["price.currency"] = currency;
    if (search) baseFilter.$text = { $search: search };
    if (minPrice || maxPrice) {
      baseFilter["price.amount"] = {};
      if (minPrice) baseFilter["price.amount"].$gte = Number(minPrice);
      if (maxPrice) baseFilter["price.amount"].$lte = Number(maxPrice);
    }

    // Vendor-scoped feed (storefront / "more from this seller")
    if (userId || postedBy) baseFilter.postedBy = userId ?? postedBy;

    // Premium-vendor-only feed (planPriority: 2 = HappySmile, 3 = SuperSmile)
    if (vendorTier === "high") {
      baseFilter["subscription.planPriority"] = { $gte: 2 };
    }

    // ── Public feed: active + low-priority expired ads ────────────────────
    // Expired ads are NOT hidden — they stay in the feed at the bottom with
    // a visual "expired" badge. This preserves marketplace density and gives
    // expired vendors indirect motivation to renew (their ad is still seen
    // but outranked by every paying vendor).
    //
    // Exclusions that DO hide an ad from the public feed:
    //   - isActive: false  (manually deactivated / sold / moderated out)
    //   - isSold: true
    //   - isPaused: true
    // expiresAt past does NOT hide the ad — it only affects sort position.
    const feedFilter = { ...baseFilter };

    // ── Sort ─────────────────────────────────────────────────────────────────
    // Default feed priority (newest / popular / premium):
    //
    //  1. Boosted ads          (boost.isBoosted: true)  — absolute top
    //  2. Active, not expired  (isActiveAndFresh: 1)
    //     a. SuperSmile  (planPriority 3)
    //     b. HappySmile  (planPriority 2)
    //     c. BasicSmile  (planPriority 1)
    //     d. Smile/Basic (planPriority 0)
    //  3. Expired ads          (isActiveAndFresh: 0)     — bottom of feed
    //
    // Trending replaces that ladder with a single demand score. The weights
    // put money and intent above vanity metrics: a search hit is five views
    // because typing words is intent and scrolling is not, and a contact
    // click is three because it is the closest thing to purchase intent we
    // can observe before checkout.
    //
    // Price and oldest sorts skip plan weighting entirely — those are
    // explicit user intent and should be obeyed literally.
    const usePlanSort =
      !sort ||
      sort === "newest" ||
      sort === "popular" ||
      sort === "premium" ||
      sort === "trending";

    const sortMap = {
      newest: null, // handled by aggregation below
      oldest: { createdAt: 1 },
      price_asc: { "price.amount": 1 },
      price_desc: { "price.amount": -1 },
      popular: null, // handled by aggregation below
      premium: null, // handled by aggregation below
      trending: null, // handled by aggregation below
    };
    const simpleSortQuery = sortMap[sort]; // null means use aggregation

    let ads;
    const total = await Ad.countDocuments(feedFilter);

    if (usePlanSort) {
      const isTrending = sort === "trending";
      const secondarySort =
        sort === "popular" ? { views: -1 } : { createdAt: -1 };

      ads = await Ad.aggregate([
        { $match: feedFilter },
        {
          $addFields: {
            // 1 if not expired (or no expiresAt), 0 if expired
            isActiveAndFresh: {
              $cond: [
                {
                  $or: [
                    { $gt: ["$expiresAt", now] },
                    { $eq: ["$expiresAt", null] },
                    { $not: { $ifNull: ["$expiresAt", false] } },
                  ],
                },
                1,
                0,
              ],
            },

            // Demand score — only consulted when sort=trending
            trendScore: {
              $add: [
                { $cond: [{ $eq: ["$boost.isBoosted", true] }, 10000, 0] },
                {
                  $multiply: [
                    { $ifNull: ["$subscription.planPriority", 0] },
                    1000,
                  ],
                },
                { $multiply: [{ $ifNull: ["$searchHits", 0] }, 5] },
                { $multiply: [{ $ifNull: ["$contactClicks", 0] }, 3] },
                { $ifNull: ["$views", 0] },
              ],
            },
          },
        },
        {
          $sort: isTrending
            ? {
                isActiveAndFresh: -1, // expired ads never trend
                trendScore: -1,
                createdAt: -1,
              }
            : {
                "boost.isBoosted": -1, // boosted ads always first
                isActiveAndFresh: -1, // active/fresh before expired
                "subscription.planPriority": -1, // highest plan first within each group
                ...secondarySort, // newest or most viewed within same plan
              },
        },
        { $skip: skip },
        { $limit: lim },
        {
          $lookup: {
            from: "users",
            localField: "postedBy",
            foreignField: "_id",
            as: "postedByUser",
            pipeline: [{ $project: { username: 1, profilePicture: 1 } }],
          },
        },
        {
          $addFields: {
            postedBy: { $arrayElemAt: ["$postedByUser", 0] },
          },
        },
        { $unset: ["postedByUser", "trendScore", "isActiveAndFresh"] },
      ]);
    } else {
      // Simple find for price/oldest sorts — user intent overrides plan priority
      ads = await Ad.find(feedFilter)
        .sort(simpleSortQuery)
        .skip(skip)
        .limit(lim)
        .populate("postedBy", "username profilePicture")
        .lean();
    }

    // ── Record search demand ──────────────────────────────────────────────
    // Every ad a search surfaces gets a hit, which feeds trendScore above.
    // Fire-and-forget: a counter must never delay a search response, and a
    // failed write is not worth failing the request over.
    if (search && ads.length > 0) {
      Ad.updateMany(
        { _id: { $in: ads.map((a) => a._id) } },
        { $inc: { searchHits: 1 } },
      )
        .exec()
        .catch(() => {});
    }

    const feedPayload = {
      ads: ads.map((a) => publicAd(a, req.user)),
      meta: {
        total,
        page: pageNo,
        limit: lim,
        totalPages: Math.ceil(total / lim),
        hasNext: skip + ads.length < total,
      },
    };

    // Write to cache for simple feeds (5-minute TTL from redis.js FEED_TTL).
    // Never cache a feed filtered for one viewer's blocks.
    if (isSimpleFeed && hiddenPosters.length === 0) {
      const key = feedCacheKey({
        country: resolvedCountry,
        category,
        sort,
        page,
        limit,
      });
      setFeedCache(key, feedPayload).catch(() => {});
    }

    // Disable browser caching so changing country always re-fetches
    res.set("Cache-Control", "no-cache, no-store, must-revalidate");
    res.set("Pragma", "no-cache");
    res.set("Expires", "0");
    res.status(200).json(feedPayload);
  } catch (error) {
    logError("getAds", error);
    res.status(500).json({ message: "Failed to fetch ads" });
  }
};

// ── GET SINGLE AD ──────────────────────────────────────────────────────────
// GET /ads/:id
export const getAdById = async (req, res) => {
  try {
    const ad = await Ad.findById(req.params.id)
      .populate("postedBy", VENDOR_DETAIL_FIELDS)
      .lean();

    if (!ad || !ad.isActive) {
      return res.status(404).json({ message: "Ad not found" });
    }

    Ad.findByIdAndUpdate(req.params.id, { $inc: { views: 1 } }).exec();

    res.status(200).json({ ad: publicAd(ad, req.user) });
  } catch (error) {
    logError("getAdById", error);
    res.status(500).json({ message: "Failed to fetch ad" });
  }
};

// ── GET AD BY SLUG ─────────────────────────────────────────────────────────
// GET /ads/slug/:slug
export const getAdBySlug = async (req, res) => {
  try {
    const ad = await Ad.findOne({
      slug: req.params.slug,
      isActive: true,
      isSold: false,
    })
      .populate("postedBy", VENDOR_DETAIL_FIELDS)
      .lean();

    if (!ad) return res.status(404).json({ message: "Ad not found" });

    Ad.findByIdAndUpdate(ad._id, { $inc: { views: 1 } }).exec();

    res.status(200).json({ ad: publicAd(ad, req.user) });
  } catch (error) {
    logError("getAdBySlug", error);
    res.status(500).json({ message: "Failed to fetch ad" });
  }
};

// ── UPDATE AD ──────────────────────────────────────────────────────────────
// PATCH /ads/:id
export const updateAd = async (req, res) => {
  try {
    const ad = await Ad.findById(req.params.id);
    if (!ad) return res.status(404).json({ message: "Ad not found" });

    // Only the owner or admin can update
    if (String(ad.postedBy) !== req.user.userId && req.user.role !== "admin") {
      return res
        .status(403)
        .json({ message: "Not authorised to update this ad" });
    }

    // Moving a listing into Marketplace (e.g. from E-Commerce) needs the
    // same subscription as posting it there — otherwise an edit would be a
    // free way round it.
    const newMain = req.body?.category?.main;
    if (newMain && String(newMain).toLowerCase() !== String(ad.category?.main ?? "").toLowerCase() && req.user.role !== "admin") {
      const denial = await postingDenial(req.user.userId, newMain);
      if (denial) return res.status(denial.status).json(denial.body);
    }

    const allowed = [
      "title",
      "description",
      "category",
      "attributes",
      "images",
      "videoUrl",
      "price",
      "negotiable",
      "location",
      "contact",
      "delivery",
      "condition",
      "tags",
    ];

    // Photos the owner REMOVED are deleted from Cloudinary — after the save,
    // and only those. The old code deleted every previous photo before
    // saving, but the edit form sends the kept photos back too, so any edit
    // (even just the price) destroyed photos the ad still showed. That's
    // why some listings' images return 403/404 on Cloudinary.
    const previousImages = (ad.images ?? []).map((img) =>
      typeof img === "string" ? { url: img } : { url: img?.url, publicId: img?.publicId },
    );

    // Same cleaning as createAd for the fields people type
    if (req.body.contact !== undefined) {
      const c = cleanContact(req.body.contact, ad.location?.country);
      if (c.error) return res.status(400).json({ message: c.error });
      req.body.contact = c.value;
    }
    if (req.body.images !== undefined) req.body.images = cleanImages(req.body.images);
    if (STAY_CATS.has(String(ad.category?.main ?? "")) && (req.body.maxGuests !== undefined || req.body.attributes !== undefined)) {
      const mg = readMaxGuests(req.body);
      if (req.body.maxGuests !== undefined && !mg) {
        return res.status(400).json({ message: "Enter the maximum number of guests (1 or more)." });
      }
      if (mg) ad.maxGuests = mg;
    }
    if (req.body.price && typeof req.body.price === "object") {
      const cur = COUNTRY_CURRENCY[ad.location?.country];
      if (cur) req.body.price = { ...req.body.price, currency: cur };
    }

    allowed.forEach((field) => {
      if (req.body[field] !== undefined) {
        ad[field] = req.body[field];
      }
    });

    await ad.save();

    if (Array.isArray(req.body.images)) {
      const kept = new Set();
      for (const img of ad.images ?? []) {
        if (typeof img === "string") kept.add(img);
        else {
          if (img?.publicId) kept.add(img.publicId);
          if (img?.url) kept.add(img.url);
        }
      }
      const removed = previousImages
        .filter((p) => p.publicId && !kept.has(p.publicId) && !(p.url && kept.has(p.url)))
        .map((p) => p.publicId);
      if (removed.length) deleteImages(removed).catch(() => {});
    }

    res.status(200).json({
      message: "Ad updated successfully",
      ad: serializeAd(ad),
    });

    bustFeedCache(ad.location?.country || "Ghana").catch(() => {});
  } catch (error) {
    console.error("updateAd error:", error);
    res.status(500).json({ message: "Failed to update ad" });
  }
};

// ── DELETE AD ──────────────────────────────────────────────────────────────
// DELETE /ads/:id
export const deleteAd = async (req, res) => {
  try {
    const ad = await Ad.findById(req.params.id);
    if (!ad) return res.status(404).json({ message: "Ad not found" });

    if (String(ad.postedBy) !== req.user.userId && req.user.role !== "admin") {
      return res
        .status(403)
        .json({ message: "Not authorised to delete this ad" });
    }

    // Delete images from Cloudinary (non-fatal if it fails)
    const publicIds = ad.images.map((img) => img.publicId).filter(Boolean);
    await deleteImages(publicIds);

    await ad.deleteOne();

    res.status(200).json({ message: "Ad deleted successfully" });

    // Bust feed cache so deleted ad disappears immediately
    bustFeedCache(ad.location?.country || "Ghana").catch(() => {});
  } catch (error) {
    console.error("deleteAd error:", error);
    res.status(500).json({ message: "Failed to delete ad" });
  }
};

// ── BOOST AD ──────────────────────────────────────────────────────────────
// POST /ads/:id/boost
// Boosting requires payment. This endpoint redirects the vendor to the
// payment flow. Boost activation happens in adBoostPaymentController after
// Flutterwave confirms payment.
export const boostAd = async (req, res) => {
  try {
    const ad = await Ad.findById(req.params.id).select(
      "title postedBy isActive isSold",
    );
    if (!ad) return res.status(404).json({ message: "Ad not found" });

    if (String(ad.postedBy) !== req.user.userId) {
      return res
        .status(403)
        .json({ message: "Not authorised to boost this ad" });
    }
    if (!ad.isActive || ad.isSold) {
      return res
        .status(400)
        .json({ message: "Cannot boost a sold or inactive ad" });
    }

    const { tier = "standard" } = req.body;
    const validTiers = ["standard", "featured", "premium"];
    if (!validTiers.includes(tier)) {
      return res.status(400).json({ message: "Invalid boost tier" });
    }

    // Return payment instructions — the frontend should use the boost payment route
    res.status(402).json({
      requiresPayment: true,
      message: "Boosting requires payment. Use the boost payment endpoint.",
      paymentEndpoints: {
        GHS: `/payments/boost/gh/initialize`,
        NGN: `/payments/boost/ng/initialize`,
      },
      body: { adId: req.params.id, tier },
    });
  } catch (error) {
    console.error("boostAd error:", error);
    res.status(500).json({ message: "Failed to process boost request" });
  }
};

// ── MARK AD AS SOLD ────────────────────────────────────────────────────────
// PATCH /ads/:id/sold
export const markAsSold = async (req, res) => {
  try {
    const ad = await Ad.findById(req.params.id);
    if (!ad) return res.status(404).json({ message: "Ad not found" });

    if (String(ad.postedBy) !== req.user.userId) {
      return res.status(403).json({ message: "Not authorised" });
    }

    await Ad.findByIdAndUpdate(req.params.id, {
      isSold: true,
      isActive: false,
    });

    res.status(200).json({ message: "Ad marked as sold" });

    bustFeedCache(ad.location?.country || "Ghana").catch(() => {});
  } catch (error) {
    res.status(500).json({ message: "Failed to mark ad as sold" });
  }
};

// ── TOGGLE PAUSE ───────────────────────────────────────────────────────────
// PATCH /ads/:id/pause
export const togglePause = async (req, res) => {
  try {
    const ad = await Ad.findById(req.params.id);
    if (!ad) return res.status(404).json({ message: "Ad not found" });

    if (String(ad.postedBy) !== req.user.userId) {
      return res.status(403).json({ message: "Not authorised" });
    }

    const newPaused = !ad.isPaused;
    await Ad.findByIdAndUpdate(req.params.id, {
      isPaused: newPaused,
      isActive: !newPaused,
    });

    res.status(200).json({
      message: newPaused ? "Ad paused" : "Ad reactivated",
      isPaused: newPaused,
    });

    bustFeedCache(ad.location?.country || "Ghana").catch(() => {});
  } catch (error) {
    res.status(500).json({ message: "Failed to toggle ad status" });
  }
};

// ── RECORD CONTACT CLICK ───────────────────────────────────────────────────
// POST /ads/:id/contact-click
// Called when a buyer taps phone or WhatsApp. Feeds trendScore, so it is
// both an analytics counter and a ranking signal.
export const recordContactClick = async (req, res) => {
  try {
    await Ad.findByIdAndUpdate(req.params.id, { $inc: { contactClicks: 1 } });
    res.status(200).json({ message: "Recorded" });
  } catch {
    res.status(500).json({ message: "Failed to record" });
  }
};

// ── GET MY ADS (vendor dashboard) ─────────────────────────────────────────
// GET /ads/my
export const getMyAds = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { status = "all", page = 1, limit = 20 } = req.query;

    const filter = { postedBy: userId };

    if (status === "active") {
      filter.isActive = true;
      filter.isSold = false;
      filter.isPaused = false;
    }
    if (status === "paused") {
      filter.isPaused = true;
    }
    if (status === "sold") {
      filter.isSold = true;
    }
    if (status === "expired") {
      filter.isActive = false;
      filter.isSold = false;
      filter.expiresAt = { $lt: new Date() };
    }
    if (status === "pending") {
      filter["moderation.status"] = "pending";
    }

    const lim = Math.min(Math.max(Number.parseInt(limit, 10) || 20, 1), 100);
    const pageNo = Math.max(Number.parseInt(page, 10) || 1, 1);
    const skip = (pageNo - 1) * lim;
    const total = await Ad.countDocuments(filter);

    const ads = await Ad.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(lim)
      .lean();

    const now = new Date();

    // Summary stats — includes expiredCount and expiringSoonCount for dashboard badges
    const [
      activeCount,
      soldCount,
      pausedCount,
      expiredCount,
      expiringSoonCount,
      engagement,
    ] = await Promise.all([
      Ad.countDocuments({
        postedBy: userId,
        isActive: true,
        isSold: false,
        isPaused: false,
        $or: [{ expiresAt: { $gt: now } }, { expiresAt: null }],
      }),
      Ad.countDocuments({ postedBy: userId, isSold: true }),
      Ad.countDocuments({ postedBy: userId, isPaused: true }),
      // Expired: isActive but expiresAt in the past
      Ad.countDocuments({
        postedBy: userId,
        isActive: true,
        isSold: false,
        expiresAt: { $lte: now },
      }),
      // Expiring in ≤3 days
      Ad.countDocuments({
        postedBy: userId,
        isActive: true,
        isSold: false,
        expiresAt: { $gt: now, $lte: new Date(now.getTime() + 3 * 86400000) },
      }),
      // Views, contact clicks and search hits in one pass
      Ad.aggregate([
        { $match: { postedBy: new mongoose.Types.ObjectId(userId) } },
        {
          $group: {
            _id: null,
            totalViews: { $sum: { $ifNull: ["$views", 0] } },
            totalContactClicks: { $sum: { $ifNull: ["$contactClicks", 0] } },
            totalSearchHits: { $sum: { $ifNull: ["$searchHits", 0] } },
          },
        },
      ]).then((r) => r[0] ?? {}),
    ]);

    res.status(200).json({
      ads: ads.map(serializeAd),
      meta: {
        total,
        page: pageNo,
        limit: lim,
        totalPages: Math.ceil(total / lim),
      },
      stats: {
        activeCount,
        soldCount,
        pausedCount,
        expiredCount,
        expiringSoonCount,
        totalViews: engagement.totalViews ?? 0,
        totalContactClicks: engagement.totalContactClicks ?? 0,
        // How often this vendor's listings turned up in someone's search
        totalSearchHits: engagement.totalSearchHits ?? 0,
      },
    });
  } catch (error) {
    logError("getMyAds", error);
    res.status(500).json({ message: "Failed to fetch your ads" });
  }
};

// ── ADMIN: MODERATE AD ─────────────────────────────────────────────────────
// PATCH /ads/:id/moderate  (admin only)
export const moderateAd = async (req, res) => {
  try {
    if (req.user.role !== "admin") {
      return res.status(403).json({ message: "Admin access required" });
    }

    const { status, rejectReason } = req.body;

    if (!["approved", "rejected", "flagged"].includes(status)) {
      return res.status(400).json({ message: "Invalid moderation status" });
    }

    const ad = await Ad.findByIdAndUpdate(
      req.params.id,
      {
        "moderation.status": status,
        "moderation.reviewedBy": req.user.userId,
        "moderation.reviewedAt": new Date(),
        "moderation.rejectReason": rejectReason ?? null,
        // Auto-activate on approval, deactivate on rejection
        isActive: status === "approved",
      },
      { new: true },
    );

    if (!ad) return res.status(404).json({ message: "Ad not found" });

    // Notify the ad owner
    const notifType =
      status === "approved"
        ? "ad_approved"
        : status === "rejected"
          ? "ad_rejected"
          : "ad_flagged";

    const notifMessages = {
      approved: `Your ad "${ad.title.slice(0, 50)}" is now live!`,
      rejected: `Your ad "${ad.title.slice(0, 50)}" was not approved. ${rejectReason ? `Reason: ${rejectReason}` : ""}`,
      flagged: `Your ad "${ad.title.slice(0, 50)}" has been flagged for review.`,
    };

    await Notification.findOneAndUpdate(
      { dedupeKey: `moderation-${ad._id}-${status}` },
      {
        user: ad.postedBy,
        type: notifType,
        title:
          status === "approved"
            ? "Ad approved"
            : status === "rejected"
              ? "Ad not approved"
              : "Ad flagged",
        message: notifMessages[status],
        actionUrl: `/ads/${ad._id}`,
        actionLabel: "View ad",
        dedupeKey: `moderation-${ad._id}-${status}`,
      },
      { upsert: true },
    );

    res.status(200).json({ message: `Ad ${status}`, ad: serializeAd(ad) });

    bustFeedCache(ad.location?.country || "Ghana").catch(() => {});
  } catch (error) {
    console.error("moderateAd error:", error);
    res.status(500).json({ message: "Failed to moderate ad" });
  }
};




// ── SEARCH SUGGESTIONS (autocomplete) ─────────────────────────────────────
// GET /ads/suggestions?q=toyota
export const getSearchSuggestions = async (req, res) => {
  try {
    const { q, country } = req.query;
    if (!q || String(q).length < 2)
      return res.status(200).json({ suggestions: [] });

    const filter = {
      isActive: true,
      "moderation.status": "approved",
      title: { $regex: escapeRegex(q), $options: "i" },
    };
    if (country) filter["location.country"] = country;

    const ads = await Ad.find(filter)
      .limit(8)
      .select("title category.main slug")
      .lean();

    res.status(200).json({
      suggestions: ads.map((a) => ({
        label: a.title,
        category: a.category?.main,
        slug: a.slug,
      })),
    });
  } catch (error) {
    res.status(500).json({ message: "Failed to fetch suggestions" });
  }
};




export const requestCallback = async (req, res) => {
  try {
    const name = clean(req.body.name, 120);
    const phone = clean(req.body.phone, 40);
    const message = clean(req.body.message, 500);

    if (!name || name.length < 2) {
      return res.status(400).json({ message: "Please give your name." });
    }
    const phoneE164 = normalizePhone(phone);
    if (!phoneE164) {
      return res.status(400).json({ message: "Enter a valid phone number, e.g. 024 123 4567 or +234 803 123 4567." });
    }

    const ad = await Ad.findById(req.params.id)
      .populate("postedBy", "username storeName email phone")
      .lean();

    if (!ad) {
      return res
        .status(404)
        .json({ message: "That listing no longer exists." });
    }

    if (ad.isSold || ad.isPaused || ad.isActive === false) {
      return res.status(409).json({
        message:
          "This listing isn't active, so the seller won't see a request.",
        code: "LISTING_INACTIVE",
      });
    }

    const vendorId = ad.postedBy?._id;
    if (!vendorId) {
      return res
        .status(400)
        .json({ message: "This listing has no seller attached." });
    }

    // Asking to be called about your own listing is a mistake, not a lead
    if (req.user?.userId && String(vendorId) === String(req.user.userId)) {
      return res.status(400).json({ message: "That's your own listing." });
    }

    // Three an hour is plenty for a real person, and stops a listing
    // being buried under someone's bad afternoon
    const recent = await CallbackRequest.countDocuments({
      ad: ad._id,
      phone: phoneE164,
      createdAt: { $gt: new Date(Date.now() - 3_600_000) },
    });
    if (recent >= 3) {
      return res.status(429).json({
        message:
          "You've already asked for a call on this listing. Give them a little time.",
      });
    }

    const request = await CallbackRequest.create({
      ad: ad._id,
      vendor: vendorId,
      requestedBy: req.user?.userId,
      name,
      phone: phoneE164,
      message,
      adTitle: ad.title,
      ip: req.clientIp ?? req.ip,
    });

    res.status(201).json({
      message: "The seller has your number and will call you back.",
      reference: String(request._id).slice(-6).toUpperCase(),
    });

    // ── Everything below is non-blocking ─────────────────────────────

    // The number is the point, so it goes in the message itself rather
    // than behind a tap
    notify({
      userId: vendorId,
      type: "new_message",
      title: "Someone wants a call back",
      message: `${name} asked you to call about "${ad.title}". ${phoneE164}`,
      actionUrl: `/vendor/callbacks`,
      actionLabel: "See the request",
      dedupeKey: `callback-${request._id}`,
      push: true,
    }).catch((e) => console.error("[callback] notify:", e.message));

    if (ad.postedBy?.email) {
      sendAdminDirectEmail({
        to: ad.postedBy.email,
        name: ad.postedBy.storeName ?? ad.postedBy.username,
        subject: `Call back request — ${ad.title}`,
        message:
          `${name} would like you to call them about your listing "${ad.title}".\n\n` +
          `Phone: ${phoneE164}\n` +
          (message ? `\nThey said: ${message}\n` : "") +
          `\nCall them back soon — buyers who ask for a call are usually ready to buy.`,
      }).catch((e) => console.error("[callback] email:", e.message));
    }
  } catch (err) {
    console.error("[requestCallback]", err);
    res.status(500).json({ message: "Couldn't send that request." });
  }
};



// ═══════════════════════════════════════════════════════════════════════
// GET /ads/callbacks/mine   — the vendor's own requests
// ═══════════════════════════════════════════════════════════════════════
export const getMyCallbacks = async (req, res) => {
  try {
    const { status, page = 1, limit = 30 } = req.query;

    const filter = { vendor: req.user.userId };
    if (status && status !== "all") filter.status = status;

    const [total, items, newCount] = await Promise.all([
      CallbackRequest.countDocuments(filter),
      CallbackRequest.find(filter)
        .sort({ createdAt: -1 })
        .skip((Math.max(Number.parseInt(page, 10) || 1, 1) - 1) * Math.min(Math.max(Number.parseInt(limit, 10) || 30, 1), 100))
        .limit(Math.min(Math.max(Number.parseInt(limit, 10) || 30, 1), 100))
        .populate("ad", "title slug images coverImage price")
        .lean(),
      CallbackRequest.countDocuments({
        vendor: req.user.userId,
        status: "new",
      }),
    ]);

    res.status(200).json({
      callbacks: items,
      newCount,
      meta: { total, page: Number(page), limit: Number(limit) },
    });
  } catch (err) {
    console.error("[getMyCallbacks]", err);
    res.status(500).json({ message: "Couldn't load your call back requests" });
  }
};

// ═══════════════════════════════════════════════════════════════════════
// PATCH /ads/callbacks/:id   — mark called, or note the outcome
// ═══════════════════════════════════════════════════════════════════════
export const updateCallback = async (req, res) => {
  try {
    const { status, note } = req.body;
    const valid = ["new", "called", "no_answer", "closed"];
    if (status && !valid.includes(status)) {
      return res.status(400).json({ message: "Invalid status" });
    }

    const request = await CallbackRequest.findOne({
      _id: req.params.id,
      vendor: req.user.userId,
    });
    if (!request) return res.status(404).json({ message: "Not found" });

    if (status) {
      request.status = status;
      if (status === "called" && !request.calledAt) {
        request.calledAt = new Date();
      }
    }
    if (note !== undefined) request.vendorNote = clean(note, 500);

    await request.save();
    res.status(200).json({ callback: request });
  } catch (err) {
    console.error("[updateCallback]", err);
    res.status(500).json({ message: "Couldn't update that request" });
  }
};
