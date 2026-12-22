// lib/socketHandler.js — AUTHENTICATION
//
// ═══════════════════════════════════════════════════════════════════════
// THE HOLE
// ═══════════════════════════════════════════════════════════════════════
//
// Socket.IO currently trusts whatever the client sends:
//
//     socket.on("register_user", (userId) => {
//       onlineUsers.set(String(userId), socket.id);   // ← any id
//     });
//
//     socket.on("send_message", async (data) => {
//       const { room, sender, receiver, text } = data;
//       await Message.create({ sender, receiver, text });   // ← any sender
//     });
//
// There is no token anywhere in that path. So with a browser console and
// your socket URL, anyone can:
//
//   · Register as any user id and receive their unread counts and
//     new-message notifications
//   · Send messages that appear to come from any vendor
//   · Join any room by guessing buildRoomId, which is a sorted pair of
//     user ids — both of which are returned by your public ad endpoints
//     in `postedBy._id`
//   · Mark other people's messages as read
//   · Delete any message: delete_message checks that sender matches, but
//     the sender is supplied by the caller
//
// Nothing here requires skill. The room id is deterministic and the user
// ids are public.
//
// ═══════════════════════════════════════════════════════════════════════
// THE FIX
// ═══════════════════════════════════════════════════════════════════════
//
// The identity comes from a verified JWT at handshake, and every handler
// reads it from the socket instead of from the payload. The client can
// still send a `sender` field; it's simply ignored.
//
// This is a breaking change for any client that doesn't send a token, so
// deploy the mobile and web socket changes at the same time.

import Message from "../models/chatModel.js";
import User from "../models/user.js";
import { verifyAccessToken, readCookie } from "./authToken.js";
import { sendPush } from "./notify.js";
import {
  maybeNotifyByEmail,
  cancelPendingNotification,
} from "../lib/chatNotifier.js";
import { buildRoomId, isRoomMember, cleanAttachment, shapeMessage } from "../controllers/chatController.js";
import { isBlockedEitherWay } from "./blocks.js";

const isObjectId = (v) => /^[a-f0-9]{24}$/i.test(String(v ?? ""));

// userId → Set<socketId>. A Set, not a single id: the same person on the
// app AND the website used to flip to "offline" as soon as either one
// disconnected. Everything that reads presence only needs .has/.size/.keys.
export const onlineUsers = new Map();

const userRoom = (id) => `user:${id}`;

function addPresence(userId, socketId) {
  const set = onlineUsers.get(userId) ?? new Set();
  const wasOffline = set.size === 0;
  set.add(socketId);
  onlineUsers.set(userId, set);
  return wasOffline;
}
function removePresence(userId, socketId) {
  const set = onlineUsers.get(userId);
  if (!set) return false;
  set.delete(socketId);
  if (set.size === 0) {
    onlineUsers.delete(userId);
    return true; // went offline
  }
  return false;
}
export const isOnline = (userId) => onlineUsers.has(String(userId));

export function getOnlineUsers() {
  return onlineUsers;
}

/**
 * Runs once per connection, before any event handler.
 *
 * A socket that can't prove who it is doesn't get connected at all —
 * which is simpler than checking on every event and forgetting one.
 */
async function authenticateSocket(socket, next) {
  const raw =
    socket.handshake.auth?.token ??
    socket.handshake.headers?.authorization?.replace(/^Bearer\s+/i, "") ??
    readCookie(socket.handshake.headers?.cookie, "accessToken");
  // (?token= in the query string is no longer accepted — URLs get logged.)

  if (!raw || raw === "undefined" || raw === "null") {
    return next(new Error("UNAUTHORISED"));
  }

  try {
    // Same check as every REST route: signature, expiry, tokenVersion,
    // logout blacklist, and "is this a user token at all".
    const decoded = await verifyAccessToken(String(raw));
    socket.userId = decoded.userId;
    return next();
  } catch {
    return next(new Error("UNAUTHORISED"));
  }
}

/** Only rooms this socket is actually part of. */
function ownsRoom(socket, room) {
  return isRoomMember(room, socket.userId);
}

/**
 * A chat message is short. Fifty a minute is far more than a person
 * types and far less than a script sends.
 */
const RATE = { windowMs: 60_000, max: 50 };


export function registerSocketHandlers(io) {
  io.use(authenticateSocket);

  io.on("connection", (socket) => {
    const myId = socket.userId;

    // ── Presence ────────────────────────────────────────────────────
    // No register_user event any more. The token said who this is, so
    // registering is automatic and can't be spoofed.
    socket.join(userRoom(myId));
    if (addPresence(myId, socket.id)) {
      socket.broadcast.emit("user_online", { userId: myId });
    }
    // Full list only to the socket that just connected, not to everyone
    // on every connect (that was O(n²) traffic and leaked who's online).
    socket.emit("online_users", Array.from(onlineUsers.keys()));

    // Kept so older clients that still emit it don't error. It does
    // nothing — the identity is already set.
    socket.on("register_user", () => {
      socket.emit("registered", { userId: myId });
    });

    // ── Join room ───────────────────────────────────────────────────
    socket.on("join_room", ({ otherId } = {}) => {
      if (!isObjectId(otherId) || String(otherId) === myId) return;

      // Built from the verified id, not from anything the client sent,
      // so nobody can join a room they aren't in
      const room = buildRoomId(myId, otherId);
      socket.join(room);
      socket.emit("room_joined", { room });
    });

    // ── Send ────────────────────────────────────────────────────────
    // Same code path as POST /chat/messages (deliverChatMessage), so a
    // message sent over REST and one sent over the socket behave the same.
    socket.on("send_message", async (data, ack) => {
      const reply = typeof ack === "function" ? ack : () => {};
      const result = await deliverChatMessage({
        senderId: myId,
        receiver: data?.receiver,
        text: data?.text,
        attachment: data?.attachment,
        clientId: data?.clientId,
      });
      if (!result.ok) {
        socket.emit("error", { message: result.message });
        reply({ ok: false, message: result.message, code: result.code });
        return;
      }
      // The sender may not have joined the room yet on a reconnect
      socket.join(result.message.room);
      reply({ ok: true, message: result.message });
    });

    // ── Typing ──────────────────────────────────────────────────────
    socket.on("typing", ({ room }) => {
      if (!ownsRoom(socket, room)) return;
      socket.to(room).emit("user_typing", { userId: myId });
    });

    socket.on("stop_typing", ({ room }) => {
      if (!ownsRoom(socket, room)) return;
      socket.to(room).emit("user_stop_typing", { userId: myId });
    });

    // ── Mark read ───────────────────────────────────────────────────
    socket.on("mark_read", async ({ room }) => {
      try {
        if (!ownsRoom(socket, room)) return;

        // receiver: myId means you can only ever mark your own messages
        // read, whatever room you name
        await Message.updateMany(
          { room, receiver: myId, readBy: { $ne: myId } },
          { $addToSet: { readBy: myId } },
        );
        io.to(room).emit("messages_read", { room, userId: myId });

        const unreadCount = await Message.countDocuments({
          receiver: myId,
          readBy: { $ne: myId },
          deleted: false,
          deletedFor: { $ne: myId },
        });
        socket.emit("unread_count", { count: unreadCount });

        cancelPendingNotification?.(myId);
      } catch (error) {
        console.error("mark_read error:", error.message);
      }
    });

    // ── Edit ────────────────────────────────────────────────────────
    socket.on("edit_message", async ({ messageId, newText }) => {
      try {
        if (!newText?.trim()) return;

        // The ownership check is in the query, so there's no window
        // between reading and writing
        const message = await Message.findOneAndUpdate(
          { _id: messageId, sender: myId, deleted: false },
          { text: String(newText).trim().slice(0, 4000), edited: true },
          { new: true },
        );
        if (!message) return;

        io.to(message.room).emit("message_edited", {
          _id: message._id,
          room: message.room,
          text: message.text,
          edited: true,
        });
      } catch (error) {
        console.error("edit_message error:", error.message);
      }
    });

    // ── Delete for everyone ─────────────────────────────────────────
    socket.on("delete_message", async ({ messageId }) => {
      try {
        const message = await Message.findOneAndUpdate(
          { _id: messageId, sender: myId },
          { deleted: true, text: "This message was deleted" },
          { new: true },
        );
        if (!message) return;

        io.to(message.room).emit("message_deleted", {
          _id: message._id,
          room: message.room,
          deleted: true,
          text: message.text,
        });
      } catch (error) {
        console.error("delete_message error:", error.message);
      }
    });

    // ── Delete for me ───────────────────────────────────────────────
    socket.on("delete_for_me", async ({ messageId }) => {
      try {
        // Only in a room you're part of — otherwise this is a way to
        // probe which message ids exist
        const message = await Message.findById(messageId).select("room").lean();
        if (!message || !isRoomMember(message.room, myId)) return;

        await Message.findByIdAndUpdate(messageId, {
          $addToSet: { deletedFor: myId },
        });
        socket.emit("message_deleted_for_me", { messageId });
      } catch (error) {
        console.error("delete_for_me error:", error.message);
      }
    });

    // ── Delete a whole conversation, for me ─────────────────────────
    socket.on("delete_chat", async ({ room }) => {
      try {
        if (!ownsRoom(socket, room)) return;
        await Message.updateMany({ room }, { $addToSet: { deletedFor: myId } });
        socket.emit("chat_deleted", { room });
      } catch (error) {
        console.error("delete_chat error:", error.message);
      }
    });

    // ── Reactions ───────────────────────────────────────────────────
    socket.on("react_message", ({ room, messageId, emoji }) => {
      if (!ownsRoom(socket, room)) return;
      io.to(room).emit("message_reaction", { messageId, emoji, userId: myId });
    });

    // ── Disconnect ──────────────────────────────────────────────────
    socket.on("disconnect", () => {
      // Only remove if this is still the current socket — a reconnect
      // can otherwise delete the entry the new socket just made
      if (removePresence(myId, socket.id)) {
        io.emit("user_offline", { userId: myId });
      }
    });
  });
}

// ═══════════════════════════════════════════════════════════════════════
// ONE WAY TO SEND A MESSAGE
//
// Used by the socket event above AND by POST /chat/messages. The REST
// route is what keeps chat working when a phone can't hold a websocket
// open (mobile data, captive Wi-Fi, an app build with an old socket
// client, Render waking up). Same checks, same storage, same push.
// ═══════════════════════════════════════════════════════════════════════

// Per user, shared by socket and REST, so switching transport doesn't
// reset the limit.
const sendCounters = new Map(); // userId -> { start, count }
function userUnderRateLimit(userId) {
  const now = Date.now();
  let c = sendCounters.get(userId);
  if (!c || now - c.start > RATE.windowMs) {
    c = { start: now, count: 0 };
    sendCounters.set(userId, c);
  }
  c.count += 1;
  if (sendCounters.size > 50_000) sendCounters.clear(); // never grow unbounded
  return c.count <= RATE.max;
}

/**
 * @returns {Promise<{ok:true, message:object} | {ok:false, status:number, code:string, message:string}>}
 */
export async function deliverChatMessage({ senderId, receiver, text, attachment, clientId }) {
  const myId = String(senderId ?? "");
  try {
    const att = cleanAttachment(attachment);
    const body = typeof text === "string" ? text.trim() : "";
    // A photo on its own is a valid message
    if (!isObjectId(myId) || !isObjectId(receiver) || (!body && !att)) {
      return { ok: false, status: 400, code: "BAD_MESSAGE", message: "Message not sent." };
    }
    if (String(receiver) === myId) {
      return { ok: false, status: 400, code: "SELF", message: "You can't message yourself." };
    }
    if (!userUnderRateLimit(myId)) {
      return { ok: false, status: 429, code: "RATE_LIMIT", message: "Slow down a moment." };
    }

    // Suspended / removed accounts can't receive (or be used to send)
    const [me, them] = await Promise.all([
      User.findById(myId).select("_id isSuspended").lean(),
      User.findById(receiver).select("_id isSuspended").lean(),
    ]);
    if (!me || me.isSuspended) {
      return { ok: false, status: 403, code: "SUSPENDED", message: "Your account can't send messages." };
    }
    if (!them || them.isSuspended) {
      return { ok: false, status: 404, code: "NO_RECIPIENT", message: "This account is no longer available." };
    }
    // Blocked either way → no delivery. Same wording both ways so the
    // blocked person isn't told who blocked them.
    if (await isBlockedEitherWay(myId, receiver)) {
      return { ok: false, status: 403, code: "BLOCKED", message: "You can't message this account." };
    }

    // Derived, never taken from the payload.
    const room = buildRoomId(myId, receiver);

    const msg = await Message.create({
      room,
      sender: myId,
      receiver,
      text: (body || "📷 Photo").slice(0, 4000),
      attachment: att ? { url: att, type: "image" } : undefined,
      readBy: [myId],
    });

    const populated = await msg.populate([
      { path: "sender", select: "username profilePicture" },
      { path: "receiver", select: "username profilePicture" },
    ]);
    const shaped = shapeMessage(populated);
    // Lets the client swap its "sending…" bubble for the real one
    if (typeof clientId === "string" && clientId.length <= 64) shaped.clientId = clientId;

    if (_io) {
      _io.to(room).emit("receive_message", shaped);
      // Also to each party's personal room: a phone that is connected but
      // hasn't joined this room (e.g. on the Messages list) still updates.
      _io.to(userRoom(receiver)).except(room).emit("receive_message", shaped);
    }

    const receiverOnline = isOnline(receiver);
    if (receiverOnline && _io) {
      const unreadCount = await Message.countDocuments({
        receiver: msg.receiver,
        readBy: { $ne: String(receiver) },
        deleted: false,
        deletedFor: { $ne: String(receiver) },
      });
      _io.to(userRoom(receiver)).emit("unread_count", { count: unreadCount });
      _io.to(userRoom(receiver)).emit("new_message_notification", {
        room,
        from: myId,
        preview: (body || "📷 Photo").slice(0, 60),
      });
    }

    maybeNotifyByEmail({
      receiverId: receiver,
      senderId: myId,
      isReceiverOnline: receiverOnline,
    });

    // Phone push when they're not in the app
    if (!receiverOnline) {
      const name = populated.sender?.username ?? "New message";
      sendPush({
        userId: receiver,
        title: name,
        body: (body || "📷 Photo").slice(0, 120),
        data: { url: `/chat/${myId}?name=${encodeURIComponent(name)}`, type: "chat", room },
        channelId: "chat",
      }).catch((e) => console.warn("[chat push]", e.message));
    }

    return { ok: true, message: shaped };
  } catch (error) {
    console.error("deliverChatMessage error:", error.message);
    return { ok: false, status: 500, code: "SEND_FAILED", message: "Failed to send message" };
  }
}

export function notifyUser(io, userId, event, data = {}) {
  io.to(userRoom(String(userId))).emit(event, data);
}

let _io = null;

export function setIO(io) {
  _io = io;
}

export function pushToUser(userId, event, data = {}) {
  if (!_io || !userId) return;
  // Every device the user has open, not just the last one to connect
  _io.to(userRoom(String(userId))).emit(event, data);
}

// ═══════════════════════════════════════════════════════════════════════
// CLIENT CHANGES — DEPLOY THESE TOGETHER
//
// The server now rejects a socket with no token, so an old client stops
// connecting the moment this ships.
// ═══════════════════════════════════════════════════════════════════════
//
// mobile/src/lib/chat/useChat.ts:
/*
    

    

    const socket = io(SOCKET_URL, {
      transports: ["websocket"],
      auth: { token },            // ← the handshake reads this
      reconnection: true,
    });

    // register_user is no longer needed — the token identifies you.
    // Leaving it in is harmless.

    // join_room no longer takes myId
    socket.emit("join_room", { otherId });

    // send_message no longer takes sender
    socket.emit("send_message", { receiver, text, attachment });

    // typing / stop_typing / mark_read no longer take userId
    socket.emit("typing", { room });
    socket.emit("mark_read", { room });

    // edit / delete no longer take sender or userId
    socket.emit("edit_message", { messageId, newText });
    socket.emit("delete_message", { messageId });
    socket.emit("delete_for_me", { messageId });
*/
//
// client/src/components/Chat/ChatNavBadge.tsx and the web useChat:
/*
    import { safeStorage } from "@/src/utils/safeStorage";

    const socket = io(SOCKET_URL, {
      withCredentials: true,
      auth: { token: safeStorage.get("accessToken") },
      transports: ["websocket", "polling"],
    });
*/
//
// And handle rejection, so a logged-out user sees something sensible
// rather than a silent dead socket:
/*
    socket.on("connect_error", (err) => {
      if (err.message === "UNAUTHORISED") {
        // Token expired. The axios interceptor will refresh on the next
        // request; reconnecting then will succeed.
        setConnected(false);
      }
    });
*/
//
// The token expires. When it does the socket drops and won't reconnect
// until a fresh one exists, so reconnect after a refresh:
/*
    // wherever the new token is stored
    socketRef.current?.disconnect();
    socketRef.current?.io.opts && (socketRef.current.io.opts.auth = { token: newToken });
    socketRef.current?.connect();
*/

/** Drop every open socket for this user (used when an account is suspended). */
export function disconnectUser(userId) {
  if (!_io || !userId) return;
  try {
    _io.in(userRoom(String(userId))).disconnectSockets(true);
  } catch (e) {
    console.warn("[socket] disconnectUser:", e.message);
  }
}
