// controllers/adminHostController.js
//
// Admin onboarding for SmileStays: our team signs up a host (a hotel,
// guest house or short-let owner) and lists their places for them.
//
//   GET    /admin/hosts                       ?search=&page=
//   POST   /admin/hosts                       create (or upgrade) the host account
//   GET    /admin/hosts/:id                   host + their stays
//   POST   /admin/hosts/:id/invite            (re)send the "set your password" email
//   POST   /admin/hosts/:id/stays             list a place for them
//   PATCH  /admin/hosts/:id/stays/:adId       edit / pause it
//
// How it fits:
//   · The host gets a normal vendor account. No password is ever set by an
//     admin: the account gets an unguessable random one, and the host
//     receives a one-time 7-day link to choose their own (the same
//     mechanism as "forgot password"), so admins never know it.
//   · Listings are ordinary SmileStays ads owned by the host, so bookings,
//     escrow, payouts and chat all work exactly as for self-listed hosts.
//     Plan listing limits don't apply to admin-created stays.
//   · Every action is written to the admin audit log.

import { resolveClientIP } from "../lib/resolveIP.js";
import crypto from "crypto";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import User from "../models/user.js";
import Ad from "../models/adModel.js";
import AdminAudit from "../models/adminAuditModel.js";
import { normalizePhone } from "../lib/phone.js";
import { escapeRegex } from "../lib/sanitize.js";
import { sendHostInviteEmail } from "../lib/emailService.js";
import { bustFeedCache } from "../lib/redis.js";
import { cleanImages, serializeAd } from "./adController.js";

const isId = (v) => mongoose.isValidObjectId(v) && /^[a-f0-9]{24}$/i.test(String(v));
const t = (v, max) => (typeof v === "string" ? v.replace(/<[^>]*>/g, "").replace(/[<>]/g, "").trim().slice(0, max) : "");
const SITE = () => (process.env.FRONTEND_URL || process.env.CLIENT_URL || "https://www.smilebabahub.com").replace(/\/+$/, "");
const INVITE_DAYS = 7;

/** SmileStays types — the same ids as the website's posting form. */
const STAY_TYPES = new Set(["hotel", "short-stay", "studio", "serviced", "guest-house", "villa", "lodge", "hostel"]);

async function audit(req, action, target, reason, meta = {}) {
  await AdminAudit.create({
    admin: req.user.userId,
    action,
    target: target._id,
    targetEmail: target.email ?? "",
    reason,
    meta,
    ip: String(resolveClientIP(req) ?? "").slice(0, 64),
  }).catch((e) => console.error("[hosts] audit:", e.message));
}

/** One-time "choose your password" link, valid 7 days. Stores only the hash. */
async function issueInvite(user) {
  const token = crypto.randomBytes(32).toString("hex");
  await User.updateOne(
    { _id: user._id },
    {
      $set: {
        passwordResetToken: crypto.createHash("sha256").update(token).digest("hex"),
        passwordResetExpires: Date.now() + INVITE_DAYS * 86400_000,
      },
    },
  );
  return `${SITE()}/auth/reset-password?token=${token}&welcome=host`;
}

function shapeHost(u, counts = {}) {
  return {
    _id: String(u._id),
    name: u.username,
    email: u.email,
    phone: u.phone ?? null,
    whatsapp: u.whatsapp ?? null,
    storeName: u.storeName ?? null,
    country: u.country ?? null,
    city: u.city ?? null,
    onboardedAt: u.hostOnboarding?.at ?? null,
    invitedAt: u.hostOnboarding?.invitedAt ?? null,
    hasLoggedIn: Array.isArray(u.loginHistory) ? u.loginHistory.length > 0 : undefined,
    payout: u.momoDetails?.number
      ? { method: "momo", network: u.momoDetails.network, number: u.momoDetails.number, accountName: u.momoDetails.accountName }
      : u.bankDetails?.accountNo
        ? { method: "bank", bankName: u.bankDetails.bankName, accountNo: u.bankDetails.accountNo, accountName: u.bankDetails.accountName }
        : null,
    stays: counts.stays ?? 0,
    activeStays: counts.active ?? 0,
    isSuspended: !!u.isSuspended,
  };
}

// ── GET /admin/hosts ──────────────────────────────────────────────────────
export const listHosts = async (req, res) => {
  try {
    const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
    const limit = 20;
    const search = t(req.query.search, 60);

    // Anyone onboarded by the team, plus anyone with at least one stay listed
    const hostIds = await Ad.distinct("postedBy", { "category.main": { $in: ["apartments", "properties"] } });
    const filter = { $or: [{ "hostOnboarding.at": { $ne: null } }, { _id: { $in: hostIds } }], isDeleted: { $ne: true } };
    if (search) {
      const rx = { $regex: escapeRegex(search), $options: "i" };
      filter.$and = [{ $or: [{ username: rx }, { email: rx }, { storeName: rx }, { phone: rx }] }];
    }

    const [users, total] = await Promise.all([
      User.find(filter)
        .sort({ "hostOnboarding.at": -1, createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .select("username email phone whatsapp storeName country city hostOnboarding momoDetails bankDetails isSuspended createdAt")
        .lean(),
      User.countDocuments(filter),
    ]);

    const counts = await Ad.aggregate([
      { $match: { postedBy: { $in: users.map((u) => u._id) }, "category.main": { $in: ["apartments", "properties"] } } },
      { $group: { _id: "$postedBy", stays: { $sum: 1 }, active: { $sum: { $cond: [{ $and: ["$isActive", { $not: ["$isPaused"] }] }, 1, 0] } } } },
    ]);
    const byId = Object.fromEntries(counts.map((c) => [String(c._id), c]));

    res.json({
      hosts: users.map((u) => shapeHost(u, byId[String(u._id)])),
      meta: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error("[hosts] list:", err.message);
    res.status(500).json({ message: "Couldn't load hosts." });
  }
};

// ── POST /admin/hosts ─────────────────────────────────────────────────────
export const createHost = async (req, res) => {
  try {
    const b = req.body ?? {};
    const name = t(b.name, 80);
    const email = t(b.email, 120).toLowerCase();
    const country = ["Ghana", "Nigeria"].includes(b.country) ? b.country : null;
    const phone = normalizePhone(b.phone, country ?? undefined);
    const whatsapp = b.whatsapp ? normalizePhone(b.whatsapp, country ?? undefined) : null;

    if (name.length < 2) return res.status(400).json({ message: "Enter the host's name." });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return res.status(400).json({ message: "Enter a valid email — the host's set-password link goes there." });
    if (!country) return res.status(400).json({ message: "Choose Ghana or Nigeria." });
    if (!phone) return res.status(400).json({ message: "Enter a valid phone number, e.g. 024 123 4567." });
    if (b.whatsapp && !whatsapp) return res.status(400).json({ message: "Enter a valid WhatsApp number, or leave it empty." });

    // Payout details (optional now, needed before the first payout)
    let momoDetails, bankDetails;
    if (b.payout?.method === "momo") {
      const num = normalizePhone(b.payout.number, country);
      if (!num) return res.status(400).json({ message: "Enter a valid Mobile Money number." });
      momoDetails = { network: t(b.payout.network, 30), number: num, accountName: t(b.payout.accountName, 80) || name };
    } else if (b.payout?.method === "bank") {
      const acct = String(b.payout.accountNo ?? "").replace(/[\s-]/g, "");
      if (!/^\d{6,20}$/.test(acct)) return res.status(400).json({ message: "Enter a valid bank account number." });
      bankDetails = { bankName: t(b.payout.bankName, 60), accountNo: acct, accountName: t(b.payout.accountName, 80) || name, branch: t(b.payout.branch, 60) };
    }

    const storeName = t(b.storeName, 80) || null;
    const onboarding = { at: new Date(), by: req.user.userId, note: t(b.note, 300) };

    let user = await User.findOne({ email });
    let created = false;
    if (user) {
      if (user.role === "admin") return res.status(400).json({ message: "That email belongs to an admin account." });
      if (user.isDeleted || user.isSuspended) return res.status(400).json({ message: "That account is suspended or removed." });
      if (!b.useExisting) {
        return res.status(409).json({
          message: `An account with this email already exists (${user.username}). Tick "Use the existing account" to make it a host.`,
          code: "EXISTS",
          existing: { _id: String(user._id), name: user.username },
        });
      }
      await User.updateOne(
        { _id: user._id },
        {
          $set: {
            role: "vendor",
            ...(storeName ? { storeName } : {}),
            ...(user.phone ? {} : { phone }),
            ...(whatsapp ? { whatsapp } : {}),
            ...(momoDetails ? { momoDetails } : {}),
            ...(bankDetails ? { bankDetails } : {}),
            hostOnboarding: onboarding,
          },
        },
      );
    } else {
      // Random password nobody knows; the host sets their own via the invite
      const randomPassword = await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 10);
      user = await User.create({
        username: name,
        email,
        password: randomPassword,
        phone,
        whatsapp: whatsapp ?? undefined,
        role: "vendor",
        authProvider: "local",
        country,
        currency: country === "Nigeria" ? "NGN" : "GHS",
        countryLocked: true,
        city: t(b.city, 60) || undefined,
        storeName: storeName ?? undefined,
        momoDetails,
        bankDetails,
        hostOnboarding: onboarding,
      });
      created = true;
    }

    await audit(req, "onboard_host", user, created ? "Created host account" : "Made existing account a host", { storeName });

    let invited = false;
    if (b.sendInvite !== false) {
      const url = await issueInvite(user);
      const r = await sendHostInviteEmail({ email, name, setPasswordUrl: url, days: INVITE_DAYS });
      invited = r?.ok !== false;
      await User.updateOne({ _id: user._id }, { $set: { "hostOnboarding.invitedAt": new Date() } });
    }

    const fresh = await User.findById(user._id).lean();
    res.status(created ? 201 : 200).json({
      message: created ? `${name} is set up as a host.` : `${user.username} is now a host.`,
      invited,
      host: shapeHost(fresh),
    });
  } catch (err) {
    if (err?.code === 11000) return res.status(409).json({ message: "That email is already registered." });
    console.error("[hosts] create:", err.message);
    res.status(500).json({ message: "Couldn't set up this host." });
  }
};

// ── GET /admin/hosts/:id ──────────────────────────────────────────────────
export const getHost = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ message: "Invalid id" });
    const u = await User.findById(req.params.id)
      .select("username email phone whatsapp storeName country city hostOnboarding momoDetails bankDetails isSuspended loginHistory")
      .lean();
    if (!u) return res.status(404).json({ message: "Host not found" });
    const stays = await Ad.find({ postedBy: u._id, "category.main": { $in: ["apartments", "properties"] } })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    res.json({
      host: shapeHost(u, { stays: stays.length, active: stays.filter((s) => s.isActive && !s.isPaused).length }),
      stays: stays.map(serializeAd),
    });
  } catch (err) {
    console.error("[hosts] get:", err.message);
    res.status(500).json({ message: "Couldn't load this host." });
  }
};

// ── POST /admin/hosts/:id/invite ──────────────────────────────────────────
export const resendInvite = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ message: "Invalid id" });
    const u = await User.findById(req.params.id).select("username email role isSuspended isDeleted");
    if (!u || u.isDeleted) return res.status(404).json({ message: "Host not found" });
    if (u.role === "admin") return res.status(400).json({ message: "That's an admin account." });
    const listings = await Ad.countDocuments({ postedBy: u._id, "category.main": "apartments" });
    const url = await issueInvite(u);
    const r = await sendHostInviteEmail({ email: u.email, name: u.username, setPasswordUrl: url, listings, days: INVITE_DAYS });
    await User.updateOne({ _id: u._id }, { $set: { "hostOnboarding.invitedAt": new Date() } });
    await audit(req, "host_invite", u, "Sent set-password link");
    if (r?.ok === false) return res.status(502).json({ message: "The email couldn't be sent. Check the email settings on Render." });
    res.json({ message: `Set-password link sent to ${u.email}.` });
  } catch (err) {
    console.error("[hosts] invite:", err.message);
    res.status(500).json({ message: "Couldn't send the invite." });
  }
};

// ── Shared: read a stay from the request ──────────────────────────────────
function readStay(b, host, { partial = false } = {}) {
  const out = {};
  const country = host.country === "Nigeria" ? "Nigeria" : "Ghana";

  if (!partial || b.title !== undefined) {
    const title = t(b.title, 120);
    if (title.length < 5) return { error: "Give the place a title (at least 5 characters)." };
    out.title = title;
  }
  if (!partial || b.description !== undefined) out.description = t(b.description, 5000);
  if (!partial || b.type !== undefined) {
    if (!STAY_TYPES.has(b.type)) return { error: "Choose the type of place (hotel, short stay, guest house…)." };
    out["category"] = { main: "apartments", sub: b.type, path: `apartments > ${b.type}` };
  }
  if (!partial || b.pricePerNight !== undefined) {
    const amount = Number(b.pricePerNight);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1e8) return { error: "Enter the price per night." };
    out.price = { amount: Math.round(amount * 100) / 100, currency: country === "Nigeria" ? "NGN" : "GHS" };
  }
  if (!partial || b.images !== undefined) {
    const images = cleanImages(b.images);
    if (!images.length) return { error: "Add at least one photo." };
    if (!images.some((i) => i.isCover)) images[0].isCover = true;
    out.images = images;
  }
  if (!partial || b.location !== undefined) {
    const region = t(b.location?.region, 60);
    if (!region) return { error: "Choose the region." };
    out.location = {
      country,
      countryCode: country === "Nigeria" ? "NG" : "GH",
      region,
      city: t(b.location?.city, 60) || undefined,
      address: t(b.location?.address, 160) || undefined,
    };
  }
  const attrs = [];
  for (const [key, max] of [["bedrooms", 50], ["bathrooms", 50], ["maxGuests", 200]]) {
    if (b[key] === undefined || b[key] === "") continue;
    const n = Number.parseInt(b[key], 10);
    if (!Number.isFinite(n) || n < 0 || n > max) return { error: `Check the number of ${key === "maxGuests" ? "guests" : key}.` };
    attrs.push({ key, value: n });
    // Booking enforces the top-level field (bookingController.priceStay)
    if (key === "maxGuests" && n >= 1) out.maxGuests = n;
  }
  if (attrs.length) out.attributes = attrs;
  if (b.amenities !== undefined) {
    out.tags = (Array.isArray(b.amenities) ? b.amenities : String(b.amenities).split(","))
      .map((a) => t(String(a), 40))
      .filter(Boolean)
      .slice(0, 20);
  }
  if (b.isPaused !== undefined) out.isPaused = !!b.isPaused;
  return { value: out };
}

// ── POST /admin/hosts/:id/stays ───────────────────────────────────────────
export const createStayForHost = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ message: "Invalid id" });
    const host = await User.findById(req.params.id).select("username email phone whatsapp country role isSuspended isDeleted");
    if (!host || host.isDeleted) return res.status(404).json({ message: "Host not found" });
    if (host.isSuspended) return res.status(400).json({ message: "This host is suspended." });
    if (!host.phone) return res.status(400).json({ message: "Add the host's phone number first." });

    const r = readStay(req.body ?? {}, host);
    if (r.error) return res.status(400).json({ message: r.error });

    if (host.role === "guest") await User.updateOne({ _id: host._id }, { $set: { role: "vendor" } });

    const expiresAt = new Date(Date.now() + 365 * 86400_000); // admin-listed stays: a year
    const ad = await Ad.create({
      ...r.value,
      contact: { name: host.username, phone: host.phone, whatsapp: host.whatsapp ?? null, showPhone: false },
      negotiable: "no",
      condition: "not_applicable",
      delivery: { available: false, option: "pickup_only" },
      subscription: { plan: "standard", planPriority: 1, package: "Listed by SmileBaba", startedAt: new Date(), expiresAt, listingDays: 365 },
      moderation: { status: "approved", reviewedBy: req.user.userId, reviewedAt: new Date() },
      isActive: true,
      postedBy: host._id,
      createdByAdmin: req.user.userId,
      expiresAt,
    });

    await audit(req, "host_listing", host, `Listed "${ad.title}"`, { adId: String(ad._id) });
    bustFeedCache(ad.location.country).catch(() => {});
    res.status(201).json({ message: "Listed. It's live on SmileStays now.", stay: serializeAd(ad) });
  } catch (err) {
    console.error("[hosts] create stay:", err.message);
    res.status(500).json({ message: "Couldn't create this listing." });
  }
};

// ── PATCH /admin/hosts/:id/stays/:adId ────────────────────────────────────
export const updateStayForHost = async (req, res) => {
  try {
    if (!isId(req.params.id) || !isId(req.params.adId)) return res.status(400).json({ message: "Invalid id" });
    const host = await User.findById(req.params.id).select("country email username");
    if (!host) return res.status(404).json({ message: "Host not found" });
    const ad = await Ad.findOne({ _id: req.params.adId, postedBy: host._id });
    if (!ad) return res.status(404).json({ message: "Listing not found for this host." });

    const r = readStay(req.body ?? {}, host, { partial: true });
    if (r.error) return res.status(400).json({ message: r.error });
    Object.assign(ad, r.value);
    await ad.save();

    await audit(req, "host_listing", host, `Edited "${ad.title}"`, { adId: String(ad._id), fields: Object.keys(r.value) });
    bustFeedCache(ad.location?.country || "Ghana").catch(() => {});
    res.json({ message: "Saved.", stay: serializeAd(ad) });
  } catch (err) {
    console.error("[hosts] update stay:", err.message);
    res.status(500).json({ message: "Couldn't save this listing." });
  }
};
