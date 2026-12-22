// routes/chatRoute.js
import express from "express";
import authMiddleware from "../middleware/authMiddleWare.js";
import {
  getOrCreateRoom,
  getConversations,
  getRoomMessages,
  deleteConversation,
  getUnreadCount,
  markRoomRead,
  blockUserHandler,
  unblockUserHandler,
  listBlocked,
} from "../controllers/chatController.js";
import { deliverChatMessage } from "../lib/socketHandler.js";

const router = express.Router();

// All chat routes require authentication
router.use(authMiddleware);

// GET /chat/conversations       — list all conversations with last message + unread count
router.get("/conversations", getConversations);

// GET /chat/unread               — total unread count badge
router.get("/unread", getUnreadCount);

// GET /chat/room/:otherUserId    — get or create room, returns room id + messages
router.get("/room/:otherUserId", getOrCreateRoom);

// POST /chat/messages            — send a message over plain HTTPS
// The app uses this whenever the live socket isn't connected, so a
// message never fails just because the websocket couldn't open. Same
// code path as the socket's send_message (validation, rate limit,
// storage, live delivery to the other person, push/email).
router.post("/messages", async (req, res) => {
  const result = await deliverChatMessage({
    senderId: req.user.userId,
    receiver: req.body?.receiver,
    text: req.body?.text,
    attachment: req.body?.attachment,
    clientId: req.body?.clientId,
  });
  if (!result.ok) {
    return res.status(result.status).json({ message: result.message, code: result.code });
  }
  res.status(201).json({ message: result.message });
});

// GET /chat/messages/:room       — paginated older messages (cursor-based)
router.get("/messages/:room", getRoomMessages);

// POST /chat/read/:room          — mark the other person's messages read
router.post("/read/:room", markRoomRead);

// DELETE /chat/conversation/:room — soft-delete all messages in a room for self
router.delete("/conversation/:room", deleteConversation);

// Blocking — required by App Store 1.2 and Google Play's UGC policy
router.get("/blocked", listBlocked);
router.post("/block/:userId", blockUserHandler);
router.delete("/block/:userId", unblockUserHandler);

export default router;
