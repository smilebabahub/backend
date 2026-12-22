// controllers/globalOrderController.js — SmileBaba Global checkout.
//
// Flow (the customer never leaves SmileBaba to pay):
//   1. POST /global/quote          price check, variants (server prices it)
//   2. POST /global/orders         address + pay → Flutterwave link (GHS/NGN)
//   3. Paid (verify or webhook)    → fulfil():
//        · auto  — DS API keys set, auto-place on, store VERIFIED, variant
//                  known, basket under the cap → placed on AliExpress
//        · else  — "awaiting_fulfillment": admins are notified and buy it on
//                  AliExpress from Admin → Global orders (one click opens the
//                  product through our affiliate link, so we earn on it too)
//   4. Admin adds the AliExpress order no., then tracking → buyer notified
//
// Prices: AliExpress USD price (fetched by the SERVER, never from the
// client) + markup % + flat shipping, converted to cedis/naira at today's
// rate, rounded up. Everything is stored on the order.

import crypto from "crypto";
import GlobalOrder from "../models/globalOrderModel.js";
import User from "../models/user.js";
import { getProduct, getTrackedLink, aliexpressEnabled, countryCode } from "../lib/aliexpress.js";
import { dsConfigured, dsProduct, dsPlaceOrder } from "../lib/aliexpressDs.js";
import { getGlobalSettings, saveGlobalSettings } from "../lib/globalSettings.js";
import { fetchMidRate } from "../lib/fxRates.js";
import {
  initializeGatewayPayment,
  verifyGatewayPayment,
  paymentMatches,
  createRefund,
} from "../lib/paymentGateway.js";
import { normalizePhone } from "../lib/phone.js";
import { notify, notifyMany } from "../lib/notify.js";

const SITE = () => (process.env.FRONTEND_URL || "https://www.smilebabahub.com").replace(/\/+$/, "");
const round2 = (n) => Math.round(n * 100) / 100;
const txt = (v, max = 120) => String(v ?? "").replace(/[<>]/g, "").trim().slice(0, max);
const countryOf = (user, body) => {
  const c = String(body?.country ?? user?.country ?? "").toLowerCase();
  return c.startsWith("nig") ? "Nigeria" : "Ghana";
};
const gw = (currency) => (currency === "NGN" ? "NG" : "GH");

function newNumber() {
  return "SBG-" + crypto.randomBytes(4).toString("hex").toUpperCase().slice(0, 7);
}

// ── Pricing (single source of truth) ──────────────────────────────────────
async function priceBasket({ productId, qty, skuAttr, country }) {
  if (!aliexpressEnabled()) throw Object.assign(new Error("SmileBaba Global is switched off right now."), { status: 503 });
  const q = Math.max(1, Math.min(20, Math.floor(Number(qty) || 1)));
  const product = await getProduct(productId, { country });
  if (!product?.price?.usd) throw Object.assign(new Error("This product isn't available right now."), { status: 404 });

  const ds = await dsProduct(productId, countryCode(country));
  let unitUsd = Number(product.price.usd);
  let sku = null;
  if (ds?.skus?.length) {
    sku = skuAttr ? ds.skus.find((s) => s.skuAttr === String(skuAttr)) : ds.skus.length === 1 ? ds.skus[0] : null;
    if (skuAttr && !sku) throw Object.assign(new Error("That option is no longer available."), { status: 400 });
    if (sku?.stock === 0) throw Object.assign(new Error("That option is out of stock."), { status: 400 });
    if (sku?.priceUsd) unitUsd = sku.priceUsd;
  }

  const s = await getGlobalSettings();
  const currency = country === "Nigeria" ? "NGN" : "GHS";
  const rate = await fetchMidRate("USD", currency).catch(() => null);
  if (!rate) throw Object.assign(new Error("Couldn't get today's exchange rate. Please try again."), { status: 503 });

  const subtotalUsd = round2(unitUsd * q);
  const markupUsd = round2(subtotalUsd * (s.markupPct / 100));
  const shippingUsd = round2(s.shippingUsd);
  const totalUsd = round2(subtotalUsd + markupUsd + shippingUsd);
  const total = Math.ceil(totalUsd * rate);

  return {
    product,
    ds,
    sku,
    qty: q,
    unitUsd,
    settings: s,
    quote: {
      currency,
      symbol: currency === "NGN" ? "₦" : "₵",
      fxRate: rate,
      unit: Math.ceil(unitUsd * (1 + s.markupPct / 100) * rate),
      subtotalUsd,
      markupPct: s.markupPct,
      markupUsd,
      shippingUsd,
      totalUsd,
      total,
      shipping: Math.ceil(shippingUsd * rate),
      note: "Import duty, if any, is charged by customs on delivery.",
    },
  };
}

// POST /global/quote { productId, qty, skuAttr? }
export const quote = async (req, res) => {
  try {
    const country = countryOf(req.user, req.body);
    const p = await priceBasket({ ...req.body, country });
    res.set("Cache-Control", "no-store");
    res.json({
      quote: p.quote,
      qty: p.qty,
      variants: (p.ds?.skus ?? []).map((s) => ({ skuAttr: s.skuAttr, label: s.label, inStock: s.stock !== 0 })),
      variantRequired: (p.ds?.skus?.length ?? 0) > 1,
      shipDays: p.product.shipDays ?? null,
      shipsConfirmed: p.product.shipsConfirmed !== false,
    });
  } catch (e) {
    res.status(e.status ?? 500).json({ message: e.status ? e.message : "Couldn't price this item." });
  }
};

// ── Store verification for auto-placement ────────────────────────────────
function verifyStore(order, product, ds, s) {
  const notes = [];
  const it = order.items[0];
  if (!(Number(product?.rating) >= s.minStoreRating)) notes.push(`rating ${product?.rating ?? "unknown"}% < ${s.minStoreRating}%`);
  if (!(Number(product?.orders) >= s.minStoreOrders)) notes.push(`${product?.orders ?? 0} sold < ${s.minStoreOrders}`);
  const shop = String(product?.shop ?? ds?.store?.name ?? "").toLowerCase();
  if (!shop) notes.push("store unknown");
  if (s.blockedShops.some((b) => shop && shop.includes(String(b).toLowerCase()))) notes.push("store is blocked");
  if (ds?.store?.described != null && ds.store.described < 4.5) notes.push(`store "as described" ${ds.store.described}/5`);
  if (ds?.skus?.length > 1 && !it.skuAttr) notes.push("variant not chosen");
  if (order.totalUsd > s.maxOrderUsd) notes.push(`basket $${order.totalUsd} > $${s.maxOrderUsd} cap`);
  if (product?.shipsConfirmed === false) notes.push("delivery to this country not confirmed");
  return { ok: notes.length === 0, notes };
}

// POST /global/orders
// { productId, qty, skuAttr?, options?, address:{ name, phone, line1, line2?, city, region, postalCode? } }
export const createOrder = async (req, res) => {
  try {
    const user = await User.findById(req.user.userId).select("email username phone country isActive").lean();
    if (!user || user.isActive === false) return res.status(401).json({ message: "Please sign in again." });
    const country = countryOf(user, req.body);

    const a = req.body?.address ?? {};
    const phone = normalizePhone(a.phone, country);
    const address = {
      name: txt(a.name, 80),
      phone,
      line1: txt(a.line1, 160),
      line2: txt(a.line2, 160),
      city: txt(a.city, 60),
      region: txt(a.region, 60),
      postalCode: txt(a.postalCode, 12),
      country,
    };
    const missing = ["name", "line1", "city", "region"].filter((k) => !address[k]);
    if (!phone) missing.push("phone");
    if (missing.length) return res.status(400).json({ message: "Please complete your delivery address.", fields: missing });

    const p = await priceBasket({ ...req.body, country });
    if (p.ds?.skus?.length > 1 && !p.sku) {
      return res.status(400).json({ message: "Choose an option (size, colour…) first.", field: "skuAttr" });
    }

    const order = await GlobalOrder.create({
      buyer: user._id,
      number: newNumber(),
      items: [
        {
          productId: p.product.id,
          title: txt(p.product.title, 200),
          image: p.product.image,
          shop: p.product.shop,
          qty: p.qty,
          skuAttr: p.sku?.skuAttr,
          options: p.sku?.label ?? txt(req.body?.options, 160),
          unitUsd: p.unitUsd,
          rating: p.product.rating,
          orders: p.product.orders,
        },
      ],
      subtotalUsd: p.quote.subtotalUsd,
      markupPct: p.quote.markupPct,
      markupUsd: p.quote.markupUsd,
      shippingUsd: p.quote.shippingUsd,
      totalUsd: p.quote.totalUsd,
      currency: p.quote.currency,
      fxRate: p.quote.fxRate,
      total: p.quote.total,
      shippingAddress: address,
      timeline: [{ status: "pending_payment", note: "Checkout started", actor: "buyer" }],
    });

    const txRef = `smilebaba-global-${order._id}-${Date.now()}`;
    await GlobalOrder.updateOne({ _id: order._id }, { $set: { txRef } });

    const { paymentLink } = await initializeGatewayPayment({
      countryCode: gw(order.currency),
      payload: {
        tx_ref: txRef,
        amount: order.total,
        currency: order.currency,
        redirect_url: `${SITE()}/ecommerce/global/orders/${order._id}?paid=1`,
        payment_options: "card,mobilemoneyghana,mobilemoney,banktransfer,ussd",
        customer: { email: user.email, phonenumber: phone, name: address.name || user.username },
        customizations: { title: "SmileBaba Global", description: `Order ${order.number}`, logo: `${SITE()}/logo.png` },
        meta: { purpose: "global_order", orderId: String(order._id), userId: String(user._id) },
      },
    });

    res.status(201).json({ order: shape(order), checkoutUrl: paymentLink, paymentLink, txRef });
  } catch (e) {
    console.error("[global/createOrder]", e.response?.data ?? e.message);
    res.status(e.status ?? 502).json({ message: e.status ? e.message : "Couldn't start payment. Please try again." });
  }
};

// ── Paid → fulfil ────────────────────────────────────────────────────────
async function markPaid(order, payment) {
  const match = paymentMatches(payment, { txRef: order.txRef, amount: order.total, currency: order.currency });
  if (!match.ok) {
    console.error("[global] payment mismatch", order.number, match.reason);
    return { ok: false, code: match.code };
  }
  const claimed = await GlobalOrder.findOneAndUpdate(
    { _id: order._id, status: "pending_payment" },
    {
      $set: { status: "paid", paidAt: new Date(), flwTxId: String(payment.id) },
      $push: { timeline: { status: "paid", note: `Paid ${order.currency} ${order.total}`, actor: "system" } },
    },
    { new: true },
  );
  if (claimed) fulfil(claimed).catch((e) => console.error("[global] fulfil", e.message));
  return { ok: true };
}

async function fulfil(order) {
  const s = await getGlobalSettings();
  const it = order.items[0];
  const product = await getProduct(it.productId, { country: order.shippingAddress.country }).catch(() => null);
  const ds = dsConfigured() ? await dsProduct(it.productId, countryCode(order.shippingAddress.country)) : null;
  const check = verifyStore(order, product, ds, s);

  const canAuto = s.autoPlace && dsConfigured() && check.ok;
  if (canAuto) {
    const r = await dsPlaceOrder({ address: order.shippingAddress, items: order.items, memo: `SmileBaba ${order.number}` });
    if (r.ok) {
      await GlobalOrder.updateOne(
        { _id: order._id },
        {
          $set: {
            status: "placed",
            "fulfillment.mode": "auto",
            "fulfillment.verifiedStore": true,
            "fulfillment.aliOrderIds": r.orderIds,
            "fulfillment.placedAt": new Date(),
          },
          $push: { timeline: { status: "placed", note: "Ordered from AliExpress automatically", actor: "system" } },
        },
      );
      notify({
        userId: order.buyer,
        type: "global_order",
        title: "Your SmileBaba Global order is placed",
        message: `${order.number}: ordered from AliExpress. We'll send tracking as soon as it ships.`,
        actionUrl: `/ecommerce/global/orders/${order._id}`,
        actionLabel: "Track order",
        dedupeKey: `global:${order._id}:placed`,
      }).catch(() => {});
      return;
    }
    check.notes.push(`auto-placement failed: ${r.error}`);
  }

  // A person buys it
  if (!dsConfigured()) check.notes.push("Dropshipping API not set up — manual");
  else if (!s.autoPlace) check.notes.push("auto-placement switched off");
  await GlobalOrder.updateOne(
    { _id: order._id },
    {
      $set: {
        status: "awaiting_fulfillment",
        "fulfillment.mode": "manual",
        "fulfillment.verifiedStore": check.ok,
        "fulfillment.verifyNotes": check.notes,
        "fulfillment.autoError": check.notes.find((n) => n.startsWith("auto-placement failed")) ?? null,
      },
      $push: { timeline: { status: "awaiting_fulfillment", note: "Being ordered from AliExpress by our team", actor: "system" } },
    },
  );
  const admins = await User.find({ role: "admin" }).select("_id").lean();
  notifyMany(
    admins.map((a) => a._id),
    {
      type: "global_order",
      title: "New Global order to place",
      message: `${order.number} — ${order.currency} ${order.total} paid. Buy it on AliExpress.`,
      actionUrl: `/admin/global-orders`,
      actionLabel: "Open queue",
      push: true,
    },
  ).catch(() => {});
  notify({
    userId: order.buyer,
    type: "global_order",
    title: "Payment received",
    message: `${order.number}: paid. We're ordering it from AliExpress for you now.`,
    actionUrl: `/ecommerce/global/orders/${order._id}`,
    actionLabel: "Track order",
    dedupeKey: `global:${order._id}:paid`,
  }).catch(() => {});
}

// POST /global/orders/verify { orderId, transactionId? }
export const verifyOrder = async (req, res) => {
  try {
    const order = await GlobalOrder.findById(req.body?.orderId);
    if (!order || String(order.buyer) !== String(req.user.userId)) return res.status(404).json({ message: "Order not found" });
    if (order.status !== "pending_payment") return res.json({ order: shape(order) });
    const id = req.body?.transactionId ?? order.txRef;
    let payment;
    try {
      payment = await verifyGatewayPayment({ countryCode: gw(order.currency), transactionId: id });
    } catch {
      return res.json({ order: shape(order), status: "pending" });
    }
    const r = await markPaid(order, payment);
    const fresh = await GlobalOrder.findById(order._id);
    res.json({ order: shape(fresh), ...(r.ok ? {} : { code: r.code }) });
  } catch (e) {
    console.error("[global/verify]", e.message);
    res.status(500).json({ message: "Couldn't check the payment yet." });
  }
};

// Webhook (routed by tx_ref prefix "smilebaba-global-")
export async function globalOrderWebhook(req, res) {
  try {
    const sig = String(req.headers["verif-hash"] ?? "");
    const secrets = [
      process.env.FLW_WEBHOOK_HASH,
      process.env.FLW_WEBHOOK_SECRET,
      process.env.FLW_WEBHOOK_SECRET_GH,
      process.env.FLW_WEBHOOK_SECRET_NG,
    ].filter(Boolean);
    const ok = secrets.some((x) => x.length === sig.length && crypto.timingSafeEqual(Buffer.from(x), Buffer.from(sig)));
    if (!ok) return res.status(401).end();
    const d = req.body?.data ?? {};
    if (req.body?.event === "charge.completed" && d.status === "successful") {
      const order = await GlobalOrder.findOne({ txRef: String(d.tx_ref) });
      if (order?.status === "pending_payment") {
        const payment = await verifyGatewayPayment({ countryCode: gw(order.currency), transactionId: d.id });
        await markPaid(order, payment);
      }
    }
    res.status(200).end();
  } catch (e) {
    console.error("[global/webhook]", e.message);
    res.status(500).end();
  }
}

// ── Buyer views ───────────────────────────────────────────────────────────
function shape(o, { admin = false } = {}) {
  const x = typeof o.toObject === "function" ? o.toObject() : o;
  const out = {
    _id: x._id,
    number: x.number,
    items: x.items,
    currency: x.currency,
    total: x.total,
    totalUsd: x.totalUsd,
    status: x.status,
    shippingAddress: x.shippingAddress,
    tracking: x.fulfillment?.trackingNumber
      ? { carrier: x.fulfillment.carrier, number: x.fulfillment.trackingNumber, url: x.fulfillment.trackingUrl }
      : null,
    timeline: x.timeline,
    paidAt: x.paidAt,
    createdAt: x.createdAt,
  };
  if (admin) {
    Object.assign(out, {
      buyer: x.buyer,
      fulfillment: x.fulfillment,
      subtotalUsd: x.subtotalUsd,
      markupPct: x.markupPct,
      markupUsd: x.markupUsd,
      shippingUsd: x.shippingUsd,
      fxRate: x.fxRate,
      refund: x.refund,
      txRef: x.txRef,
    });
  }
  return out;
}

export const myOrders = async (req, res) => {
  const orders = await GlobalOrder.find({ buyer: req.user.userId, status: { $ne: "cancelled" } })
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();
  res.json({ orders: orders.map((o) => shape(o)) });
};

export const getOrder = async (req, res) => {
  if (!/^[a-f0-9]{24}$/i.test(String(req.params.id))) return res.status(404).json({ message: "Order not found" });
  const o = await GlobalOrder.findById(req.params.id).lean();
  const isAdmin = req.user.role === "admin";
  if (!o || (!isAdmin && String(o.buyer) !== String(req.user.userId))) return res.status(404).json({ message: "Order not found" });
  res.json({ order: shape(o, { admin: isAdmin }) });
};

// ── Admin ─────────────────────────────────────────────────────────────────
export const adminList = async (req, res) => {
  const status = String(req.query.status ?? "");
  const filter = status && status !== "all" ? { status } : { status: { $nin: ["pending_payment", "cancelled"] } };
  const orders = await GlobalOrder.find(filter)
    .sort({ createdAt: -1 })
    .limit(200)
    .populate("buyer", "username email phone")
    .lean();
  const withLinks = await Promise.all(
    orders.map(async (o) => ({
      ...shape(o, { admin: true }),
      // Buy through our affiliate link — SmileBaba earns the commission too
      buyLink: await getTrackedLink(o.items?.[0]?.productId).catch(() => null),
    })),
  );
  const counts = await GlobalOrder.aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }]);
  res.json({
    orders: withLinks,
    counts: Object.fromEntries(counts.map((c) => [c._id, c.n])),
    autoAvailable: dsConfigured(),
  });
};

const BUYER_MSG = {
  placed: (o) => ["Your order is placed", `${o.number}: ordered from AliExpress. Tracking comes next.`],
  shipped: (o) => ["Your order has shipped 📦", `${o.number}: on its way. Tap to track it.`],
  delivered: (o) => ["Delivered", `${o.number}: marked delivered. Enjoy!`],
  refunded: (o) => ["Refund sent", `${o.number}: we've refunded ${o.currency} ${o.total}.`],
};

// PATCH /admin/global/orders/:id { action, aliOrderId?, carrier?, trackingNumber?, trackingUrl?, reason? }
export const adminUpdate = async (req, res) => {
  try {
    const order = await GlobalOrder.findById(req.params.id);
    if (!order) return res.status(404).json({ message: "Order not found" });
    const { action } = req.body ?? {};
    const set = {};
    let status = null;
    let note = "";

    switch (action) {
      case "mark_placed": {
        if (!["paid", "awaiting_fulfillment"].includes(order.status)) return res.status(409).json({ message: `Order is ${order.status}` });
        const id = txt(req.body.aliOrderId, 40).replace(/\D/g, "");
        if (!id) return res.status(400).json({ message: "Enter the AliExpress order number." });
        Object.assign(set, {
          "fulfillment.aliOrderIds": [id],
          "fulfillment.placedAt": new Date(),
          "fulfillment.placedBy": req.user.userId,
          "fulfillment.mode": order.fulfillment?.mode ?? "manual",
        });
        status = "placed";
        note = `Ordered on AliExpress (#${id})`;
        break;
      }
      case "add_tracking": {
        if (!["placed", "shipped"].includes(order.status)) return res.status(409).json({ message: "Place the order first." });
        const num = txt(req.body.trackingNumber, 60);
        if (!num) return res.status(400).json({ message: "Enter the tracking number." });
        const url = txt(req.body.trackingUrl, 300);
        Object.assign(set, {
          "fulfillment.carrier": txt(req.body.carrier, 60) || "AliExpress Standard Shipping",
          "fulfillment.trackingNumber": num,
          "fulfillment.trackingUrl": /^https:\/\//.test(url) ? url : `https://global.cainiao.com/newDetail.htm?mailNoList=${encodeURIComponent(num)}`,
          "fulfillment.shippedAt": new Date(),
        });
        status = "shipped";
        note = `Shipped — tracking ${num}`;
        break;
      }
      case "mark_delivered":
        if (order.status !== "shipped") return res.status(409).json({ message: "Add tracking first." });
        set["fulfillment.deliveredAt"] = new Date();
        status = "delivered";
        note = "Delivered";
        break;
      case "retry_auto":
        if (order.status !== "awaiting_fulfillment") return res.status(409).json({ message: `Order is ${order.status}` });
        await fulfil(order);
        return res.json({ order: shape(await GlobalOrder.findById(order._id), { admin: true }) });
      case "refund": {
        if (!["paid", "awaiting_fulfillment", "placed"].includes(order.status)) {
          return res.status(409).json({ message: `Can't refund an order that is ${order.status}` });
        }
        const reason = txt(req.body.reason, 200) || "Cancelled";
        let refundStatus = "manual";
        try {
          await createRefund({ countryCode: gw(order.currency), flwTxId: order.flwTxId, amount: order.total, reason });
          refundStatus = "processed";
        } catch (e) {
          console.error("[global/refund]", e.message);
          refundStatus = "failed";
        }
        set.refund = { at: new Date(), reason, status: refundStatus };
        status = refundStatus === "processed" ? "refunded" : order.status;
        note = refundStatus === "processed" ? `Refunded: ${reason}` : `Refund FAILED — refund by hand in Flutterwave (${reason})`;
        break;
      }
      default:
        return res.status(400).json({ message: "Unknown action" });
    }

    const update = { $set: { ...set, ...(status ? { status } : {}) } };
    if (note) update.$push = { timeline: { status: status ?? order.status, note, actor: "admin" } };
    const fresh = await GlobalOrder.findByIdAndUpdate(order._id, update, { new: true });
    const m = status && BUYER_MSG[status];
    if (m && status !== order.status) {
      const [title, message] = m(fresh);
      notify({
        userId: fresh.buyer,
        type: "global_order",
        title,
        message,
        actionUrl: `/ecommerce/global/orders/${fresh._id}`,
        actionLabel: "View order",
        dedupeKey: `global:${fresh._id}:${status}`,
      }).catch(() => {});
    }
    res.json({ order: shape(fresh, { admin: true }) });
  } catch (e) {
    console.error("[global/adminUpdate]", e.message);
    res.status(500).json({ message: "Couldn't update the order." });
  }
};

export const adminGetSettings = async (_req, res) => {
  res.json({ settings: await getGlobalSettings(), autoAvailable: dsConfigured() });
};
export const adminSaveSettings = async (req, res) => {
  res.json({ settings: await saveGlobalSettings(req.body ?? {}), autoAvailable: dsConfigured() });
};

// Pending payments older than 2 h → cancelled (called from the cron)
export async function expireUnpaidGlobalOrders() {
  const r = await GlobalOrder.updateMany(
    { status: "pending_payment", createdAt: { $lt: new Date(Date.now() - 2 * 3600_000) } },
    { $set: { status: "cancelled" }, $push: { timeline: { status: "cancelled", note: "Not paid in time", actor: "system" } } },
  );
  return r.modifiedCount ?? 0;
}
