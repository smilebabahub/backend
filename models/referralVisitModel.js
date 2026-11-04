// models/referralVisitModel.js
//
// One row per person per day who opened a marketer's referral link.
// Lets the marketer dashboard show "link opened → signed up → paid".
// No IP stored — a salted hash only. Rows expire after a year.

import mongoose from "mongoose";

const referralVisitSchema = new mongoose.Schema(
  {
    marketer: { type: mongoose.Schema.Types.ObjectId, ref: "Marketer", required: true },
    visitor: { type: String, required: true, maxlength: 64 },
    day: { type: String, required: true, maxlength: 10 }, // YYYY-MM-DD
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

referralVisitSchema.index({ marketer: 1, visitor: 1, day: 1 }, { unique: true });
referralVisitSchema.index({ createdAt: 1 }, { expireAfterSeconds: 365 * 24 * 3600 });

export default mongoose.models.ReferralVisit ||
  mongoose.model("ReferralVisit", referralVisitSchema);
