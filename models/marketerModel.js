// models/marketer.js
import mongoose from "mongoose";

const commissionSchema = new mongoose.Schema(
  {
    vendor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    planId: { type: String, required: true },
    billingCycle: { type: String, required: true },
    originalAmount: { type: Number, required: true }, // full price before discount
    discountAmount: { type: Number, required: true }, // 15% off given to vendor
    commission: { type: Number, required: true }, // marketer earns 15% of original
    currency: { type: String, required: true },
    txRef: { type: String, required: true },
    paidOut: { type: Boolean, default: false },
    paidOutAt: { type: Date, default: null },
    payoutRef: { type: String, default: null },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: true },
);

const marketerSchema = new mongoose.Schema(
  {
    // ── Identity ──────────────────────────────────────────────────────────
    name: { type: String, required: true, trim: true },
    // Decides the one currency their dashboard shows (set from the phone's
    // country code at sign-up; older accounts fall back to the phone)
    country: { type: String, enum: ["Ghana", "Nigeria"], default: undefined },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    phone: { type: String, required: true },
    password: { type: String, required: true },

    // ── Referral ──────────────────────────────────────────────────────────
    referralCode: {
      type: String,
      unique: true,
      uppercase: true,
      // Generated on save — e.g. "SMB-KWAME-4X9Z"
    },

    // ── Stats ─────────────────────────────────────────────────────────────
    totalReferrals: { type: Number, default: 0 }, // vendors who used the code
    activeReferrals: { type: Number, default: 0 }, // vendors with active subscriptions
    totalEarningsGHS: { type: Number, default: 0 },
    totalEarningsNGN: { type: Number, default: 0 },
    pendingPayoutGHS: { type: Number, default: 0 },
    pendingPayoutNGN: { type: Number, default: 0 },

    // ── Commission history ─────────────────────────────────────────────────
    commissions: [commissionSchema],

    // ── Payouts made (admin "mark paid") — the paper trail ────────────────
    payouts: [
      {
        amount: { type: Number, required: true },
        currency: { type: String, enum: ["GHS", "NGN"], required: true },
        commissions: { type: Number, default: 0 }, // how many commission rows it covered
        reference: { type: String, default: "" }, // MoMo / bank reference
        by: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        at: { type: Date, default: Date.now },
      },
    ],

    // ── Payout details ─────────────────────────────────────────────────────
    payoutMethod: {
      type: String,
      enum: ["momo", "bank", ""],
      default: "",
    },
    payoutDetails: {
      accountName: { type: String, default: "" },
      accountNumber: { type: String, default: "" },
      bankOrNetwork: { type: String, default: "" },
    },

    isActive: { type: Boolean, default: true },
    // Unsubscribe link in campaign emails
    emailMarketingOptOut: { type: Boolean, default: false },
    lastLogin: { type: Date, default: null },
  },
  { timestamps: true },
);

// ── Auto-generate referral code before first save ──────────────────────────
marketerSchema.pre("save", async function () {
  if (this.referralCode) return; // already set — nothing to do

  const base = this.name
    .split(" ")[0]
    .toUpperCase()
    .replace(/[^A-Z]/g, "")
    .slice(0, 6);
  // Unguessable enough that nobody stumbles on someone else's code
  const random = (await import("crypto")).randomBytes(3).toString("hex").toUpperCase().slice(0, 5);
  this.referralCode = `SMB-${base || "PARTNER"}-${random}`;
});

const Marketer =
  mongoose.models.Marketer || mongoose.model("Marketer", marketerSchema);

export default Marketer;
