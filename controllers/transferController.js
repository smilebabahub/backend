// ═══════════════════════════════════════════════════════════════════════
// controllers/transferController.js
// ═══════════════════════════════════════════════════════════════════════

import Transfer     from "../models/transferModel.js";
import Notification from "../models/notificationModel.js";
import { pushToUser } from "../lib/socketHandler.js";
import { maskPhone } from "../lib/phone.js";

const sym = (c) =>
  c === "NGN" ? "₦" : c === "GHS" ? "₵" : c === "SLE" ? "Le" :
  c === "GBP" ? "£" : c === "EUR" ? "€" : "$";

const fmt = (amount, currency) => {
  const n = Number(amount);
  if (!isFinite(n)) return "—";
  return `${sym(currency)}${n.toLocaleString(undefined, {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  })}`;
};

const CURRENCIES = new Set(["GHS", "NGN", "USD", "GBP", "EUR", "SLE", "XOF", "XAF", "KES", "ZAR", "CAD", "UGX", "TZS", "RWF", "ZMW", "LRD", "GMD"]);
const isObjectId = (v) => /^[a-f0-9]{24}$/i.test(String(v ?? ""));
const money = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n < 1e9 ? Math.round(n * 100) / 100 : undefined;
};
const cur = (v) => {
  const c = String(v ?? "").toUpperCase().trim();
  return CURRENCIES.has(c) ? c : undefined;
};
const text = (v, max) =>
  typeof v === "string" ? v.replace(/<[^>]*>/g, "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, max) : undefined;

/** Keep the widget payload for support, but small and free of anything sensitive. */
function cleanRaw(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  const drop = /card|pan|cvv|cvc|pin|password|secret|token|account_?number|iban/i;
  const out = {};
  for (const [k, v] of Object.entries(raw).slice(0, 40)) {
    if (drop.test(k)) continue;
    if (["string", "number", "boolean"].includes(typeof v)) {
      out[k.slice(0, 40)] = typeof v === "string" ? v.slice(0, 200) : v;
    }
  }
  return out;
}

// ─── POST /transfers/record ──────────────────────────────────────────
// Called by the website AND the app after Clozar's onSuccess. Both may
// fire — the (user, payoutRef) pair makes the second call a no-op.
//
// What changed:
//   · Every field is validated (amounts, currencies, name) and the
//     recipient number goes through the shared normaliser before it's
//     masked — "024 123 4567" and "+233241234567" give the same receipt.
//   · A reference that belongs to SOMEONE ELSE is refused. Before, sending
//     another user's payoutRef returned THEIR transfer (amounts, names).
//   · The raw widget payload is trimmed and stripped of anything
//     card/account related before storage.
export const recordTransfer = async (req, res) => {
  try {
    const b = req.body ?? {};
    const payoutRef = String(b.payoutRef ?? "").trim();
    if (!/^[A-Za-z0-9_\-:.]{6,100}$/.test(payoutRef)) {
      return res.status(400).json({ message: "Missing or invalid transfer reference." });
    }

    const existing = await Transfer.findOne({ payoutRef }).lean();
    if (existing) {
      if (String(existing.user) !== String(req.user.userId)) {
        return res.status(409).json({ message: "That reference is already recorded." });
      }
      return res.status(200).json({ transfer: serialise(existing) });
    }

    let transfer;
    try {
      transfer = await Transfer.create({
        user: req.user.userId,
        provider: "clozar",
        payoutRef,
        sendAmount: money(b.sendAmount),
        receiveAmount: money(b.receiveAmount),
        sendCurrency: cur(b.sendCurrency),
        receiveCurrency: cur(b.receiveCurrency),
        rate: money(b.rate),
        fee: money(b.fee),
        recipientName: text(b.recipientName, 80),
        recipientPhone: maskPhone(b.recipientPhone),
        status: "completed",
        raw: cleanRaw(b.raw),
      });
    } catch (e) {
      if (e?.code === 11000) {
        // Both callers raced; return whatever won (if it's theirs)
        const won = await Transfer.findOne({ payoutRef }).lean();
        if (won && String(won.user) === String(req.user.userId)) {
          return res.status(200).json({ transfer: serialise(won) });
        }
        return res.status(409).json({ message: "That reference is already recorded." });
      }
      throw e;
    }

    res.status(201).json({ transfer: serialise(transfer) });

    Notification.create({
      user: req.user.userId,
      type: "boost_approved", // swap when a money type exists
      title: "Transfer sent",
      message: `${fmt(transfer.receiveAmount, transfer.receiveCurrency)} sent to ${transfer.recipientName ?? "your recipient"}.`,
      actionUrl: `/money/${transfer._id}`,
      actionLabel: "View receipt",
      dedupeKey: `transfer-${payoutRef}`,
    }).catch(() => {});
    pushToUser(String(req.user.userId), "new_notification", {});
  } catch (err) {
    console.error("[recordTransfer]", err.message);
    res.status(500).json({ message: "Couldn't save that transfer." });
  }
};

// ─── GET /transfers ──────────────────────────────────────────────────
export const getMyTransfers = async (req, res) => {
  try {
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const transfers = await Transfer.find({ user: req.user.userId })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();

    res.status(200).json({ transfers: transfers.map(serialise) });
  } catch (err) {
    console.error("[getMyTransfers]", err);
    res.status(500).json({ message: "Couldn't load your transfers." });
  }
};

// ─── GET /transfers/:id ──────────────────────────────────────────────
export const getTransfer = async (req, res) => {
  try {
    if (!isObjectId(req.params.id)) return res.status(404).json({ message: "Transfer not found" });
    const transfer = await Transfer.findById(req.params.id).lean();
    if (!transfer) return res.status(404).json({ message: "Transfer not found" });

    if (String(transfer.user) !== String(req.user.userId) && req.user.role !== "admin") {
      return res.status(403).json({ message: "Not authorised" });
    }
    res.status(200).json({ transfer: serialise(transfer) });
  } catch (err) {
    console.error("[getTransfer]", err);
    res.status(500).json({ message: "Couldn't load that transfer." });
  }
};

function serialise(t) {
  const raw = t.toObject ? t.toObject() : t;
  return {
    _id:       String(raw._id),
    reference: raw.payoutRef,
    status:    raw.status,
    provider:  raw.provider,

    sendAmount:      raw.sendAmount,
    sendCurrency:    raw.sendCurrency,
    receiveAmount:   raw.receiveAmount,
    receiveCurrency: raw.receiveCurrency,
    rate:            raw.rate,
    fee:             raw.fee,

    display: {
      sendAmount:    fmt(raw.sendAmount, raw.sendCurrency),
      receiveAmount: fmt(raw.receiveAmount, raw.receiveCurrency),
      fee:           raw.fee != null ? fmt(raw.fee, raw.sendCurrency) : undefined,
      rate: raw.rate
        ? `1 ${raw.sendCurrency} = ${Number(raw.rate).toLocaleString(undefined, {
            minimumFractionDigits: 4, maximumFractionDigits: 4,
          })} ${raw.receiveCurrency}`
        : undefined,
    },

    recipient: {
      name:  raw.recipientName,
      phone: raw.recipientPhone,
    },

    createdAt: raw.createdAt,
  };
}

