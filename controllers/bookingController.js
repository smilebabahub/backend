// controllers/bookingController.js
//
// Stays — the apartments vertical.
//
//   getMyBookings        — guest's bookings
//   getVendorBookings    — host's received bookings
//   getSingleBooking     — one booking with its journey
//   getAvailability      — booked date ranges, for the calendar
//   createBooking        — server prices it and holds the dates
//   initBookingPayment   — Flutterwave link
//   verifyBookingPayment — app calls this when the browser closes
//   bookingWebhook       — Flutterwave's confirmation
//   updateBookingStatus  — host confirms / checks in / checks out / cancels
//   confirmCheckIn       — guest releases escrow
//   cancelBooking        — guest cancels, refund per policy
//
// WHAT CHANGED FROM THE PREVIOUS VERSION
//   · totalPrice is computed here from the ad's nightly rate. The client
//     may still send one — it's ignored. Previously anyone could book a
//     ₵2,000/night place for ₵1.
//   · Dates are checked against existing bookings, so two guests can't
//     hold the same nights.
//   · The 10% commission is taken, and payment runs through escrow like
//     orders do: the host is paid after the guest confirms check-in.
//
// Every route, field name and response shape the site already uses is
// unchanged — the new fields are additive.
//
// models/bookingModel.js — add:
//   nights:        Number,
//   nightlyRate:   Number,
//   commissionRate:   { type: Number, default: 0.05 },
//   commissionAmount: Number,
//   vendorPayout:     Number,
//   escrowStatus:  { type: String, enum: ["held","released","refunded","disputed","n/a"], default: "held" },
//   flwTxRef: String,
//   flwTxId:  String,
//   paidAt:   Date,
//   checkedInAt: Date,
//   cancelledAt: Date,
//   cancelledBy: String,
//   refundPolicy: { type: { type: String }, window: Number },
//   timeline: [{ status: String, label: String, note: String, actor: String, at: Date }],
//
// status enum — add "paid" and "refunded" to the existing list.
// index — bookingSchema.index({ ad: 1, checkIn: 1, checkOut: 1 });

import Booking from "../models/bookingModel.js";
import Ad from "../models/adModel.js";
import User from "../models/user.js";
import VendorLedger from "../models/vendorLedger.js";
import { sendSMS } from "../lib/smsService.js";
import mongoose from "mongoose";
import {
  initializeGatewayPayment,
  verifyGatewayPayment,
  verifyWebhookSignature,
  paymentMatches,
  createRefund,
} from "../lib/paymentGateway.js";
import { notify } from "../lib/notify.js";

// SmileStays = short stays and hotels. "properties" is an old name kept for
// rows created before the rename.
const STAY_CATEGORIES = new Set(["apartments", "properties", "hotels", "stays"]);

// SmileStays earns 10% of each paid booking (lib/listingRules.js)
import { RATES } from "../lib/listingRules.js";
const COMMISSION_RATE = RATES.stays;
const money = (n) => Math.round(Number(n || 0) * 100) / 100;
const sym = (c) => (c === "NGN" ? "₦" : "₵");

/** Statuses that actually hold a date range against a property. */
const HOLDING = ["pending", "paid", "confirmed", "checked_in"];
const PAID_HOLDING = ["paid", "confirmed", "checked_in"];

/**
 * How long an unpaid booking keeps its dates. Short on purpose: a guest
 * who starts booking and never pays must not lock the host's calendar.
 * After this the nights are free for anyone, and the cron below marks
 * the request "expired" within 5 minutes.
 */
const HOLD_MS = 15 * 60 * 1000;

/**
 * Mongo filter for "this booking is currently holding its dates":
 * anything paid, or pending with a live hold. Pending bookings created
 * before holdUntil existed fall back to createdAt + 30 min.
 */
function holdingClause(now = new Date()) {
  return {
    $or: [
      { status: { $in: PAID_HOLDING } },
      { status: "pending", holdUntil: { $gt: now } },
      {
        status: "pending",
        holdUntil: null,
        createdAt: { $gt: new Date(now.getTime() - HOLD_MS) },
      },
    ],
  };
}

/** Every tx_ref we've ever issued for this booking starts with this. */
const stayRefPrefix = (bookingId) => `smilebaba-stay-${bookingId}-`;

const isObjectId = (v) => mongoose.Types.ObjectId.isValid(String(v ?? ""));

// ═══════════════════════════════════════════════════════════════════════
// DATE HELPERS
// ═══════════════════════════════════════════════════════════════════════

function startOfDay(d) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

function countNights(checkIn, checkOut) {
  return Math.max(
    0,
    Math.round((startOfDay(checkOut) - startOfDay(checkIn)) / 86400000),
  );
}

const fmtDate = (d) =>
  new Date(d).toLocaleDateString("en-GH", { day: "numeric", month: "short" });

// ═══════════════════════════════════════════════════════════════════════
// PRICING — the only place a stay's total is decided
// ═══════════════════════════════════════════════════════════════════════

/**
 * Validate the dates and price the stay from the ad's own nightly rate.
 * Throws with a `code` so the caller can return something specific.
 */
function priceStay({ ad, checkIn, checkOut, guests = 1 }) {
  const nightlyRate = money(ad?.price?.amount ?? ad?.price);
  if (!(nightlyRate > 0)) {
    throw coded("This place doesn't have a nightly rate set.", "NO_PRICE");
  }

  const inD = startOfDay(checkIn);
  const outD = startOfDay(checkOut);
  const today = startOfDay(new Date());

  if (isNaN(inD.getTime()) || isNaN(outD.getTime())) {
    throw coded("Choose your check-in and check-out dates.", "INVALID_DATES");
  }
  if (inD < today) {
    throw coded("Check-in can't be in the past.", "PAST_DATE");
  }
  if (outD <= inD) {
    throw coded("Check-out has to be after check-in.", "INVALID_RANGE");
  }

  const nights = countNights(inD, outD);
  if (nights > 365) {
    throw coded(
      "For stays over a year, message the host to arrange it directly.",
      "TOO_LONG",
    );
  }

  const maxGuests = Number(
    ad?.maxGuests ?? attrNumber(ad, "maxGuests") ?? attrNumber(ad, "max guests") ?? attrNumber(ad, "guests") ?? 0,
  );
  const g = Math.max(1, parseInt(guests, 10) || 1);
  if (maxGuests > 0 && g > maxGuests) {
    throw coded(
      `This place sleeps ${maxGuests} guest${maxGuests === 1 ? "" : "s"}.`,
      "TOO_MANY_GUESTS",
    );
  }

  const minNights = Number(
    ad?.minNights ?? attrNumber(ad, "minimum nights") ?? 0,
  );
  if (minNights > 0 && nights < minNights) {
    throw coded(
      `This place has a ${minNights}-night minimum.`,
      "BELOW_MIN_NIGHTS",
    );
  }

  const subtotal = money(nightlyRate * nights);

  return {
    checkIn: inD,
    checkOut: outD,
    nights,
    guests: g,
    nightlyRate,
    subtotal,
    commissionAmount: money(subtotal * COMMISSION_RATE),
    vendorPayout: money(subtotal - subtotal * COMMISSION_RATE),
  };
}

/**
 * Is the property free for these dates?
 *
 * Two stays clash when one starts before the other ends and ends after the
 * other starts. Equal boundaries don't clash — one guest checking out on
 * the 5th and another checking in on the 5th is fine.
 */
async function checkAvailability({ adId, checkIn, checkOut, excludeId, paidOnly = false }) {
  const filter = {
    ad: adId,
    ...(paidOnly ? { status: { $in: PAID_HOLDING } } : holdingClause()),
    checkIn: { $lt: startOfDay(checkOut) },
    checkOut: { $gt: startOfDay(checkIn) },
  };
  if (excludeId) filter._id = { $ne: excludeId };

  const clash = await Booking.findOne(filter).select("checkIn checkOut").lean();

  return {
    available: !clash,
    conflictsWith: clash
      ? { checkIn: clash.checkIn, checkOut: clash.checkOut }
      : null,
  };
}

// ═══════════════════════════════════════════════════════════════════════
// TIMELINE
// ═══════════════════════════════════════════════════════════════════════

const EVENTS = {
  placed: { label: "Booking requested", note: "Waiting for payment." },
  paid: {
    label: "Payment received",
    note: "We're holding your payment until you check in.",
  },
  confirmed: { label: "Host confirmed", note: "Your stay is booked." },
  checked_in: { label: "Checked in", note: "Enjoy your stay." },
  checked_out: {
    label: "Checked out",
    note: "Thanks for staying with SmileBaba.",
  },
  cancelled: { label: "Cancelled", note: "This booking was cancelled." },
  refunded: { label: "Refunded", note: "Your money is on its way back." },
};

function addEvent(booking, event, { actor = "system", note } = {}) {
  const copy = EVENTS[event] ?? { label: event };
  booking.timeline = booking.timeline ?? [];

  const last = booking.timeline[booking.timeline.length - 1];
  if (
    last &&
    last.status === event &&
    Date.now() - new Date(last.at).getTime() < 60_000
  ) {
    return; // duplicate guard
  }

  booking.timeline.push({
    status: event,
    label: copy.label,
    note: note ?? copy.note,
    actor,
    at: new Date(),
  });
}

function buildJourney(booking) {
  const done = new Map((booking.timeline ?? []).map((t) => [t.status, t]));

  if (["cancelled", "refunded"].includes(booking.status)) {
    return (booking.timeline ?? []).map((t) => ({
      key: t.status,
      label: t.label,
      note: t.note,
      at: t.at,
      state: "done",
    }));
  }

  const steps = ["placed", "paid", "confirmed", "checked_in", "checked_out"];
  const lastIdx = steps.reduce((acc, k, i) => (done.has(k) ? i : acc), -1);

  return steps.map((k, i) => {
    const entry = done.get(k);
    return {
      key: k,
      label: entry?.label ?? EVENTS[k].label,
      note: entry?.note ?? EVENTS[k].note,
      at: entry?.at ?? null,
      state: i <= lastIdx ? "done" : i === lastIdx + 1 ? "current" : "upcoming",
    };
  });
}

// ═══════════════════════════════════════════════════════════════════════
// GET /bookings/my
// ═══════════════════════════════════════════════════════════════════════
export const getMyBookings = async (req, res) => {
  try {
    const filter = { guest: req.user.userId };
    if (req.query.status && req.query.status !== "all") {
      filter.status = req.query.status;
    }

    const bookings = await Booking.find(filter)
      .sort({ createdAt: -1 })
      .populate("vendor", "username storeName storePhone")
      .populate("ad", "title coverImage images")
      .lean();

    res.status(200).json({
      bookings: bookings.map((b) => ({
        _id: String(b._id),
        reference: String(b._id).slice(-6).toUpperCase(),
        propertyName: b.propertyName ?? b.ad?.title ?? "Property",
        propertyType: b.propertyType ?? "apartment",
        image: b.ad?.coverImage ?? b.ad?.images?.[0]?.url ?? null,
        checkIn: b.checkIn,
        checkOut: b.checkOut,
        nights: b.nights ?? countNights(b.checkIn, b.checkOut),
        guests: b.guests ?? 1,
        nightlyRate: b.nightlyRate ?? null,
        totalPrice: b.totalPrice ?? 0,
        currency: b.currency ?? "GHS",
        symbol: sym(b.currency ?? "GHS"),
        status: b.status ?? "pending",
        escrowStatus: b.escrowStatus ?? null,
        // Kept as a plain username for backward compatibility with the site
        vendor: b.vendor?.storeName ?? b.vendor?.username ?? "Unknown host",
        vendorId: b.vendor?._id ? String(b.vendor._id) : null,
        adId: b.ad?._id ? String(b.ad._id) : null,
        // Unpaid (or just expired): the app shows "Finish paying"
        canPay: ["pending", "expired"].includes(b.status),
        holdUntil: b.status === "pending" ? (b.holdUntil ?? null) : null,
        createdAt: b.createdAt,
      })),
    });
  } catch (err) {
    console.error("getMyBookings error:", err);
    res.status(500).json({ message: "Failed to fetch bookings" });
  }
};

// ═══════════════════════════════════════════════════════════════════════
// GET /bookings/vendor
// ═══════════════════════════════════════════════════════════════════════
export const getVendorBookings = async (req, res) => {
  try {
    const { status, page = 1, limit = 20 } = req.query;
    const filter = { vendor: req.user.userId };
    if (status && status !== "all") filter.status = status;
    // Expired (never-paid) requests are noise for hosts unless they ask
    else if (status !== "all") filter.status = { $ne: "expired" };

    const lim = Math.min(Math.max(Number.parseInt(limit, 10) || 20, 1), 100);
    const pageNo = Math.max(Number.parseInt(page, 10) || 1, 1);
    const skip = (pageNo - 1) * lim;
    const [total, bookings] = await Promise.all([
      Booking.countDocuments(filter),
      Booking.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(lim)
        .populate("guest", "username phone")
        .populate("ad", "title coverImage images")
        .lean(),
    ]);

    res.status(200).json({
      bookings: bookings.map((b) => ({
        _id: String(b._id),
        reference: String(b._id).slice(-6).toUpperCase(),
        propertyName: b.propertyName ?? b.ad?.title ?? "Property",
        propertyType: b.propertyType ?? "apartment",
        image: b.ad?.coverImage ?? b.ad?.images?.[0]?.url ?? null,
        checkIn: b.checkIn,
        checkOut: b.checkOut,
        nights: b.nights ?? countNights(b.checkIn, b.checkOut),
        guests: b.guests ?? 1,
        totalPrice: b.totalPrice ?? 0,
        vendorPayout: b.vendorPayout ?? null,
        currency: b.currency ?? "GHS",
        symbol: sym(b.currency ?? "GHS"),
        status: b.status ?? "pending",
        escrowStatus: b.escrowStatus ?? null,
        guest: b.guest?.username ?? "Guest",
        // The guest's number unlocks once they've paid — an unpaid
        // enquiry is not a free lead.
        guestPhone: b.status === "pending" ? "" : (b.guest?.phone ?? ""),
        // Lets the host screen say "Awaiting payment · expires in 12 min"
        awaitingPayment: b.status === "pending",
        holdUntil: b.status === "pending" ? (b.holdUntil ?? null) : null,
        // What the host can do right now (the server enforces the same)
        actions:
          b.status === "pending" ? ["cancelled"]
          : b.status === "paid" ? ["confirmed", "cancelled"]
          : b.status === "confirmed" ? ["checked_in", "cancelled"]
          : b.status === "checked_in" ? ["checked_out"]
          : [],
        createdAt: b.createdAt,
      })),
      meta: { total, page: pageNo, limit: lim },
    });
  } catch (err) {
    console.error("getVendorBookings error:", err);
    res.status(500).json({ message: "Failed to fetch bookings" });
  }
};

// ═══════════════════════════════════════════════════════════════════════
// GET /bookings/availability/:adId — public, feeds the calendar
// ═══════════════════════════════════════════════════════════════════════
export const getAvailability = async (req, res) => {
  try {
    if (!isObjectId(req.params.adId)) {
      return res.status(400).json({ message: "Invalid listing id" });
    }
    const filter = {
      ad: req.params.adId,
      ...holdingClause(),
      checkOut: { $gte: startOfDay(new Date()) },
    };

    const bookings = await Booking.find(filter)
      .select("checkIn checkOut")
      .lean();

    res.status(200).json({
      booked: bookings.map((b) => ({
        checkIn: b.checkIn,
        checkOut: b.checkOut,
      })),
    });
  } catch (err) {
    console.error("getAvailability error:", err);
    res.status(500).json({ message: "Failed to load availability" });
  }
};

// ═══════════════════════════════════════════════════════════════════════
// GET /bookings/:id
// ═══════════════════════════════════════════════════════════════════════
export const getSingleBooking = async (req, res) => {
  try {
    const b = await Booking.findById(req.params.id)
      .populate("vendor", "username storeName storePhone storeSlug")
      .populate("guest", "username phone email")
      .populate("ad", "title coverImage images location")
      .lean();

    if (!b) return res.status(404).json({ message: "Booking not found" });

    const uid = String(req.user.userId);
    const isGuest = String(b.guest?._id ?? b.guest) === uid;
    const isHost = String(b.vendor?._id ?? b.vendor) === uid;
    if (!isGuest && !isHost && req.user.role !== "admin") {
      return res.status(403).json({ message: "Not authorised" });
    }

    res.status(200).json({ booking: serialise(b, { isHost }) });
  } catch (err) {
    console.error("getSingleBooking error:", err);
    res.status(500).json({ message: "Failed to fetch booking" });
  }
};

// ═══════════════════════════════════════════════════════════════════════
// POST /bookings
//
// Body: { adId, checkIn, checkOut, guests, propertyName?, propertyType? }
//
// totalPrice and currency may still be sent by older clients — both are
// ignored and recomputed from the listing.
// ═══════════════════════════════════════════════════════════════════════
export const createBooking = async (req, res) => {
  try {
    const guestId = req.user.userId;
    const { adId, checkIn, checkOut, guests, propertyName, propertyType } =
      req.body;

    if (!adId || !checkIn || !checkOut) {
      return res.status(400).json({
        message: "Property, check-in and check-out are required.",
      });
    }
    if (!isObjectId(adId)) {
      return res.status(400).json({ message: "Invalid listing id" });
    }

    const ad = await Ad.findById(adId)
      .populate("postedBy", "username storeName phone flwSubaccountId")
      .lean();

    if (!ad) {
      return res.status(404).json({ message: "Property listing not found" });
    }
    // Only SmileStays listings (short stays & hotels) are booked by date.
    // Real estate (rent / sale) lives in the marketplace and is arranged
    // with the seller directly.
    const mainCat = String(ad.category?.main ?? ad.category ?? "").toLowerCase();
    if (!STAY_CATEGORIES.has(mainCat)) {
      return res.status(400).json({
        message: "This listing isn't booked by date. Contact the seller instead.",
        code: "NOT_BOOKABLE",
      });
    }
    if (ad.isSold || ad.isPaused || ad.isActive === false) {
      return res.status(400).json({
        message: "This place isn't taking bookings right now.",
        code: "UNAVAILABLE",
      });
    }
    if (String(ad.postedBy?._id) === String(guestId)) {
      return res.status(400).json({
        message: "You can't book your own listing.",
        code: "OWN_LISTING",
      });
    }

    // ── Price it here. The client's number is never trusted. ─────────
    let stay;
    try {
      stay = priceStay({ ad, checkIn, checkOut, guests });
    } catch (err) {
      return res.status(400).json({ message: err.message, code: err.code });
    }

    // ── Same guest trying again (app closed, payment page abandoned) ──
    // Reuse their own unpaid request instead of stacking a second hold
    // on the same nights — that used to lock the dates against THEM.
    const mine = await Booking.findOne({
      guest: guestId,
      ad: adId,
      status: "pending",
      checkIn: stay.checkIn,
      checkOut: stay.checkOut,
    });
    if (mine) {
      mine.guests = stay.guests;
      mine.nightlyRate = stay.nightlyRate;
      mine.totalPrice = stay.subtotal;
      mine.commissionAmount = stay.commissionAmount;
      mine.vendorPayout = stay.vendorPayout;
      mine.holdUntil = new Date(Date.now() + HOLD_MS);
      await mine.save();
      return res.status(200).json({ message: "Booking resumed", booking: serialise(mine), resumed: true });
    }
    // Any other unpaid request of theirs on this place is replaced
    await Booking.updateMany(
      { guest: guestId, ad: adId, status: "pending" },
      { $set: { status: "expired", cancelledAt: new Date(), cancelledBy: "system" } },
    );

    // ── Hold the dates ───────────────────────────────────────────────
    const free = await checkAvailability({
      adId,
      checkIn: stay.checkIn,
      checkOut: stay.checkOut,
    });
    if (!free.available) {
      return res.status(409).json({
        message: "Those dates have just been taken. Please pick another range.",
        code: "DATES_UNAVAILABLE",
        conflictsWith: free.conflictsWith,
      });
    }

    const currency =
      ad.price?.currency ??
      (ad.location?.country === "Nigeria" ? "NGN" : "GHS");

    const booking = await Booking.create({
      guest: guestId,
      vendor: ad.postedBy._id,
      ad: adId,
      // Never trust client-sent display strings for something hosts see
      propertyName: String(ad.title ?? propertyName ?? "Stay").slice(0, 200),
      propertyType: String(propertyType ?? "apartment").slice(0, 40),

      checkIn: stay.checkIn,
      checkOut: stay.checkOut,
      nights: stay.nights,
      guests: stay.guests,

      nightlyRate: stay.nightlyRate,
      totalPrice: stay.subtotal,
      currency,
      commissionRate: COMMISSION_RATE,
      commissionAmount: stay.commissionAmount,
      vendorPayout: stay.vendorPayout,

      status: "pending",
      holdUntil: new Date(Date.now() + HOLD_MS),
      escrowStatus: "held",
      // Cancel free until the host confirms; after that it's their call
      refundPolicy: { type: "before_confirm" },

      timeline: [
        {
          status: "placed",
          label: "Booking requested",
          note: "Waiting for payment.",
          actor: "buyer",
          at: new Date(),
        },
      ],
    });

    res.status(201).json({
      message: "Booking created successfully",
      booking: serialise(booking),
    });

    // The host is NOT messaged yet: an unpaid request is just a guest
    // looking at the payment page. The host gets push + email + SMS the
    // moment it's paid (markBookingPaid → notifyHostOfPaidBooking). The
    // old "New booking — confirm it" SMS for unpaid requests sent hosts
    // to bookings they could never confirm.
  } catch (err) {
    console.error("createBooking error:", err);
    res.status(500).json({ message: "Failed to create booking" });
  }
};

// ═══════════════════════════════════════════════════════════════════════
// POST /bookings/:id/pay
// ═══════════════════════════════════════════════════════════════════════
export const initBookingPayment = async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id);
    if (!booking) return res.status(404).json({ message: "Booking not found" });

    if (String(booking.guest) !== String(req.user.userId)) {
      return res.status(403).json({ message: "Not authorised" });
    }
    // An expired request can be revived if the nights are still free
    if (!["pending", "expired"].includes(booking.status)) {
      return res.status(409).json({
        message:
          booking.status === "cancelled"
            ? "This booking was cancelled. Please book again."
            : "This booking has already been paid for.",
        currentStatus: booking.status,
      });
    }

    // Someone else may have taken the dates while this sat unpaid
    const free = await checkAvailability({
      adId: booking.ad,
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
      excludeId: booking._id,
    });
    if (!free.available) {
      booking.status = "cancelled";
      booking.cancelledAt = new Date();
      booking.cancelledBy = "system";
      addEvent(booking, "cancelled", {
        actor: "system",
        note: "Those dates were booked by someone else first.",
      });
      await booking.save();

      return res.status(409).json({
        message:
          "Those dates were taken while you were deciding. Please pick another range.",
        code: "DATES_UNAVAILABLE",
      });
    }

    const guest = await User.findById(booking.guest)
      .select("email username phone whatsapp")
      .lean();

    const tx_ref = `${stayRefPrefix(booking._id)}${Date.now()}`;
    booking.flwTxRef = tx_ref;
    booking.holdUntil = new Date(Date.now() + HOLD_MS); // fresh 15 min to pay
    if (booking.status === "expired") {
      booking.status = "pending";
      booking.cancelledAt = undefined;
      booking.cancelledBy = undefined;
    }
    await booking.save();

    const frontendBase = (
      process.env.NEXT_PUBLIC_APP_URL ??
      process.env.FRONTEND_URL ??
      "https://www.smilebabahub.com"
    ).replace(/\/+$/, "");

    const { paymentLink } = await initializeGatewayPayment({
      countryCode: booking.currency === "NGN" ? "NG" : "GH",
      payload: {
        tx_ref,
        amount: booking.totalPrice,
        currency: booking.currency,
        // The website page /bookings/complete verifies and shows the result
        redirect_url: `${frontendBase}/bookings/complete?bookingId=${booking._id}`,
        customer: {
          email: guest?.email ?? "guest@smilebabahub.com",
          name: guest?.username ?? "SmileBaba guest",
          phonenumber: guest?.phone ?? guest?.whatsapp ?? "0000000000",
        },
        meta: {
          purpose: "booking",
          bookingId: String(booking._id),
          guestId: String(booking.guest),
        },
        customizations: {
          title: "SmileBaba Stays",
          description: `${booking.nights} night${booking.nights === 1 ? "" : "s"} at ${booking.propertyName}`,
          logo: `${frontendBase}/logo.png`,
          color: "#0d9488",
        },
      },
    });

    res.status(200).json({
      paymentLink,
      link: paymentLink,
      checkoutUrl: paymentLink,
      tx_ref,
      bookingId: String(booking._id),
      amount: booking.totalPrice,
      currency: booking.currency,
    });
  } catch (err) {
    const msg = err.response?.data?.message ?? err.message;
    console.error("initBookingPayment error:", msg);
    res.status(500).json({
      message: typeof msg === "string" ? msg : "Payment initialisation failed",
    });
  }
};

// ═══════════════════════════════════════════════════════════════════════
// POST /bookings/verify   { bookingId }
// ═══════════════════════════════════════════════════════════════════════
export const verifyBookingPayment = async (req, res) => {
  try {
    // Accept every name the clients have used: bookingId, or the tx_ref
    // (ref / txRef / tx_ref), plus Flutterwave's transaction_id / transactionId.
    const b = req.body ?? {};
    const bookingId = b.bookingId;
    const txRef = b.txRef ?? b.tx_ref ?? b.ref;
    const transactionId = b.transaction_id ?? b.transactionId;

    let booking = null;
    if (bookingId && isObjectId(bookingId)) {
      booking = await Booking.findById(bookingId);
    } else if (typeof txRef === "string" && txRef.startsWith("smilebaba-stay-")) {
      booking = await Booking.findOne({ flwTxRef: txRef });
    } else {
      return res.status(400).json({ message: "bookingId or txRef is required" });
    }
    if (!booking) return res.status(404).json({ message: "Booking not found" });

    if (String(booking.guest) !== String(req.user.userId)) {
      return res.status(403).json({ message: "Not authorised" });
    }

    if (!["pending", "expired"].includes(booking.status)) {
      const settled = ["paid", "confirmed", "checked_in", "checked_out"].includes(booking.status);
      return res.status(200).json({
        status: settled ? "paid" : booking.status,
        booking: serialise(booking),
      });
    }

    let payment;
    try {
      payment = await verifyGatewayPayment({
        countryCode: booking.currency === "NGN" ? "NG" : "GH",
        // tx_ref works now too (verify_by_reference), so an app that closed
        // the browser before Flutterwave added transaction_id still settles
        transactionId: transactionId ?? booking.flwTxRef,
      });
    } catch (e) {
      console.warn("[verifyBookingPayment] lookup failed:", e.response?.data?.message ?? e.message);
      return res.status(200).json({ status: "pending", booking: serialise(booking) });
    }

    if (payment?.status !== "successful") {
      return res.status(200).json({
        status: payment?.status === "pending" ? "pending" : "failed",
        booking: serialise(booking),
      });
    }

    const result = await settleBookingPayment({ booking, payment, source: "verify" });
    if (!result.ok) {
      return res.status(400).json({ message: result.message, code: result.code });
    }

    const fresh = await Booking.findById(booking._id).lean();
    res.status(200).json({
      status: fresh.status === "pending" ? "pending" : fresh.status === "cancelled" ? "refunded" : "paid",
      booking: serialise(fresh),
    });
  } catch (err) {
    console.error("verifyBookingPayment error:", err);
    res.status(500).json({ message: "Verification failed" });
  }
};

// ═══════════════════════════════════════════════════════════════════════
// POST /bookings/webhook — Flutterwave. Needs raw body in server.js.
// ═══════════════════════════════════════════════════════════════════════
export const bookingWebhook = async (req, res) => {
  try {
    const isValid = verifyWebhookSignature({
      countryCode: req.countryCode ?? "GH",
      headers: req.headers,
      body: req.body,
    });
    if (!isValid) return res.status(401).end();

    const payload = Buffer.isBuffer(req.body)
      ? JSON.parse(req.body.toString("utf8"))
      : req.body;

    const ok =
      (payload?.event === "charge.completed" || payload?.event === "charge.success") &&
      (payload.data?.status === "successful" || payload.data?.status === "success");
    if (!ok) return res.status(200).end();

    const data = payload.data;
    const rawMeta = data.meta ?? data.payment_meta ?? data.metadata ?? {};
    const meta = Array.isArray(rawMeta)
      ? rawMeta.reduce((acc, i) => ({ ...acc, [i.metaname]: i.metavalue }), {})
      : rawMeta;

    if (meta.purpose !== "booking" || !isObjectId(meta.bookingId)) {
      return res.status(200).end();
    }

    const booking = await Booking.findById(meta.bookingId);
    // "expired" too: a guest can finish paying a few minutes late
    if (!booking || !["pending", "expired"].includes(booking.status)) return res.status(200).end();

    // Don't take the webhook body's word for the amount — ask Flutterwave.
    let payment;
    try {
      payment = await verifyGatewayPayment({
        countryCode: booking.currency === "NGN" ? "NG" : "GH",
        transactionId: data.id ?? data.tx_ref,
      });
    } catch (e) {
      console.error("[bookingWebhook] re-verify failed:", e.message);
      return res.status(500).end(); // let Flutterwave retry later
    }

    const result = await settleBookingPayment({ booking, payment, source: "webhook" });
    if (!result.ok) console.error("[bookingWebhook] not settled:", result.code, result.message);

    res.status(200).end();
  } catch (err) {
    console.error("bookingWebhook error:", err);
    res.status(200).end(); // never trigger a retry loop on our own bugs
  }
};

// ═══════════════════════════════════════════════════════════════════════
// PATCH /bookings/:id/status — host moves the booking along
// ═══════════════════════════════════════════════════════════════════════
export const updateBookingStatus = async (req, res) => {
  try {
    const { status, note } = req.body;
    const valid = ["confirmed", "checked_in", "checked_out", "cancelled"];
    if (!valid.includes(status)) {
      return res.status(400).json({ message: "Invalid status" });
    }

    const booking = await Booking.findById(req.params.id);
    if (!booking) return res.status(404).json({ message: "Booking not found" });

    if (String(booking.vendor) !== String(req.user.userId)) {
      return res.status(403).json({ message: "Not authorised" });
    }

    // Allowed host moves. Before, anything went — a cancelled or refunded
    // booking could be "confirmed" again, a checked-out one re-opened.
    const NEXT = {
      // Unpaid: the host can release the dates, nothing else
      pending: ["cancelled"],
      paid: ["confirmed", "cancelled"],
      confirmed: ["checked_in", "cancelled"],
      checked_in: ["checked_out"],
    };
    if (!(NEXT[booking.status] ?? []).includes(status)) {
      return res.status(409).json({
        message:
          booking.status === "pending"
            ? "This booking hasn't been paid yet, so it can't be confirmed. You can release the dates, or wait — unpaid requests expire after 15 minutes."
            : booking.status === "expired"
              ? "This request expired without payment. The dates are already free."
            : `A ${booking.status.replace("_", " ")} booking can't be changed to ${status.replace("_", " ")}.`,
        code: "INVALID_TRANSITION",
      });
    }

    booking.status = status;
    addEvent(booking, status, { actor: "vendor", note });

    if (status === "checked_in") booking.checkedInAt = new Date();

    // Check-out is the last moment escrow can sensibly be held. If the
    // guest never confirmed check-in, release it here.
    if (status === "checked_out" && booking.escrowStatus === "held") {
      await releaseEscrow({ booking, actor: "vendor" });
    }

    if (status === "cancelled") {
      booking.cancelledAt = new Date();
      booking.cancelledBy = "vendor";
      booking.cancelReason = typeof note === "string" ? note.slice(0, 500) : undefined;
      // Host cancelling always refunds the guest in full
      await refundBookingToGuest(booking, "Host cancelled");
    }

    await booking.save();
    res.status(200).json({ message: "Booking status updated", booking });

    // ── Tell the guest ───────────────────────────────────────────────
    const guest = await User.findById(booking.guest).select("phone").lean();
    const inFmt = fmtDate(booking.checkIn);

    const copy = {
      confirmed: {
        title: "Booking confirmed",
        body: `Your stay at ${booking.propertyName} is confirmed for ${inFmt}.`,
        sms: `SmileBaba: Your booking for "${booking.propertyName}" is confirmed! See you on ${inFmt}.`,
      },
      checked_in: {
        title: "Checked in",
        body: "Confirm your check-in in the app so the host can be paid.",
        sms: `SmileBaba: You've been checked in to "${booking.propertyName}". Enjoy your stay!`,
      },
      checked_out: {
        title: "Checked out",
        body: "Thanks for staying with SmileBaba.",
        sms: `SmileBaba: Check-out complete for "${booking.propertyName}". Thanks for staying with us!`,
      },
      cancelled: {
        title: "Booking cancelled",
        body: note ?? "The host cancelled. You'll be refunded in full.",
        sms: `SmileBaba: Your booking for "${booking.propertyName}" was cancelled. You'll be refunded in full.`,
      },
    }[status];

    notify({
      userId: booking.guest,
      type: "boost_approved",
      title: copy.title,
      message: copy.body,
      actionUrl: `/bookings/${booking._id}`,
      actionLabel: "View booking",
      dedupeKey: `booking-${booking._id}-${status}`,
      data: { bookingId: String(booking._id), status },
    }).catch(() => {});

    if (guest?.phone) {
      sendSMS(guest.phone, copy.sms).catch((e) =>
        console.error("[SMS booking status]", e.message),
      );
    }
  } catch (err) {
    console.error("updateBookingStatus error:", err);
    res.status(500).json({ message: "Failed to update booking" });
  }
};

// ═══════════════════════════════════════════════════════════════════════
// POST /bookings/:id/confirm-checkin — guest releases escrow
// ═══════════════════════════════════════════════════════════════════════
export const confirmCheckIn = async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id);
    if (!booking) return res.status(404).json({ message: "Booking not found" });

    if (String(booking.guest) !== String(req.user.userId)) {
      return res.status(403).json({ message: "Not authorised" });
    }
    if (!["paid", "confirmed", "checked_in"].includes(booking.status)) {
      return res.status(409).json({
        message: `Can't confirm check-in when the booking is "${booking.status}".`,
      });
    }
    if (booking.escrowStatus === "released") {
      return res.status(200).json({
        message: "Already confirmed.",
        booking: serialise(booking),
      });
    }

    booking.status = "checked_in";
    booking.checkedInAt = booking.checkedInAt ?? new Date();
    addEvent(booking, "checked_in", { actor: "buyer" });
    await releaseEscrow({ booking, actor: "buyer" });
    await booking.save();

    res.status(200).json({
      message: "Check-in confirmed. The host has been paid.",
      booking: serialise(booking),
    });

    notify({
      userId: booking.vendor,
      type: "boost_approved",
      title: "Payment released",
      message:
        `Guest confirmed check-in at ${booking.propertyName}. ` +
        `${sym(booking.currency)}${(booking.vendorPayout ?? 0).toLocaleString()} added to your balance.`,
      actionUrl: "/vendor/dashboard",
      actionLabel: "View earnings",
      dedupeKey: `booking-${booking._id}-released`,
      data: { bookingId: String(booking._id) },
    }).catch(() => {});
  } catch (err) {
    console.error("confirmCheckIn error:", err);
    res.status(500).json({ message: "Failed to confirm check-in" });
  }
};

// ═══════════════════════════════════════════════════════════════════════
// POST /bookings/:id/cancel — guest cancels
// ═══════════════════════════════════════════════════════════════════════
export const cancelBooking = async (req, res) => {
  try {
    const { reason } = req.body;
    const booking = await Booking.findById(req.params.id);
    if (!booking) return res.status(404).json({ message: "Booking not found" });

    if (String(booking.guest) !== String(req.user.userId)) {
      return res.status(403).json({ message: "Not authorised" });
    }
    if (["checked_in", "checked_out", "cancelled"].includes(booking.status)) {
      return res.status(409).json({
        message: "This booking can no longer be cancelled.",
      });
    }

    // Free to cancel before the host confirms. After that it's the host's
    // call, so the request goes to them rather than cancelling outright.
    const freeCancel = ["pending", "paid"].includes(booking.status);

    if (!freeCancel) {
      return res.status(409).json({
        message:
          "This booking is confirmed. Message the host to arrange a cancellation.",
        code: "HOST_APPROVAL_REQUIRED",
      });
    }

    booking.status = "cancelled";
    booking.cancelledAt = new Date();
    booking.cancelledBy = "guest";
    addEvent(booking, "cancelled", { actor: "buyer", note: reason });

    booking.cancelReason = typeof reason === "string" ? reason.slice(0, 500) : undefined;
    await refundBookingToGuest(booking, "Guest cancelled before host confirmed");

    await booking.save();

    res.status(200).json({
      message: !booking.paidAt
        ? "Booking cancelled."
        : booking.refundStatus === "processed"
          ? "Booking cancelled. Your refund is on its way."
          : "Booking cancelled. Our team will process your refund shortly.",
      booking: serialise(booking),
    });

    notify({
      userId: booking.vendor,
      type: "boost_approved",
      title: "Booking cancelled",
      message:
        `${fmtDate(booking.checkIn)}–${fmtDate(booking.checkOut)} at ` +
        `${booking.propertyName} is free again.`,
      actionUrl: "/vendor/bookings",
      actionLabel: "View bookings",
      dedupeKey: `booking-${booking._id}-cancelled`,
      data: { bookingId: String(booking._id) },
    }).catch(() => {});
  } catch (err) {
    console.error("cancelBooking error:", err);
    res.status(500).json({ message: "Failed to cancel booking" });
  }
};

// ═══════════════════════════════════════════════════════════════════════
// INTERNAL
// ═══════════════════════════════════════════════════════════════════════

/**
 * Give a paid guest their money back and take it off the host's pending
 * balance. Used by guest cancel and host cancel.
 *
 * Before: both paths flipped the host's pending ledger entry to
 * "available" — the HOST could withdraw the money — and no refund was
 * ever sent to the guest, while the app told them it was "on its way".
 *
 * Now: an offsetting -amount entry zeroes the host's pending balance (the
 * original sale row stays for the audit trail), and Flutterwave's refund
 * API is called. If the API fails, refundStatus = "failed" and it's logged
 * loudly for a manual refund from the Flutterwave dashboard.
 */
async function refundBookingToGuest(booking, reason) {
  if (!booking.paidAt || booking.escrowStatus !== "held") return;

  booking.escrowStatus = "refunded";
  const sale = await VendorLedger.findOne({ booking: booking._id, type: "sale", status: "pending" }).lean();
  if (sale) {
    await VendorLedger.create({
      vendor: sale.vendor,
      amount: -Math.abs(sale.amount),
      currency: sale.currency,
      booking: booking._id,
      type: "refund",
      status: "pending",
      notes: `Reversed — ${reason}`,
    });
  }

  try {
    await createRefund({
      countryCode: booking.currency === "NGN" ? "NG" : "GH",
      flwTxId: booking.flwTxId,
      amount: booking.totalPrice,
      reason,
    });
    booking.refundStatus = "processed";
    addEvent(booking, "refunded", { actor: "system" });
  } catch (e) {
    booking.refundStatus = "failed";
    console.error(
      `[booking refund] FAILED for ${booking._id} (flwTxId ${booking.flwTxId}) — refund manually in Flutterwave:`,
      e.response?.data?.message ?? e.message,
    );
  }
}

/**
 * One path for verify AND webhook, so they can't disagree.
 *  1. The payment must really be for this booking (tx_ref prefix,
 *     currency, amount ≥ 99% of total).
 *  2. markBookingPaid claims the booking atomically — only one caller wins.
 */
async function settleBookingPayment({ booking, payment, source }) {
  const ref = String(payment?.tx_ref ?? "");
  if (ref && !ref.startsWith(stayRefPrefix(booking._id))) {
    console.error(`[booking ${source}] tx_ref ${ref} is not for booking ${booking._id}`);
    return { ok: false, code: "WRONG_REFERENCE", message: "That payment isn't for this booking." };
  }
  const match = paymentMatches(payment, {
    txRef: null, // prefix checked above (covers retries with a new ref)
    amount: booking.totalPrice,
    currency: booking.currency,
  });
  if (!match.ok) {
    console.error(`[booking ${source}] ${booking._id}: ${match.reason}`);
    return { ok: false, code: match.code, message: "Payment amount or currency doesn't match this booking." };
  }
  await markBookingPaid({ booking, payment });
  return { ok: true };
}

async function markBookingPaid({ booking, payment }) {
  // Atomic claim. Verify and webhook often arrive together; before, both
  // passed the "still pending?" check and the host got TWO ledger entries.
  const claimed = await Booking.findOneAndUpdate(
    // A late payment on an expired hold still counts — the clash check
    // below refunds it if someone else took the nights meanwhile.
    { _id: booking._id, status: { $in: ["pending", "expired"] } },
    {
      $set: {
        status: "paid",
        paidAt: new Date(),
        flwTxId: String(payment.id ?? ""),
      },
    },
    { new: true },
  );
  if (!claimed) return; // someone else already settled it

  // The hold may have lapsed and someone else paid for these nights in
  // the meantime. Don't double-book: refund this guest instead.
  const clash = await checkAvailability({
    adId: claimed.ad,
    checkIn: claimed.checkIn,
    checkOut: claimed.checkOut,
    excludeId: claimed._id,
    paidOnly: true,
  });
  if (!clash.available) {
    claimed.status = "cancelled";
    claimed.cancelledAt = new Date();
    claimed.cancelledBy = "system";
    claimed.escrowStatus = "refunded";
    addEvent(claimed, "cancelled", {
      actor: "system",
      note: "Those dates were booked by someone else before your payment arrived. You're being refunded in full.",
    });
    try {
      await createRefund({
        countryCode: claimed.currency === "NGN" ? "NG" : "GH",
        flwTxId: claimed.flwTxId,
        amount: claimed.totalPrice,
        reason: "Dates no longer available",
      });
      claimed.refundStatus = "processed";
      addEvent(claimed, "refunded", { actor: "system" });
    } catch (e) {
      console.error("[markBookingPaid] auto-refund failed — REFUND MANUALLY:", claimed._id, e.message);
      claimed.refundStatus = "failed";
    }
    await claimed.save();
    notify({
      userId: claimed.guest,
      type: "boost_approved",
      title: "Booking couldn't be completed",
      message: `The dates at ${claimed.propertyName} were taken before your payment arrived. Your money is being refunded.`,
      actionUrl: `/bookings/${claimed._id}`,
      actionLabel: "View booking",
      dedupeKey: `booking-${claimed._id}-clash-refund`,
    }).catch(() => {});
    return;
  }

  addEvent(claimed, "paid", { actor: "system" });
  await claimed.save();

  await VendorLedger.create({
    vendor: claimed.vendor,
    amount: claimed.vendorPayout ?? 0,
    currency: claimed.currency,
    booking: claimed._id,
    type: "sale",
    status: "pending", // becomes available when the guest checks in
    notes: `Stay at ${claimed.propertyName} — pending check-in`,
  });

  notify({
    userId: claimed.guest,
    type: "boost_approved",
    title: "Payment received",
    message: `Your stay at ${claimed.propertyName} is booked. We're holding your payment until you check in.`,
    actionUrl: `/bookings/${claimed._id}`,
    actionLabel: "View booking",
    dedupeKey: `booking-${claimed._id}-paid`,
    data: { bookingId: String(claimed._id) },
  }).catch(() => {});

  notifyHostOfPaidBooking(claimed).catch((e) => console.error("[booking host notify]", e.message));

  notify({
    userId: claimed.vendor,
    type: "boost_approved",
    title: "Booking paid",
    message:
      `${sym(claimed.currency)}${claimed.totalPrice.toLocaleString()} paid for ` +
      `${fmtDate(claimed.checkIn)}–${fmtDate(claimed.checkOut)}. Confirm the booking.`,
    actionUrl: "/vendor/bookings",
    actionLabel: "Confirm booking",
    dedupeKey: `booking-${claimed._id}-vendor-paid`,
    data: { bookingId: String(claimed._id) },
  }).catch(() => {});
}

/**
 * Unpaid bookings whose 15-minute hold has passed become "expired". Called
 * every 5 minutes. Availability already ignores lapsed holds; this makes
 * sure the host and guest see the request as finished, not "pending".
 */
export async function expireStaleBookings() {
  const now = new Date();
  const legacyCutoff = new Date(now.getTime() - HOLD_MS);
  const r = await Booking.updateMany(
    {
      status: "pending",
      $or: [
        { holdUntil: { $lt: now } },
        { holdUntil: null, createdAt: { $lt: legacyCutoff } },
        { holdUntil: null, createdAt: { $lt: legacyCutoff } },
      ],
    },
    {
      $set: { status: "expired", cancelledAt: now, cancelledBy: "system" },
      $push: {
        timeline: {
          status: "expired",
          label: "Expired",
          note: "Not paid in time — the dates were released.",
          actor: "system",
          at: now,
        },
      },
    },
  );
  if (r.modifiedCount) console.log(`[cron] expired ${r.modifiedCount} unpaid booking(s)`);
  return r.modifiedCount;
}

/**
 * The host hears about a PAID booking everywhere: push, in-app, email and
 * SMS. Wording tells them exactly what to do next.
 */
async function notifyHostOfPaidBooking(b) {
  const host = await User.findById(b.vendor).select("email username storeName phone").lean();
  if (!host) return;
  const guest = await User.findById(b.guest).select("username").lean();
  const amount = `${sym(b.currency)}${Number(b.vendorPayout ?? b.totalPrice ?? 0).toLocaleString()}`;
  const when = `${fmtDate(b.checkIn)} – ${fmtDate(b.checkOut)}`;
  const site = (process.env.FRONTEND_URL || "https://www.smilebabahub.com").replace(/\/+$/, "");

  if (host.phone) {
    sendSMS(
      host.phone,
      `SmileBaba: PAID booking for "${b.propertyName}", ${when}, ${b.guests ?? 1} guest(s). ` +
        `Your payout: ${amount}. Accept it here: ${site}/vendor/bookings`,
    ).catch((e) => console.error("[SMS booking paid]", e.message));
  }
  if (host.email) {
    const { sendHostBookingEmail } = await import("../lib/emailService.js");
    await sendHostBookingEmail({
      email: host.email,
      name: host.storeName || host.username,
      property: b.propertyName,
      dates: when,
      nights: b.nights,
      guests: b.guests ?? 1,
      guestName: guest?.username ?? "Your guest",
      payout: amount,
      reference: String(b._id).slice(-6).toUpperCase(),
      url: `${site}/vendor/bookings`,
    }).catch((e) => console.error("[booking host email]", e.message));
  }
}

async function releaseEscrow({ booking, actor }) {
  if (booking.escrowStatus !== "held") return;

  booking.escrowStatus = "released";
  booking.escrowReleasedAt = new Date();

  await VendorLedger.updateMany(
    { booking: booking._id, type: "sale", status: "pending" },
    {
      $set: {
        status: "available",
        notes: `Released on ${actor} check-in confirmation`,
      },
    },
  );
}

function serialise(b, { isHost = false } = {}) {
  const raw = b.toObject ? b.toObject() : b;
  const currency = raw.currency ?? "GHS";

  return {
    _id: String(raw._id),
    reference: String(raw._id).slice(-6).toUpperCase(),
    propertyName: raw.propertyName ?? raw.ad?.title ?? "Property",
    propertyType: raw.propertyType ?? "apartment",
    image: raw.ad?.coverImage ?? raw.ad?.images?.[0]?.url ?? null,

    checkIn: raw.checkIn,
    checkOut: raw.checkOut,
    nights: raw.nights ?? countNights(raw.checkIn, raw.checkOut),
    guests: raw.guests ?? 1,

    nightlyRate: raw.nightlyRate ?? null,
    totalPrice: raw.totalPrice ?? 0,
    currency,
    symbol: sym(currency),
    display: {
      nightlyRate: raw.nightlyRate
        ? `${sym(currency)}${Number(raw.nightlyRate).toLocaleString()}`
        : null,
      totalPrice: `${sym(currency)}${Number(raw.totalPrice ?? 0).toLocaleString()}`,
    },

    status: raw.status ?? "pending",
    escrowStatus: raw.escrowStatus ?? null,
    timeline: raw.timeline ?? [],
    journey: buildJourney(raw),

    vendor: raw.vendor?._id
      ? {
          _id: String(raw.vendor._id),
          name: raw.vendor.storeName ?? raw.vendor.username,
          phone: raw.status === "pending" ? null : raw.vendor.storePhone,
          storeSlug: raw.vendor.storeSlug,
        }
      : null,
    guest: isHost && raw.guest?._id ? raw.guest : undefined,

    adId: raw.ad?._id ? String(raw.ad._id) : raw.ad ? String(raw.ad) : null,
    paidAt: raw.paidAt ?? null,
    checkedInAt: raw.checkedInAt ?? null,
    cancelledAt: raw.cancelledAt ?? null,
    createdAt: raw.createdAt,
  };
}

function coded(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function attrNumber(ad, key) {
  if (!Array.isArray(ad?.attributes)) return null;
  const wanted = String(key).toLowerCase();
  for (const a of ad.attributes) {
    const k = String(a?.key ?? a?.name ?? a?.label ?? "").toLowerCase();
    if (k === wanted) {
      const n = parseInt(String(a?.value).replace(/\D/g, ""), 10);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}
