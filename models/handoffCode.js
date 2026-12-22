// models/handoffCode.js — one-time "you're already signed in on the app"
// codes for opening the website (Send Money, Global checkout…).
// Only a SHA-256 of the code is stored; Mongo deletes rows after expiry.
import mongoose from "mongoose";

const handoffSchema = new mongoose.Schema({
  hash: { type: String, required: true, unique: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  tv: { type: Number, default: 0 }, // tokenVersion when issued
  next: { type: String, default: "/" },
  expiresAt: { type: Date, required: true },
});
handoffSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.models.HandoffCode || mongoose.model("HandoffCode", handoffSchema);
