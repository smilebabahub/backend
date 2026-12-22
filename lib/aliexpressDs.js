// lib/aliexpressDs.js — AliExpress DROPSHIPPING API (placing real orders).
//
// Separate from lib/aliexpress.js (affiliate: browse + links). Placing an
// order needs AliExpress's Dropshipping programme: an approved DS app and
// the OAuth access token of the AliExpress BUYER account that pays for
// orders (with a card saved on AliExpress). Until those env vars are set,
// every paid Global order simply goes to the admin queue.
//
//   ALIEXPRESS_DS_APP_KEY        DS app key        (openservice.aliexpress.com)
//   ALIEXPRESS_DS_APP_SECRET     DS app secret
//   ALIEXPRESS_DS_ACCESS_TOKEN   buyer account's access token (OAuth)
//
// Nothing here runs unless all three exist. Every failure is returned as
// { ok:false, error } so the order falls back to a person, never lost.

import { signParams } from "./aliexpress.js";

const GATEWAY = process.env.ALIEXPRESS_GATEWAY || "https://api-sg.aliexpress.com/sync";

export function dsConfigured() {
  return Boolean(
    process.env.ALIEXPRESS_DS_APP_KEY &&
      process.env.ALIEXPRESS_DS_APP_SECRET &&
      process.env.ALIEXPRESS_DS_ACCESS_TOKEN,
  );
}

const DS_METHODS = new Set(["aliexpress.ds.product.get", "aliexpress.ds.order.create", "aliexpress.ds.trade.order.get"]);

async function dsCall(method, business = {}) {
  if (!DS_METHODS.has(method)) throw new Error("Method not allowed");
  if (!dsConfigured()) throw new Error("Dropshipping API not configured");
  const params = {
    app_key: process.env.ALIEXPRESS_DS_APP_KEY,
    session: process.env.ALIEXPRESS_DS_ACCESS_TOKEN,
    method,
    sign_method: "sha256",
    timestamp: String(Date.now()),
    ...Object.fromEntries(Object.entries(business).filter(([, v]) => v !== undefined && v !== null && v !== "")),
  };
  params.sign = signParams(params, process.env.ALIEXPRESS_DS_APP_SECRET);
  const res = await fetch(GATEWAY, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(20_000),
  });
  const data = await res.json().catch(() => null);
  if (!data) throw new Error(`AliExpress HTTP ${res.status}`);
  if (data.error_response) throw new Error(data.error_response.msg || data.error_response.sub_msg || "AliExpress error");
  return data[`${method.replace(/\./g, "_")}_response`] ?? {};
}

const list = (v) => (Array.isArray(v) ? v : v ? [v] : []);

/**
 * Variants + store ratings for a product, shipping to Ghana/Nigeria.
 * → { skus:[{ skuAttr, label, priceUsd, stock }], store:{ name, rating… } } or null
 */
export async function dsProduct(productId, shipTo = "GH") {
  if (!dsConfigured()) return null;
  try {
    const r = await dsCall("aliexpress.ds.product.get", {
      product_id: String(productId),
      ship_to_country: shipTo,
      target_currency: "USD",
      target_language: "EN",
    });
    const result = r.result ?? {};
    const skus = list(result.ae_item_sku_info_dtos?.ae_item_sku_info_d_t_o).map((s) => {
      const props = list(s.ae_sku_property_dtos?.ae_sku_property_d_t_o);
      return {
        skuAttr: String(s.sku_attr ?? s.id ?? ""),
        label:
          props.map((p) => `${p.sku_property_name}: ${p.property_value_definition_name || p.sku_property_value}`).join(", ") ||
          "Standard",
        priceUsd: Number(s.offer_sale_price ?? s.sku_price ?? 0) || null,
        stock: Number(s.sku_available_stock ?? s.ipm_sku_stock ?? 0),
      };
    }).filter((s) => s.skuAttr);
    const st = result.ae_store_info ?? {};
    return {
      skus,
      store: {
        name: st.store_name ?? null,
        described: Number(st.item_as_described_rating) || null, // out of 5
        communication: Number(st.communication_rating) || null,
        shipping: Number(st.shipping_speed_rating) || null,
      },
    };
  } catch (e) {
    console.warn("[aliexpressDs] product.get failed:", e.message);
    return null;
  }
}

/**
 * Place the order on AliExpress for the customer.
 * → { ok:true, orderIds:[…] } | { ok:false, error }
 */
export async function dsPlaceOrder({ address, items, memo }) {
  if (!dsConfigured()) return { ok: false, error: "Dropshipping API not configured" };
  try {
    const req = {
      logistics_address: {
        full_name: address.name,
        contact_person: address.name,
        mobile_no: String(address.phone ?? "").replace(/^\+?(233|234)/, ""),
        phone_country: address.country === "Nigeria" ? "+234" : "+233",
        address: address.line1,
        address2: address.line2 || undefined,
        city: address.city,
        province: address.region,
        zip: address.postalCode || "00000",
        country: address.country === "Nigeria" ? "NG" : "GH",
      },
      product_items: items.map((i) => ({
        product_id: Number(i.productId),
        product_count: i.qty,
        sku_attr: i.skuAttr || undefined,
        order_memo: memo || undefined,
      })),
    };
    const r = await dsCall("aliexpress.ds.order.create", {
      param_place_order_request4_open_api_d_t_o: JSON.stringify(req),
      ds_extend_request: JSON.stringify({ payment: { pay_currency: "USD" } }),
    });
    const res = r.result ?? {};
    if (res.is_success === false || res.error_code) {
      return { ok: false, error: `${res.error_code ?? ""} ${res.error_msg ?? "Order not accepted"}`.trim() };
    }
    const ids = list(res.order_list?.number ?? res.order_list).map(String).filter(Boolean);
    if (!ids.length) return { ok: false, error: "AliExpress returned no order number" };
    return { ok: true, orderIds: ids };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
