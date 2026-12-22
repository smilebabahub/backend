// models/appSetting.js — small admin-editable settings (key → value).
import mongoose from "mongoose";
const schema = new mongoose.Schema(
  { key: { type: String, required: true, unique: true }, value: mongoose.Schema.Types.Mixed },
  { timestamps: true },
);
export default mongoose.models.AppSetting || mongoose.model("AppSetting", schema);
