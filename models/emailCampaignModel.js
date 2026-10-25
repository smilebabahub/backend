// models/emailCampaignModel.js
//
// One bulk email (a "campaign"). The request that creates it returns at
// once; lib/campaignRunner.js works through the audience in batches and
// saves progress here after every batch, so a restart (Render deploys,
// free-tier sleep) resumes where it stopped instead of starting over or
// silently giving up — which is what the old in-request loop did.

import mongoose from "mongoose";

const emailCampaignSchema = new mongoose.Schema(
  {
    subject: { type: String, required: true, maxlength: 150 },
    message: { type: String, required: true, maxlength: 10_000 },
    ctaLabel: { type: String, default: "", maxlength: 40 },
    ctaUrl: { type: String, default: "", maxlength: 500 },

    audience: {
      segment: {
        type: String,
        enum: ["all", "users", "vendors", "buyers", "subscribers", "marketers", "test"],
        default: "all",
      },
      country: { type: String, default: "" },
      testEmail: { type: String, default: "" },
    },

    status: {
      type: String,
      enum: ["sending", "paused", "completed", "failed", "cancelled"],
      default: "sending",
      index: true,
    },
    // Set when the email plan's daily limit is hit; the runner picks the
    // campaign up again after this time.
    resumeAfter: { type: Date, default: null },

    total: { type: Number, default: 0 },
    sent: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
    skipped: { type: Number, default: 0 },

    lastRecipientId: { type: mongoose.Schema.Types.ObjectId, default: null },
    lastError: { type: String, default: "" },

    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    startedAt: Date,
    completedAt: Date,
  },
  { timestamps: true },
);

emailCampaignSchema.index({ createdAt: -1 });

export default mongoose.models.EmailCampaign ||
  mongoose.model("EmailCampaign", emailCampaignSchema);
