// models/globalOrderModel.js — SmileBaba Global (AliExpress) orders.
// The customer pays SmileBaba; SmileBaba then buys the item on AliExpress
// for them (automatically for verified stores, else by an admin).
import mongoose from "mongoose";

export const GLOBAL_STATUSES = [
  "pending_payment", // created, waiting for Flutterwave
  "paid", // money in — about to be placed
  "awaiting_fulfillment", // needs an admin to buy it on AliExpress
  "placed", // ordered on AliExpress (aliOrderIds set)
  "shipped", // tracking number added
  "delivered",
  "cancelled", // never paid, or cancelled before paying
  "refunded", // paid, then refunded
];

const itemSchema = new mongoose.Schema(
  {
    productId: { type: String, required: true },
    title: { type: String, required: true },
    image: String,
    shop: String,
    qty: { type: Number, required: true, min: 1, max: 20 },
    skuAttr: String, // AliExpress variant code (when known)
    options: String, // what the buyer typed: size / colour…
    unitUsd: { type: Number, required: true }, // AliExpress price at checkout
    rating: Number,
    orders: Number,
  },
  { _id: false },
);

const globalOrderSchema = new mongoose.Schema(
  {
    buyer: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    number: { type: String, unique: true }, // SBG-XXXXXX, shown to people
    items: { type: [itemSchema], required: true },

    // Money — all decided by the server at checkout
    subtotalUsd: Number,
    markupPct: Number,
    markupUsd: Number,
    shippingUsd: Number,
    totalUsd: Number,
    currency: { type: String, enum: ["GHS", "NGN"], required: true },
    fxRate: Number, // USD → currency
    total: { type: Number, required: true }, // charged, in `currency`

    shippingAddress: {
      name: String,
      phone: String,
      line1: String,
      line2: String,
      city: String,
      region: String,
      postalCode: String,
      country: { type: String, enum: ["Ghana", "Nigeria"] },
    },

    status: { type: String, enum: GLOBAL_STATUSES, default: "pending_payment", index: true },

    txRef: { type: String, index: true },
    flwTxId: String,
    paidAt: Date,

    fulfillment: {
      mode: { type: String, enum: ["auto", "manual"] },
      verifiedStore: Boolean,
      verifyNotes: [String],
      aliOrderIds: [String],
      placedAt: Date,
      placedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      autoError: String,
      carrier: String,
      trackingNumber: String,
      trackingUrl: String,
      shippedAt: Date,
      deliveredAt: Date,
    },
    refund: { at: Date, reason: String, status: String },

    timeline: [
      {
        _id: false,
        status: String,
        note: String,
        actor: { type: String, enum: ["buyer", "system", "admin"] },
        at: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true },
);
globalOrderSchema.index({ status: 1, createdAt: -1 });

export default mongoose.models.GlobalOrder || mongoose.model("GlobalOrder", globalOrderSchema);
