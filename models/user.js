// models/User.js
// Complete User model for SmileBaba Hub.
// Includes all vendor settings fields written by PATCH /auth/* endpoints.

import mongoose from "mongoose";

const { Schema } = mongoose;

// ── Sub-schemas ────────────────────────────────────────────────────────────

const subscriptionSchema = new Schema(
  {
    plan: { type: String, default: null },
    billingCycle: {
      type: String,
      enum: ["monthly", "yearly", "once", null],
      default: null,
    },
    price: { type: Number, default: 0 },
    currency: { type: String, default: null },
    startedAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null },
    referredBy: { type: Schema.Types.ObjectId, ref: "Marketer", default: null },
  },
  { _id: false },
);

const momoSchema = new Schema(
  {
    network: { type: String, default: "" },
    number: { type: String, default: "" },
    accountName: { type: String, default: "" },
  },
  { _id: false },
);

const bankSchema = new Schema(
  {
    bankName: { type: String, default: "" },
    accountNo: { type: String, default: "" },
    accountName: { type: String, default: "" },
    branch: { type: String, default: "" },
  },
  { _id: false },
);

const taxSchema = new Schema(
  {
    tin: { type: String, default: "" },
    vat: { type: String, default: "" },
    regNo: { type: String, default: "" },
  },
  { _id: false },
);

const scheduleSchema = new Schema(
  {
    frequency: {
      type: String,
      enum: ["daily", "weekly", "biweekly", "monthly"],
      default: "weekly",
    },
    minAmount: { type: String, default: "100" },
    currency: { type: String, default: "GHS" },
  },
  { _id: false },
);

const deliveryZoneSchema = new Schema(
  {
    zone: { type: String, required: true },
    eta: { type: String, default: "" },
    enabled: { type: Boolean, default: false },
  },
  { _id: false },
);

const deliveryPricingSchema = new Schema(
  {
    model: { type: String, default: "fixed" },
    baseFee: { type: String, default: "" },
    freeThreshold: { type: String, default: "" },
  },
  { _id: false },
);

const notificationsSchema = new Schema(
  {
    newOrder: { type: Boolean, default: true },
    orderStatus: { type: Boolean, default: true },
    newReview: { type: Boolean, default: true },
    newMessage: { type: Boolean, default: true },
    payoutSent: { type: Boolean, default: true },
    promotionApproved: { type: Boolean, default: true },
    weeklyReport: { type: Boolean, default: false },
    marketingTips: { type: Boolean, default: false },
    smsNewOrder: { type: Boolean, default: true },
    smsPayment: { type: Boolean, default: true },
    whatsappOrder: { type: Boolean, default: false },
  },
  { _id: false },
);

const promotionSchema = new Schema({
  title: { type: String, default: "" },
  description: { type: String, default: "" },
  category: { type: String, default: "" },
  promotionType: { type: String, default: "" },
  targetRegion: { type: String, default: "" },
  targetAudience: { type: String, default: "" },
  startDate: { type: String, default: "" },
  endDate: { type: String, default: "" },
  budget: { type: String, default: "" },
  currency: { type: String, default: "GHS" },
  contactName: { type: String, default: "" },
  contactPhone: { type: String, default: "" },
  contactEmail: { type: String, default: "" },
  preferredContact: { type: String, default: "phone" },
  videoUrl: { type: String, default: "" },
  videoName: { type: String, default: "" },
  status: {
    type: String,
    enum: ["pending", "approved", "rejected"],
    default: "pending",
  },
  submittedAt: { type: Date, default: Date.now },
  reviewedAt: { type: Date, default: null },
  reviewNote: { type: String, default: "" },
});

const operatingHoursSchema = new Schema(
  {
    open: { type: Boolean, default: true },
    from: { type: String, default: "08:00" },
    to: { type: String, default: "18:00" },
  },
  { _id: false },
);

// ── Main User schema ───────────────────────────────────────────────────────

const userSchema = new Schema(
  {
    // ── Auth ──────────────────────────────────────────────────────────────────
    username: { type: String, required: true, trim: true },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    // Required for email sign-ups only. Google/Facebook accounts have no
    // password — with a flat `required: true` every first-time Google
    // sign-up failed validation (OAuth creates them with password: null).
    password: {
      type: String,
      required: function () {
        return !this.authProvider || this.authProvider === "local";
      },
    },
    role: {
      type: String,
      enum: ["guest", "vendor", "admin"],
      default: "guest",
    },

    // ── Profile ───────────────────────────────────────────────────────────────
    profilePicture: { type: String, default: "" },
    phone: { type: String, default: "" },
    gender: {
      type: String,
      enum: ["male", "female", "other", ""],
      default: "",
    },
    dateOfBirth: { type: String, default: "" },
    bio: { type: String, default: "", maxlength: 300 },
    city: { type: String, default: "" },
    state: { type: String, default: "" }, // region (GH) or state (NG)
    country: { type: String, default: "Ghana" },
    currency: { type: String, default: "GHS" },
    // true once the user picks a country themselves (Location screen / top-bar
    // switch). From then on their choice beats IP / Cloudflare detection.
    countryLocked: { type: Boolean, default: false },

    // ── Store identity ─────────────────────────────────────────────────────────
    storeName: { type: String, default: "" },
    storeSlug: { type: String, default: "", lowercase: true, trim: true },
    storeCategory: { type: String, default: "" },
    storeDescription: { type: String, default: "" },
    storeEmail: { type: String, default: "" },
    storeWebsite: { type: String, default: "" },
    storePhone: { type: String, default: "" },
    storeBanner: { type: String, default: "" }, // Cloudinary URL
    storeLogo: { type: String, default: "" }, // Cloudinary URL
    businessType: {
      type: String,
      enum: ["individual", "registered", "enterprise", ""],
      default: "individual",
    },
    storeAddress: { type: String, default: "" },
    vendorServices: [{ type: String }],

    // ── Social ─────────────────────────────────────────────────────────────────
    instagram: { type: String, default: "" },
    facebook: { type: String, default: "" },
    twitter: { type: String, default: "" },
    tiktok: { type: String, default: "" },
    youtube: { type: String, default: "" },
    whatsapp: { type: String, default: "" },

    // ── OAuth ──────────────────────────────────────────────────────────────
    authProvider: {
      type: String,
      enum: ["local", "google", "facebook", null],
      default: "local",
    },
    oauth: {
      google: {
        id: { type: String, default: null },
        email: { type: String, default: null },
        picture: { type: String, default: null },
      },
      facebook: {
        id: { type: String, default: null },
        email: { type: String, default: null },
        picture: { type: String, default: null },
      },
    },
    pushTokens: [
      {
        token: { type: String, required: true },
        platform: { type: String, enum: ["ios", "android"] },
        deviceId: String,
        lastUsedAt: { type: Date, default: Date.now },
      },
    ],
    pushEnabled: { type: Boolean, default: true },

    // ── Store policies ─────────────────────────────────────────────────────────
    returnPolicy: { type: String, default: "" },
    deliveryPolicy: { type: String, default: "" },
    exchangePolicy: { type: String, default: "" },

    // ── Operating hours (Mon–Sun) ──────────────────────────────────────────────
    operatingHours: {
      Monday: { type: operatingHoursSchema, default: () => ({}) },
      Tuesday: { type: operatingHoursSchema, default: () => ({}) },
      Wednesday: { type: operatingHoursSchema, default: () => ({}) },
      Thursday: { type: operatingHoursSchema, default: () => ({}) },
      Friday: { type: operatingHoursSchema, default: () => ({}) },
      Saturday: {
        type: operatingHoursSchema,
        default: () => ({ open: false }),
      },
      Sunday: { type: operatingHoursSchema, default: () => ({ open: false }) },
    },

    // ── Subscription ───────────────────────────────────────────────────────────
    subscription: { type: subscriptionSchema, default: () => ({}) },
    commissionAcknowledgedAt: { type: Date, default: null },

    // ── Payout / payments ──────────────────────────────────────────────────────
    payoutMethod: {
      type: String,
      enum: ["momo", "bank", "both", ""],
      default: "momo",
    },
    momoDetails: { type: momoSchema, default: () => ({}) },
    bankDetails: { type: bankSchema, default: () => ({}) },
    taxInfo: { type: taxSchema, default: () => ({}) },
    payoutSchedule: { type: scheduleSchema, default: () => ({}) },

    // ── Shipping ────────────────────────────────────────────────────────────────
    deliveryZones: { type: [deliveryZoneSchema], default: [] },
    deliveryPricing: { type: deliveryPricingSchema, default: () => ({}) },
    dispatchTime: { type: String, default: "24" },
    packagingNotes: { type: String, default: "" },

    // ── KYC ────────────────────────────────────────────────────────────────────
    kycStatus: {
      identity: {
        type: String,
        enum: ["not_submitted", "pending", "verified"],
        default: "not_submitted",
      },
      business: {
        type: String,
        enum: ["not_submitted", "pending", "verified"],
        default: "not_submitted",
      },
      payment: {
        type: String,
        enum: ["not_submitted", "pending", "verified"],
        default: "not_submitted",
      },
    },
    kycDocType: { type: String, default: "" },
    kycDocNumber: { type: String, default: "" },
    kycDocExpiry: { type: String, default: "" },
    kycFrontUrl: { type: String, default: "" },
    kycBackUrl: { type: String, default: "" },
    kycBizUrl: { type: String, default: "" },
    kycBizRegNo: { type: String, default: "" },

    // ── Notifications ──────────────────────────────────────────────────────────
    notifications: { type: notificationsSchema, default: () => ({}) },

    // ── Promotions ─────────────────────────────────────────────────────────────
    promotions: { type: [promotionSchema], default: [] },

    // ── Auth internals ─────────────────────────────────────────────────────────
    refreshToken: { type: String, default: null },
    loginHistory: { type: Array, default: [] },
    resetToken: { type: String, default: null },
    resetExpires: { type: Date, default: null },
    isActive: { type: Boolean, default: true },

    // ── SmileStays host set up by the SmileBaba team ─────────────────────────
    hostOnboarding: {
      at: { type: Date, default: null },
      by: { type: Schema.Types.ObjectId, ref: "User", default: null },
      invitedAt: { type: Date, default: null },
      note: { type: String, default: "" },
    },

    // ── Referral (marketer link) ─────────────────────────────────────────────
    // Locked on first use — see lib/referral.js for the rules.
    referral: {
      marketer: { type: Schema.Types.ObjectId, ref: "Marketer", default: null, index: true },
      code: { type: String, default: null },
      at: { type: Date, default: null },
      source: { type: String, enum: ["link", "code", "signup", "admin", "legacy", null], default: null },
    },

    // Phone verification (OTP). Hidden from every query unless asked for.
    phoneVerified: { type: Boolean, default: false },
    otpHash: { type: String, default: null, select: false },
    otpExpiry: { type: Date, default: null, select: false },
    otpAttempts: { type: Number, default: 0, select: false },

    // Set by the unsubscribe link in campaign emails. Campaigns skip these
    // people; account emails (receipts, resets, security) still go out.
    emailMarketingOptOut: { type: Boolean, default: false },

    // ── Moderation ───────────────────────────────────────────────────────────
    // These were written by reports/deletion code but never declared, so
    // Mongoose silently dropped them — "vendor_suspended" did nothing.
    isSuspended: { type: Boolean, default: false, index: true },
    suspendedAt: { type: Date, default: null },
    suspendedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    suspensionReason: { type: String, default: "", maxlength: 500 },
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
    removedForFraud: { type: Boolean, default: false },

    passwordChangedAt: { type: Date, default: null },
    // Bumped on password reset/change. Every JWT carries it ("tv"); a token
    // with an older version is rejected everywhere (see lib/authToken.js).
    tokenVersion: { type: Number, default: 0 },

    // People this user has blocked (chat + listings hidden both ways)
    blockedUsers: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
      default: [],
      select: false,
    },

    // ── Password reset ──────────────────────────────────────────────────────
    // These were never declared, and `user.passwordResetToken = …` on an
    // undeclared path is silently NOT saved by Mongoose — so every emailed
    // reset link failed as "expired" the moment it was clicked.
    //   passwordResetToken/Expires — one long-lived link (host invites,
    //     "secure my account"); expiry is epoch ms (Number), as stored.
    //   passwordResets — the last 3 "forgot password" links, so asking twice
    //     doesn't kill the first email's link.
    passwordResetToken: { type: String, default: undefined, select: false },
    passwordResetExpires: { type: Number, default: undefined, select: false },
    passwordResets: {
      type: [{ _id: false, hash: String, expires: Number }],
      default: undefined,
      select: false,
    },

    // ── Sign-in protection (lib/accountSecurity.js) ──────────────────────────
    // Per-account wrong-password counter + lock, and the devices this
    // account has signed in from (for "new sign-in" emails). Never sent to
    // clients by serializeUser.
    security: {
      failedLogins: { type: Number, default: 0 },
      lastFailedAt: { type: Date, default: null },
      lockUntil: { type: Date, default: null },
      lockCount: { type: Number, default: 0 },
      lockEmailAt: { type: Date, default: null },
      devices: {
        type: [{ _id: false, key: String, label: String, place: String, lastSeenAt: Date }],
        default: [],
      },
    },

    // ── Two-factor (Google Authenticator / TOTP) ─────────────────────────────
    // Secrets are AES-256-GCM encrypted (lib/totp.js) and never selected by
    // default, so no serializer or list query can leak them by accident.
    twoFactor: {
      enabled: { type: Boolean, default: false },
      enabledAt: Date,
      secretEnc: { type: String, select: false },
      pendingSecretEnc: { type: String, select: false }, // between setup and enable
      pendingCreatedAt: { type: Date, select: false },
      backupCodes: { type: [String], select: false }, // SHA-256 hashes, single use
      lastUsedStep: { type: Number, default: -1, select: false }, // replay guard
      failedAttempts: { type: Number, default: 0, select: false },
      lockedUntil: { type: Date, select: false },
    },
  },
  {
    timestamps: true,
    // Allow fields not listed above to be saved — important for backwards
    // compatibility as we add new vendor settings fields over time.
    strict: false,
  },
);

// ── Indexes ────────────────────────────────────────────────────────────────
userSchema.index({ email: 1 }, { unique: true });
userSchema.index({ role: 1 });
userSchema.index({ country: 1 });
userSchema.index({ storeSlug: 1 }, { sparse: true });
userSchema.index({ createdAt: -1 });
userSchema.index({ blockedUsers: 1 });

// ── Export ─────────────────────────────────────────────────────────────────
export default mongoose.models.User ?? mongoose.model("User", userSchema);
