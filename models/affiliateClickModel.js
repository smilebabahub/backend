// models/affiliateClickModel.js
//
// One row per "Buy on AliExpress" tap. Lets the admin see which products
// send people to AliExpress, next to the commission AliExpress reports.
// No IP addresses are stored — only a salted hash, to count unique people.
// Rows delete themselves after 180 days.

import mongoose from "mongoose";

const affiliateClickSchema = new mongoose.Schema(
  {
    productId: { type: String, required: true, maxlength: 24, index: true },
    title: { type: String, default: "", maxlength: 200 },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    country: { type: String, enum: ["Ghana", "Nigeria", "Other"], default: "Other" },
    platform: { type: String, enum: ["app", "web"], default: "web" },
    visitor: { type: String, default: "", maxlength: 64 }, // salted hash of IP + UA
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

affiliateClickSchema.index({ createdAt: 1 }, { expireAfterSeconds: 180 * 24 * 3600 });

export default mongoose.models.AffiliateClick ||
  mongoose.model("AffiliateClick", affiliateClickSchema);
