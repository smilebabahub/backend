// controllers/adminModerationController.js
//
// Admin actions on someone else's account, for fraud and abuse reports.
//
//   PATCH  /admin/users/:id/suspend     { reason, reportId? }
//   PATCH  /admin/users/:id/unsuspend   { reason? }
//   DELETE /admin/users/:id             { reason, confirmEmail, reportId? }
//   GET    /admin/users/:id/audit
//
// SUSPEND is reversible: the person can't sign in, every session ends at
// once (tokenVersion bump + sockets dropped), their listings disappear,
// payouts stop, and no one can message them.
//
// REMOVE is for confirmed fraud and is permanent: everything suspend does,
// then the account is anonymised, its email/phone are banned (hashed) so
// they can't sign up again, and its listings are taken down for good.
// Orders, bookings, payments and ledger rows are KEPT — they are financial
// records, and the money in escrow still has to be sorted out. The
// response lists how many need an admin to look at them.
//
// Guard rails: you can't act on yourself or on another admin (demote them
// first), and remove requires typing the account's email to confirm.

import { resolveClientIP } from "../lib/resolveIp.js";
import mongoose from "mongoose";
import User from "../models/user.js";
import Ad from "../models/adModel.js";
import Order from "../models/orderModel.js";
import Booking from "../models/bookingModel.js";
import Report from "../models/reportModel.js";
import AdminAudit from "../models/adminAuditModel.js";
import BannedIdentity, { identityHash } from "../models/bannedIdentityModel.js";
import { disconnectUser } from "../lib/socketHandler.js";
import { deliver } from "../lib/mailer.js";

const isObjectId = (v) => mongoose.isValidObjectId(v) && /^[a-f0-9]{24}$/i.test(String(v));
const clean = (v, max = 500) =>
  typeof v === "string" ? v.replace(/[<>]/g, "").trim().slice(0, max) : "";
const clientIp = (req) =>
  String(resolveClientIP(req) ?? "").slice(0, 64);

const SUPPORT = process.env.SUPPORT_EMAIL || "support@smilebabahub.com";

/** Loads the target and applies the guard rails. Sends the error itself. */
async function loadTarget(req, res) {
  const id = String(req.params.id ?? "");
  if (!isObjectId(id)) {
    res.status(400).json({ message: "Invalid user id" });
    return null;
  }
  if (id === String(req.user.userId)) {
    res.status(400).json({ message: "You can't do this to your own account." });
    return null;
  }
  const user = await User.findById(id).select(
    "_id username email phone whatsapp role isSuspended isDeleted isActive storeName",
  );
  if (!user) {
    res.status(404).json({ message: "User not found" });
    return null;
  }
  if (user.role === "admin") {
    res.status(400).json({
      message: "This is an admin account. Change their role first, then try again.",
    });
    return null;
  }
  return user;
}

async function audit(req, action, user, reason, extra = {}) {
  try {
    await AdminAudit.create({
      admin: req.user.userId,
      action,
      target: user._id,
      targetEmail: user.email ?? "",
      reason,
      report: isObjectId(req.body?.reportId) ? req.body.reportId : null,
      meta: extra,
      ip: clientIp(req),
    });
  } catch (e) {
    console.error("[moderation] audit write failed:", e.message);
  }
}

/** If the action came from a report, close that report with this outcome. */
async function closeReport(req, resolution, note) {
  const reportId = req.body?.reportId;
  if (!isObjectId(reportId)) return;
  await Report.updateOne(
    { _id: reportId },
    {
      $set: {
        status: "actioned",
        resolution,
        resolutionNote: note,
        reviewedBy: req.user.userId,
        reviewedAt: new Date(),
      },
    },
  ).catch(() => {});
}

/** Ends every session and live connection for this user, everywhere. */
async function cutAccess(userId) {
  await User.updateOne(
    { _id: userId },
    {
      $inc: { tokenVersion: 1 }, // every access + refresh token is now invalid
      $set: { refreshToken: null, pushTokens: [], pushEnabled: false },
    },
  );
  disconnectUser(userId);
}

/** Escrow that still needs a human: paid but not released or refunded. */
async function openMoney(userId) {
  const [orders, bookings] = await Promise.all([
    Order.countDocuments({
      $or: [{ vendor: userId }, { buyer: userId }],
      escrowStatus: { $in: ["held", "disputed"] },
      status: { $ne: "cancelled" },
      txRef: { $ne: null },
    }).catch(() => 0),
    Booking.countDocuments({
      $or: [{ vendor: userId }, { guest: userId }],
      escrowStatus: { $in: ["held", "disputed"] },
      status: { $in: ["paid", "confirmed", "checked_in"] },
    }).catch(() => 0),
  ]);
  return { ordersInEscrow: orders, bookingsInEscrow: bookings };
}

/** Unpaid orders/bookings can't go anywhere now — cancel them. */
async function cancelUnpaid(userId) {
  const [o, b] = await Promise.all([
    Order.updateMany(
      { vendor: userId, status: "pending", txRef: null },
      { $set: { status: "cancelled" } },
    ).catch(() => ({ modifiedCount: 0 })),
    Booking.updateMany(
      { vendor: userId, status: "pending" },
      { $set: { status: "cancelled", cancelledBy: "system", cancelReason: "Host account suspended" } },
    ).catch(() => ({ modifiedCount: 0 })),
  ]);
  return { ordersCancelled: o.modifiedCount ?? 0, bookingsCancelled: b.modifiedCount ?? 0 };
}

function noticeEmail({ username, permanent }) {
  const name = String(username ?? "there").replace(/[<>&"]/g, "");
  const body = permanent
    ? "Your SmileBaba Hub account has been closed following a review of reports about it. Your listings have been removed."
    : "Your SmileBaba Hub account has been suspended while we review reports about it. Your listings are hidden for now.";
  return {
    subject: permanent ? "Your SmileBaba Hub account has been closed" : "Your SmileBaba Hub account is suspended",
    text: `Hi ${name},\n\n${body}\n\nIf you think this is a mistake, reply to this email or write to ${SUPPORT}.\n\nSmileBaba Hub`,
    html: `<p>Hi ${name},</p><p>${body}</p><p>If you think this is a mistake, reply to this email or write to <a href="mailto:${SUPPORT}">${SUPPORT}</a>.</p><p>SmileBaba Hub</p>`,
  };
}

// ── PATCH /admin/users/:id/suspend ────────────────────────────────────────
export const suspendUser = async (req, res) => {
  try {
    const reason = clean(req.body?.reason);
    if (reason.length < 3) {
      return res.status(400).json({ message: "Add a short reason (it goes in the audit log)." });
    }
    const user = await loadTarget(req, res);
    if (!user) return;
    if (user.isDeleted) return res.status(400).json({ message: "This account was already removed." });

    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          isSuspended: true,
          isActive: false, // every existing isActive check (login, refresh, OAuth, 2FA) now blocks them
          suspendedAt: new Date(),
          suspendedBy: req.user.userId,
          suspensionReason: reason,
        },
      },
    );
    await cutAccess(user._id);

    const hidden = await Ad.updateMany(
      { postedBy: user._id, isActive: true },
      { $set: { isActive: false, hiddenBySuspension: true } },
    );
    const cancelled = await cancelUnpaid(user._id);
    const money = await openMoney(user._id);

    await audit(req, "suspend", user, reason, { listingsHidden: hidden.modifiedCount, ...cancelled, ...money });
    await closeReport(req, "vendor_suspended", reason);

    if (user.email) {
      deliver({ to: user.email, replyTo: SUPPORT, ...noticeEmail({ username: user.username, permanent: false }) })
        .catch(() => {});
    }

    res.json({
      message: `${user.username ?? "Account"} is suspended.`,
      listingsHidden: hidden.modifiedCount ?? 0,
      ...cancelled,
      ...money,
    });
  } catch (err) {
    console.error("[moderation] suspend:", err);
    res.status(500).json({ message: "Couldn't suspend this account." });
  }
};

// ── PATCH /admin/users/:id/unsuspend ──────────────────────────────────────
export const unsuspendUser = async (req, res) => {
  try {
    const user = await loadTarget(req, res);
    if (!user) return;
    if (user.isDeleted) {
      return res.status(400).json({ message: "Removed accounts can't be restored." });
    }
    if (!user.isSuspended) return res.json({ message: "This account isn't suspended." });

    await User.updateOne(
      { _id: user._id },
      {
        $set: { isSuspended: false, isActive: true, suspensionReason: "" },
        $unset: { suspendedAt: "", suspendedBy: "" },
      },
    );
    const restored = await Ad.updateMany(
      { postedBy: user._id, hiddenBySuspension: true },
      { $set: { isActive: true, hiddenBySuspension: false } },
    );

    await audit(req, "unsuspend", user, clean(req.body?.reason) || "Lifted", {
      listingsRestored: restored.modifiedCount,
    });

    res.json({
      message: `${user.username ?? "Account"} can sign in again.`,
      listingsRestored: restored.modifiedCount ?? 0,
    });
  } catch (err) {
    console.error("[moderation] unsuspend:", err);
    res.status(500).json({ message: "Couldn't lift the suspension." });
  }
};

// ── DELETE /admin/users/:id ───────────────────────────────────────────────
export const removeUserForFraud = async (req, res) => {
  try {
    const reason = clean(req.body?.reason);
    if (reason.length < 3) {
      return res.status(400).json({ message: "Add a short reason (it goes in the audit log)." });
    }
    const user = await loadTarget(req, res);
    if (!user) return;
    if (user.isDeleted) return res.status(400).json({ message: "This account was already removed." });

    // Typing the email is the "are you sure" for something permanent
    const typed = String(req.body?.confirmEmail ?? "").trim().toLowerCase();
    if (!typed || typed !== String(user.email ?? "").toLowerCase()) {
      return res.status(400).json({
        message: "Type the account's email exactly to confirm removal.",
        code: "CONFIRM_EMAIL",
      });
    }

    const originalEmail = user.email;
    const username = user.username;

    // 1. Ban the identity (hashes only) so they can't just sign up again
    const bans = [
      ["email", user.email],
      ["phone", user.phone],
      ["phone", user.whatsapp],
    ]
      .map(([kind, v]) => ({ kind, hash: v ? identityHash(kind, v) : null }))
      .filter((b) => b.hash);
    for (const b of bans) {
      await BannedIdentity.updateOne(
        { kind: b.kind, hash: b.hash },
        { $setOnInsert: { ...b, reason, user: user._id, bannedBy: req.user.userId } },
        { upsert: true },
      ).catch(() => {});
    }

    // 2. Sessions, sockets, push — gone now
    await cutAccess(user._id);

    // 3. Listings down for good
    const removed = await Ad.updateMany(
      { postedBy: user._id },
      {
        $set: {
          isActive: false,
          hiddenBySuspension: false,
          "moderation.status": "rejected",
          "moderation.rejectReason": "Account removed",
          "moderation.reviewedBy": req.user.userId,
          "moderation.reviewedAt": new Date(),
        },
      },
    );
    const cancelled = await cancelUnpaid(user._id);
    const money = await openMoney(user._id);

    // 4. Anonymise the account. The row stays so orders, bookings, ledger
    //    and chat history keep a valid reference.
    const ref = String(user._id).slice(-6);
    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          username: `removed-user-${ref}`,
          email: `removed-${user._id}@deleted.smilebabahub.com`,
          phone: null,
          whatsapp: null,
          profilePicture: null,
          storeName: null,
          storeSlug: null,
          storeBio: null,
          storeBanner: null,
          storeLogo: null,
          momoDetails: null,
          bankDetails: null,
          isActive: false,
          isSuspended: true,
          isDeleted: true,
          removedForFraud: true,
          deletedAt: new Date(),
          suspendedAt: new Date(),
          suspendedBy: req.user.userId,
          suspensionReason: reason,
          "twoFactor.enabled": false,
        },
        $unset: { password: "", "twoFactor.secret": "", "twoFactor.backupCodes": "" },
      },
      { strict: false },
    );

    await audit(req, "remove_fraud", { _id: user._id, email: originalEmail }, reason, {
      listingsRemoved: removed.modifiedCount,
      identitiesBanned: bans.length,
      ...cancelled,
      ...money,
    });
    await closeReport(req, "vendor_suspended", `Account removed: ${reason}`);

    if (originalEmail) {
      deliver({ to: originalEmail, replyTo: SUPPORT, ...noticeEmail({ username, permanent: true }) })
        .catch(() => {});
    }

    res.json({
      message: `${username ?? "Account"} has been removed and can't sign up again with the same email or phone.`,
      listingsRemoved: removed.modifiedCount ?? 0,
      identitiesBanned: bans.length,
      ...cancelled,
      ...money,
      followUp:
        money.ordersInEscrow + money.bookingsInEscrow > 0
          ? "Some paid orders/bookings are still in escrow. Refund the buyers from the Orders/Bookings admin before closing this case."
          : null,
    });
  } catch (err) {
    console.error("[moderation] remove:", err);
    res.status(500).json({ message: "Couldn't remove this account." });
  }
};

// ── GET /admin/users/:id/audit ────────────────────────────────────────────
export const getUserAudit = async (req, res) => {
  try {
    if (!isObjectId(req.params.id)) return res.status(400).json({ message: "Invalid user id" });
    const entries = await AdminAudit.find({ target: req.params.id })
      .sort({ createdAt: -1 })
      .limit(50)
      .populate("admin", "username email")
      .lean();
    res.json({ entries });
  } catch (err) {
    console.error("[moderation] audit:", err);
    res.status(500).json({ message: "Couldn't load the history." });
  }
};
