// models/adminAuditModel.js
//
// Who did what to whom, for admin actions that affect someone else's
// account. Written by the moderation controller; read on the admin user
// page. Never deleted by the app.

import mongoose from "mongoose";

const adminAuditSchema = new mongoose.Schema(
  {
    admin: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    action: {
      type: String,
      enum: ["suspend", "unsuspend", "remove_fraud", "onboard_host", "host_listing", "host_invite"],
      required: true,
    },
    target: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    targetEmail: { type: String, default: "" }, // kept: the account itself gets anonymised
    reason: { type: String, default: "", maxlength: 500 },
    report: { type: mongoose.Schema.Types.ObjectId, ref: "Report", default: null },
    meta: { type: mongoose.Schema.Types.Mixed, default: {} },
    ip: { type: String, default: "" },
  },
  { timestamps: true },
);

adminAuditSchema.index({ target: 1, createdAt: -1 });

export default mongoose.models.AdminAudit || mongoose.model("AdminAudit", adminAuditSchema);
