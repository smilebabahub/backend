// lib/blocks.js
// User blocking — App Store guideline 1.2 / Google Play UGC policy require
// that people can block abusive users. A block is one-way to set but works
// both ways: neither person can message the other, and the blocker no
// longer sees the other's conversation or listings.

import mongoose from "mongoose";
import User from "../models/user.js";

const isId = (v) => mongoose.Types.ObjectId.isValid(String(v ?? ""));

/** Ids I blocked */
export async function blockedByMe(userId) {
  if (!isId(userId)) return [];
  const me = await User.findById(userId).select("+blockedUsers").lean();
  return (me?.blockedUsers ?? []).map(String);
}

/** Ids I blocked plus ids that blocked me — whose content I shouldn't see */
export async function hiddenFor(userId) {
  if (!isId(userId)) return [];
  const [mine, theirs] = await Promise.all([
    blockedByMe(userId),
    User.find({ blockedUsers: userId }).select("_id").limit(5000).lean(),
  ]);
  return [...new Set([...mine, ...theirs.map((u) => String(u._id))])];
}

/** true if either person has blocked the other */
export async function isBlockedEitherWay(a, b) {
  if (!isId(a) || !isId(b)) return false;
  const hit = await User.exists({
    $or: [
      { _id: a, blockedUsers: b },
      { _id: b, blockedUsers: a },
    ],
  });
  return Boolean(hit);
}

export async function blockUser(myId, otherId) {
  if (!isId(otherId) || String(myId) === String(otherId)) return false;
  const exists = await User.exists({ _id: otherId });
  if (!exists) return false;
  await User.updateOne({ _id: myId }, { $addToSet: { blockedUsers: otherId } });
  return true;
}

export async function unblockUser(myId, otherId) {
  if (!isId(otherId)) return false;
  await User.updateOne({ _id: myId }, { $pull: { blockedUsers: otherId } });
  return true;
}
