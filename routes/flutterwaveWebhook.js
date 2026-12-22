// routes/flutterwaveWebhook.js
// ─────────────────────────────────────────────────────────────────────────────
// ONE webhook URL for every Flutterwave payment.
//
// A Flutterwave account can only send webhooks to a single URL, but this API
// had five (subscriptions, orders, bookings, boosts, promotions). Whichever
// one was in the dashboard got every event; the other four flows only
// settled if the customer's browser came back to the verify page — so a
// closed tab or a closed app left paid orders/bookings stuck on "pending".
//
// Point the Flutterwave dashboard at:
//   https://<your-backend>/smilebaba/payments/flutterwave/webhook
//
// Routing is by the tx_ref prefix WE generate, so it can't be confused:
//   smilebaba-stay-…        → bookings
//   smilebaba-order-…       → orders
//   smileboost-…            → ad boosts
//   promo_…                 → promotions
//   smilebaba-global-…      → SmileBaba Global (AliExpress) orders
//   smilebaba-gh|ng|intl-…  → subscriptions
//
// Each handler still checks the verif-hash signature and re-verifies the
// transaction itself — this file only decides who gets the event.
// The old per-feature URLs keep working.
// ─────────────────────────────────────────────────────────────────────────────

import { bookingWebhook } from "../controllers/bookingController.js";
import { orderPaymentWebhook } from "../controllers/orderController.js";
import { boostPaymentWebhook } from "../controllers/adBoostPaymentController.js";
import { paymentWebhook } from "../controllers/paymentController.js";
import { promotionWebhook } from "./promotionRoutes.js";
import { globalOrderWebhook } from "../controllers/globalOrderController.js";

export async function flutterwaveWebhook(req, res) {
  let payload;
  try {
    payload = Buffer.isBuffer(req.body)
      ? JSON.parse(req.body.toString("utf8"))
      : req.body;
  } catch {
    return res.status(400).end();
  }

  const data = payload?.data ?? {};
  const ref = String(data.tx_ref ?? data.reference ?? "");
  const cur = String(data.currency ?? "").toUpperCase();

  // Handlers read these
  req.body = payload;
  req.countryCode = cur === "NGN" ? "NG" : cur === "GHS" ? "GH" : "INTL";

  if (ref.startsWith("smilebaba-stay-")) return bookingWebhook(req, res);
  if (ref.startsWith("smilebaba-order-")) return orderPaymentWebhook(req, res);
  if (ref.startsWith("smileboost-")) return boostPaymentWebhook(req, res);
  if (ref.startsWith("promo_")) return promotionWebhook(req, res);
  if (ref.startsWith("smilebaba-global-")) return globalOrderWebhook(req, res);
  if (/^smilebaba-(gh|ng|intl)-/i.test(ref)) return paymentWebhook(req, res);

  // Transfers (vendor payouts), refunds, unknown refs: acknowledge so
  // Flutterwave doesn't keep retrying, and leave a trace.
  console.log(`[flw webhook] ignored event=${payload?.event} ref=${ref || "-"}`);
  return res.status(200).end();
}
