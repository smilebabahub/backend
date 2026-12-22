// controllers/chatController.js
// REST handlers for chat history, room lookup, and unread counts.
// Real-time messaging is handled separately in socketHandler.js.

import Message from "../models/chatModel.js";
import User from "../models/user.js";
import mongoose from "mongoose";
import { blockedByMe, isBlockedEitherWay, blockUser, unblockUser } from "../lib/blocks.js";

// ── Deterministic room name for two users ─────────────────────────────────────
// Always produces the same string regardless of which user calls first.
export function buildRoomId(userAId, userBId) {
  const ids = [String(userAId), String(userBId)].sort();
  return `room_${ids[0]}_${ids[1]}`;
}

const isObjectId = (v) => /^[a-f0-9]{24}$/i.test(String(v ?? ""));

/**
 * Only https Cloudinary images, as a plain URL string. The schema stores
 * { url, type, name }, but clients send and render a string — sending a
 * string made Mongoose throw (every photo failed) and the empty default
 * object made the app draw a blank image under EVERY text message.
 */
export function cleanAttachment(a) {
  const url = typeof a === "string" ? a : a?.url;
  if (typeof url !== "string") return null;
  if (!/^https:\/\/res\.cloudinary\.com\/[^\s"'<>]+$/i.test(url)) return null;
  return url.slice(0, 1000);
}

/** The shape every client gets: attachment is a URL string or null. */
export function shapeMessage(m) {
  if (!m) return m;
  const o = typeof m.toObject === "function" ? m.toObject() : { ...m };
  o.attachment = cleanAttachment(o.attachment);
  return o;
}

/**
 * True only if `room` is a well-formed room id with `userId` as one of the
 * two parties. Exact segment match — not a substring check.
 */
export function isRoomMember(room, userId) {
  if (typeof room !== "string") return false;
  const m = room.match(/^room_([a-f0-9]{24})_([a-f0-9]{24})$/i);
  if (!m) return false;
  const me = String(userId);
  return m[1] === me || m[2] === me;
}

// ── GET /chat/room/:otherUserId ───────────────────────────────────────────────
// Returns or creates a room ID for the two users, plus the last 50 messages.
export const getOrCreateRoom = async (req, res) => {
  try {
    const myId      = String(req.user.userId);
    const otherId   = String(req.params.otherUserId);

    // The app used to pass a room id ("room_a_b") here from the Messages
    // list; that built a nonexistent room and every send then failed.
    if (!isObjectId(otherId)) {
      return res.status(400).json({ message: "Invalid user", code: "BAD_USER_ID" });
    }
    if (myId === otherId) {
      return res.status(400).json({ message: "Cannot chat with yourself" });
    }

    // Who they're talking to — the app used to show "Seller" because it
    // only knew the name if the previous screen passed it along.
    const other = await User.findById(otherId)
      .select("username storeName profilePicture storeLogo isSuspended isDeleted role")
      .lean();
    if (!other) {
      return res.status(404).json({ message: "This account no longer exists.", code: "NO_USER" });
    }
    const otherUser = {
      _id: String(other._id),
      username: other.isDeleted ? "Removed account" : (other.storeName || other.username || "SmileBaba user"),
      profilePicture: other.isDeleted ? null : (other.profilePicture || other.storeLogo || null),
      isVendor: other.role === "vendor",
      unavailable: Boolean(other.isSuspended || other.isDeleted),
    };
    // blockedByMe → show "Unblock"; blocked (either way) → no composer
    const [mine, eitherWay] = await Promise.all([
      blockedByMe(myId),
      isBlockedEitherWay(myId, otherId),
    ]);
    otherUser.blockedByMe = mine.includes(otherId);
    otherUser.blocked = eitherWay;

    const room = buildRoomId(myId, otherId);

    // Fetch recent messages (newest first, then reverse for display)
    const messages = await Message
      .find({
        room,
        deletedFor: { $ne: myId },   // exclude messages I deleted for myself
        deleted:    false,
      })
      .sort({ createdAt: -1 })
      .limit(50)
      .populate("sender",   "username profilePicture")
      .populate("receiver", "username profilePicture")
      .lean();

    // Mark unread messages (sent by other user) as read
    await Message.updateMany(
      { room, receiver: myId, readBy: { $ne: myId } },
      { $addToSet: { readBy: myId } }
    );

    res.status(200).json({
      room,
      otherUser,
      messages: messages.reverse().map(shapeMessage),
    });
  } catch (error) {
    console.error("getOrCreateRoom error:", error);
    res.status(500).json({ message: "Failed to load chat" });
  }
};

// ── GET /chat/conversations ───────────────────────────────────────────────────
// Returns a list of all conversations for the current user,
// with the last message and unread count for each.
export const getConversations = async (req, res) => {
  try {
    const myId = String(req.user.userId);

    // Get the latest message from each room this user participates in
    const conversations = await Message.aggregate([
      {
        $match: {
          $or: [{ sender: new mongoose.Types.ObjectId(myId) }, { receiver: new mongoose.Types.ObjectId(myId) }],
          deleted:    false,
          deletedFor: { $ne: myId },
        },
      },
      { $sort: { createdAt: -1 } },
      {
        $group: {
          _id:         "$room",
          lastMessage: { $first: "$$ROOT" },
          unread: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: [{ $toString: "$receiver" }, myId] },
                    { $not: { $in: [myId, "$readBy"] } },
                  ],
                },
                1,
                0,
              ],
            },
          },
        },
      },
      { $sort: { "lastMessage.createdAt": -1 } },
      { $limit: 30 },
    ]);

    // Populate sender/receiver on the last message
    await Message.populate(conversations, [
      { path: "lastMessage.sender",   select: "username profilePicture", model: "User" },
      { path: "lastMessage.receiver", select: "username profilePicture", model: "User" },
    ]);

    // Add what list screens actually need, so clients don't have to work
    // out "the other person" themselves: otherUser, unreadCount, updatedAt.
    const shaped = conversations.map((c) => {
      const lm = c.lastMessage ?? {};
      const senderId = String(lm.sender?._id ?? lm.sender ?? "");
      const other = senderId === myId ? lm.receiver : lm.sender;
      return {
        ...c,
        lastMessage: shapeMessage(lm),
        otherUser: other && typeof other === "object"
          ? { _id: String(other._id), username: other.username ?? "User", profilePicture: other.profilePicture ?? "" }
          : null,
        unreadCount: c.unread ?? 0,
        updatedAt: lm.createdAt,
      };
    });

    // Hide conversations with people I've blocked
    const blocked = new Set(await blockedByMe(myId));
    res.status(200).json({
      conversations: blocked.size
        ? shaped.filter((c) => !c.otherUser || !blocked.has(String(c.otherUser._id)))
        : shaped,
    });
  } catch (error) {
    console.error("getConversations error:", error);
    res.status(500).json({ message: "Failed to load conversations" });
  }
};

// ── GET /chat/messages/:room ──────────────────────────────────────────────────
// Paginated message history for a room (cursor-based).
export const getRoomMessages = async (req, res) => {
  try {
    const myId    = String(req.user.userId);
    const { room } = req.params;
    const before  = req.query.before;   // ISO timestamp cursor

    // Room ids are two user ids, and user ids are public on every ad. This
    // check is what stops anyone reading anyone else's conversation.
    if (!isRoomMember(room, myId)) {
      return res.status(403).json({ message: "Not your conversation" });
    }
    const n       = Number.parseInt(String(req.query.limit ?? "30"), 10);
    const limit   = Number.isFinite(n) && n > 0 ? Math.min(n, 100) : 30;

    const filter = {
      room,
      deletedFor: { $ne: myId },
      deleted:    false,
    };

    // ?after=ISO — only what arrived since then, oldest first. The app
    // polls with this when the live socket is down, so new messages still
    // show up within a few seconds.
    const after = req.query.after;
    if (after) {
      const d = new Date(String(after));
      if (isNaN(d.getTime())) return res.status(400).json({ message: "Bad cursor" });
      filter.createdAt = { $gt: d };
      const fresh = await Message.find(filter)
        .sort({ createdAt: 1 })
        .limit(limit)
        .populate("sender",   "username profilePicture")
        .populate("receiver", "username profilePicture")
        .lean();
      return res.status(200).json({
        messages: fresh.map(shapeMessage),
        hasMore: fresh.length === limit,
      });
    }

    if (before) {
      const d = new Date(String(before));
      if (!isNaN(d.getTime())) filter.createdAt = { $lt: d };
    }

    const messages = await Message
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(limit)
      .populate("sender",   "username profilePicture")
      .populate("receiver", "username profilePicture")
      .lean();

    res.status(200).json({
      messages:  messages.reverse().map(shapeMessage),
      hasMore:   messages.length === limit,
    });
  } catch (error) {
    console.error("getRoomMessages error:", error);
    res.status(500).json({ message: "Failed to load messages" });
  }
};

// ── POST /chat/read/:room ─────────────────────────────────────────────────────
// Marks the other person's messages as read. REST twin of the socket's
// mark_read, for when the socket is down.
export const markRoomRead = async (req, res) => {
  try {
    const myId = String(req.user.userId);
    const { room } = req.params;
    if (!isRoomMember(room, myId)) {
      return res.status(403).json({ message: "Not your conversation" });
    }
    const r = await Message.updateMany(
      { room, receiver: myId, readBy: { $ne: myId } },
      { $addToSet: { readBy: myId } },
    );
    res.json({ updated: r.modifiedCount ?? 0 });
  } catch (error) {
    console.error("markRoomRead error:", error);
    res.status(500).json({ message: "Failed to mark read" });
  }
};

// ── DELETE /chat/conversation/:room ──────────────────────────────────────────
// Soft-deletes all messages in a room FOR THE CURRENT USER ONLY.
export const deleteConversation = async (req, res) => {
  try {
    const myId = String(req.user.userId);
    if (!isRoomMember(req.params.room, myId)) {
      return res.status(403).json({ message: "Not your conversation" });
    }
    await Message.updateMany(
      { room: req.params.room },
      { $addToSet: { deletedFor: myId } }
    );
    res.status(200).json({ message: "Conversation cleared" });
  } catch (error) {
    console.error("deleteConversation error:", error);
    res.status(500).json({ message: "Failed to delete conversation" });
  }
};

// ── GET /chat/unread ──────────────────────────────────────────────────────────
// Total unread message count across all conversations.
export const getUnreadCount = async (req, res) => {
  try {
    const myId  = String(req.user.userId);
    const count = await Message.countDocuments({
      receiver:   new mongoose.Types.ObjectId(myId),
      readBy:     { $ne: myId },
      deleted:    false,
      deletedFor: { $ne: myId },
    });
    res.status(200).json({ unread: count });
  } catch (error) {
    res.status(500).json({ message: "Failed to get unread count" });
  }
};

// ── Blocking (App Store 1.2 / Play UGC policy) ────────────────────────────────
// POST   /chat/block/:userId   block
// DELETE /chat/block/:userId   unblock
// GET    /chat/blocked         who I've blocked
export const blockUserHandler = async (req, res) => {
  try {
    const ok = await blockUser(req.user.userId, req.params.userId);
    if (!ok) return res.status(400).json({ message: "Couldn't block this account." });
    res.json({ blocked: true });
  } catch (e) {
    console.error("block error:", e);
    res.status(500).json({ message: "Couldn't block this account." });
  }
};

export const unblockUserHandler = async (req, res) => {
  try {
    await unblockUser(req.user.userId, req.params.userId);
    res.json({ blocked: false });
  } catch (e) {
    console.error("unblock error:", e);
    res.status(500).json({ message: "Couldn't unblock this account." });
  }
};

export const listBlocked = async (req, res) => {
  try {
    const ids = await blockedByMe(req.user.userId);
    const users = ids.length
      ? await User.find({ _id: { $in: ids } }).select("username storeName profilePicture").lean()
      : [];
    res.json({
      users: users.map((u) => ({
        _id: String(u._id),
        username: u.storeName || u.username || "SmileBaba user",
        profilePicture: u.profilePicture || null,
      })),
    });
  } catch (e) {
    console.error("listBlocked error:", e);
    res.status(500).json({ message: "Couldn't load blocked accounts." });
  }
};
