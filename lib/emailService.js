// lib/emailService.js
// Centralised email service for SmileBaba Hub.
// Uses nodemailer (already installed). Sends to both the user AND admin.
//
// Env vars required:
//   EMAIL_USER         — Gmail address used as sender (e.g. noreply@smilebabahub.com)
//   EMAIL_PASS         — Gmail app password (not account password)
//   ADMIN_EMAIL        — Admin inbox (e.g. admin@smilebabahub.com)
//
// Events handled:
//   1. User registration
//   2. Subscription activated
//   3. Ad boost activated
//   4. Marketer registration
import { deliver } from "./mailer.js";

// Transport lives in lib/mailer.js (Resend / Brevo over HTTPS, Gmail SMTP as
// fallback). This file only builds the emails.


// ── Brand colors ──────────────────────────────────────────────────────────────
const BRAND = {
  yellow: "#ffc105",
  black: "#111111",
  white: "#ffffff",
  gray: "#f5f5f5",
  textDark: "#1a1a1a",
  textMuted: "#666666",
  border: "#e5e5e5",
};

// ── Base HTML wrapper ─────────────────────────────────────────────────────────
function baseTemplate({ title, previewText, body }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title}</title>
</head>
<body style="margin:0;padding:0;background:${BRAND.gray};font-family:'Helvetica Neue',Arial,sans-serif;">
  <!-- Preview text (hidden) -->
  <div style="display:none;max-height:0;overflow:hidden;color:${BRAND.gray};">
    ${previewText}
  </div>

  <table width="100%" cellpadding="0" cellspacing="0" style="background:${BRAND.gray};padding:32px 0;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0"
        style="background:${BRAND.white};border-radius:16px;overflow:hidden;
               border:1px solid ${BRAND.border};max-width:600px;width:100%;">

        <!-- Header -->
        <tr>
          <td style="background:${BRAND.black};padding:28px 40px;text-align:center;">
            <span style="font-size:26px;font-weight:900;color:${BRAND.yellow};
              letter-spacing:-0.5px;">SmileBaba</span>
            <span style="font-size:26px;font-weight:900;color:${BRAND.white};
              letter-spacing:-0.5px;"> Hub</span>
          </td>
        </tr>

        <!-- Body -->
        <tr>
          <td style="padding:40px;">
            ${body}
          </td>
        </tr>

        <!-- Footer -->
        <tr>
          <td style="background:${BRAND.gray};padding:24px 40px;
            border-top:1px solid ${BRAND.border};text-align:center;">
            <p style="margin:0;font-size:12px;color:${BRAND.textMuted};line-height:1.6;">
              SmileBaba Hub &mdash; Buy &amp; Sell in Ghana &amp; Nigeria<br/>
              <a href="https://smilebabahub.com" style="color:${BRAND.yellow};
                text-decoration:none;">smilebabahub.com</a>
              &nbsp;&middot;&nbsp;
              <a href="mailto:support@smilebabahub.com" style="color:${BRAND.textMuted};
                text-decoration:none;">support@smilebabahub.com</a>
              <br/>Call or WhatsApp: <a href="https://wa.me/233269783374" style="color:${BRAND.textMuted};
                text-decoration:none;">+233 26 978 3374</a>
            </p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

// ── Shared UI blocks ─────────────────────────────────────────────────────────
function heading(text) {
  return `<h1 style="margin:0 0 8px;font-size:24px;font-weight:900;
    color:${BRAND.textDark};line-height:1.2;">${text}</h1>`;
}

function subheading(text) {
  return `<p style="margin:0 0 24px;font-size:15px;color:${BRAND.textMuted};
    line-height:1.6;">${text}</p>`;
}

function infoBox(rows) {
  const rowHtml = rows
    .map(
      ([label, value]) => `
    <tr>
      <td style="padding:10px 0;border-bottom:1px solid ${BRAND.border};
        font-size:13px;color:${BRAND.textMuted};width:40%;">${label}</td>
      <td style="padding:10px 0;border-bottom:1px solid ${BRAND.border};
        font-size:13px;font-weight:700;color:${BRAND.textDark};text-align:right;">
        ${value}
      </td>
    </tr>`,
    )
    .join("");

  return `<table width="100%" cellpadding="0" cellspacing="0"
    style="border:1px solid ${BRAND.border};border-radius:12px;
           overflow:hidden;margin:20px 0;border-collapse:collapse;">
    <tbody>${rowHtml}</tbody>
  </table>`;
}

function ctaButton(text, href) {
  return `<div style="text-align:center;margin:28px 0 0;">
    <a href="${href}" style="display:inline-block;background:${BRAND.yellow};
      color:${BRAND.black};font-weight:900;font-size:15px;padding:14px 36px;
      border-radius:50px;text-decoration:none;letter-spacing:0.3px;">
      ${text}
    </a>
  </div>`;
}

function divider() {
  return `<hr style="border:none;border-top:1px solid ${BRAND.border};margin:28px 0;" />`;
}

function adminBadge() {
  return `<div style="background:#fff3cd;border:1px solid #ffc105;border-radius:8px;
    padding:10px 16px;margin:0 0 24px;font-size:13px;color:#856404;font-weight:600;">
    Admin notification &mdash; SmileBaba Hub internal alert
  </div>`;
}

// ── Core send helper ──────────────────────────────────────────────────────────
// Never throws — returns { ok, provider, error } from lib/mailer.js so callers
// that care (password reset) can log the real reason.
async function send({ to, subject, html, text, replyTo }) {
  return deliver({ to, subject, html, text, replyTo });
}

const ADMIN = () => process.env.ADMIN_EMAIL || process.env.EMAIL_USER;
const APP = "https://smilebabahub.com";

// ═══════════════════════════════════════════════════════════════════════════════
// 1. USER REGISTRATION
// ═══════════════════════════════════════════════════════════════════════════════
export async function sendRegistrationEmails({
  username,
  email,
  country,
  city,
}) {
  const displayName = username || email;
  const location = [city, country].filter(Boolean).join(", ") || "Unknown";

  // ── To user ──
  await send({
    to: email,
    subject: "Welcome to SmileBaba Hub!",
    html: baseTemplate({
      title: "Welcome to SmileBaba Hub",
      previewText: "Your account is ready. Start buying and selling today.",
      body: `
        ${heading("Welcome to SmileBaba Hub!")}
        ${subheading(`Hi ${displayName}, your account has been created successfully.`)}
        <p style="font-size:15px;color:${BRAND.textDark};line-height:1.7;margin:0 0 20px;">
          You can now browse thousands of listings across Ghana and Nigeria,
          contact sellers, and subscribe to a vendor plan to start selling.
        </p>
        ${infoBox([
          ["Username", displayName],
          ["Email", email],
          ["Location", location],
          [
            "Joined",
            new Date().toLocaleDateString("en-GH", { dateStyle: "long" }),
          ],
        ])}
        ${ctaButton("Browse marketplace", `${APP}/marketPlace`)}
        ${divider()}
        <p style="font-size:13px;color:${BRAND.textMuted};line-height:1.6;margin:0;">
          Want to sell? Subscribe to a vendor plan to post listings, boost products,
          and reach buyers in your country.
          <a href="${APP}/subscribe" style="color:${BRAND.yellow};font-weight:700;">
            View plans &rarr;
          </a>
        </p>
      `,
    }),
  });

  // ── To admin ──
  await send({
    to: ADMIN(),
    subject: `New user registered: ${displayName}`,
    html: baseTemplate({
      title: "New User Registration",
      previewText: `${displayName} just signed up on SmileBaba Hub.`,
      body: `
        ${adminBadge()}
        ${heading("New User Registration")}
        ${subheading("A new user has created an account.")}
        ${infoBox([
          ["Username", displayName],
          ["Email", email],
          ["Location", location],
          ["Time", new Date().toLocaleString("en-GH")],
        ])}
        ${ctaButton("View in admin", `${APP}/admin/users`)}
      `,
    }),
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// 2. SUBSCRIPTION ACTIVATED
// ═══════════════════════════════════════════════════════════════════════════════
// Plan features for email display
const PLAN_FEATURES = {
  Basic: ["1 listing", "3-day duration", "Basic dashboard"],
  standard: [
    "5 listings",
    "30-day duration",
    "Dashboard access",
    "Radio & TV ads",
    "Social media ads",
  ],
  popular: [
    "10 listings",
    "30-day duration",
    "Full dashboard",
    "Full analytics",
    "Radio & TV ads",
    "Social media ads",
    "Priority support",
  ],
  premium: [
    "Unlimited listings",
    "60-day duration",
    "Full dashboard",
    "Full analytics",
    "Radio & TV ads",
    "Social media ads",
    "Priority support",
    "Featured placement",
  ],
};

export async function sendSubscriptionEmails({
  username,
  email,
  planTitle,
  billingCycle,
  amount,
  currency,
  expiresAt,
  failed = false,
  failureReason = null,
  planId = null,
}) {
  const sym = currency === "NGN" ? "₦" : "₵";
  const displayName = username || email;
  const price = `${sym}${Number(amount).toLocaleString()}`;

  // ── FAILURE email ─────────────────────────────────────────────────────────
  if (failed) {
    await send({
      to: email,
      subject: `Payment unsuccessful — ${planTitle} on SmileBaba`,
      html: baseTemplate({
        title: "Payment Failed",
        previewText: `Your payment for ${planTitle} was not completed.`,
        body: `
          ${heading("Payment Not Completed")}
          ${subheading(`Hi ${displayName}, your payment for ${planTitle} did not go through.`)}
          <div style="background:#FEF2F2;border:1px solid #FECACA;border-radius:12px;padding:16px 20px;margin:0 0 24px;">
            <p style="font-size:14px;color:#DC2626;margin:0;font-weight:600;">
              ❌ Payment failed
            </p>
            <p style="font-size:13px;color:#991B1B;margin:8px 0 0;line-height:1.6;">
              ${failureReason ?? "Your payment could not be processed. No money has been taken from your account."}
            </p>
          </div>
          <p style="font-size:14px;color:${BRAND.textDark};line-height:1.7;margin:0 0 20px;">
            You can retry your payment at any time. Your account has not been charged.
          </p>
          ${ctaButton("Try again", `${APP}/subscription`)}
          ${divider()}
          <p style="font-size:13px;color:${BRAND.textMuted};line-height:1.6;margin:0;">
            If money was deducted from your account, please contact us at
            <a href="mailto:support@smilebabahub.com" style="color:${BRAND.yellow};font-weight:700;">
              support@smilebabahub.com
            </a>
          </p>
        `,
      }),
    }).catch(() => {});
    return;
  }

  // ── SUCCESS email ─────────────────────────────────────────────────────────
  const expiry = new Date(expiresAt).toLocaleDateString("en-GH", {
    dateStyle: "long",
  });
  const features = PLAN_FEATURES[planId] ?? PLAN_FEATURES.standard;
  const featureList = features
    .map(
      (f) =>
        `<li style="font-size:13px;color:${BRAND.textDark};padding:3px 0;">✅ ${f}</li>`,
    )
    .join("");

  await send({
    to: email,
    subject: `🎉 Your ${planTitle} subscription is active — SmileBaba Hub`,
    html: baseTemplate({
      title: "Subscription Activated",
      previewText: `Your ${planTitle} is now active. Start posting listings!`,
      body: `
        ${heading("You're now a vendor! 🎉")}
        ${subheading(`Hi ${displayName}, your ${planTitle} plan is live and ready.`)}
        <p style="font-size:15px;color:${BRAND.textDark};line-height:1.7;margin:0 0 20px;">
          Welcome to SmileBaba Hub vendor network. You can now post listings,
          boost your ads to the top of search results, and reach buyers across Ghana and Nigeria.
        </p>
        ${infoBox([
          ["Plan", planTitle],
          [
            "Billing",
            `${billingCycle.charAt(0).toUpperCase() + billingCycle.slice(1)}ly`,
          ],
          ["Amount paid", price],
          ["Currency", currency],
          ["Active until", expiry],
        ])}
        <div style="background:#F9FAFB;border-radius:12px;padding:16px 20px;margin:0 0 24px;">
          <p style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:${BRAND.textMuted};margin:0 0 12px;">
            What's included in your plan
          </p>
          <ul style="margin:0;padding:0 0 0 4px;list-style:none;">
            ${featureList}
          </ul>
        </div>
        ${ctaButton("Go to vendor dashboard", `${APP}/vendor/dashboard`)}
        <p style="font-size:13px;color:${BRAND.textMuted};text-align:center;margin:16px 0 0;">
          Or <a href="${APP}/sell" style="color:${BRAND.yellow};font-weight:700;">post your first listing now →</a>
        </p>
        ${divider()}
        <p style="font-size:13px;color:${BRAND.textMuted};line-height:1.6;margin:0;">
          Questions? Email us at
          <a href="mailto:support@smilebabahub.com" style="color:${BRAND.yellow};font-weight:700;">
            support@smilebabahub.com
          </a>
        </p>
      `,
    }),
  });

  // ── To admin ──
  await send({
    to: ADMIN(),
    subject: `New subscription: ${displayName} — ${planTitle}`,
    html: baseTemplate({
      title: "New Subscription",
      previewText: `${displayName} just subscribed to ${planTitle}.`,
      body: `
        ${adminBadge()}
        ${heading("New Subscription")}
        ${subheading(`${displayName} just activated a vendor subscription.`)}
        ${infoBox([
          ["Vendor", displayName],
          ["Email", email],
          ["Plan", planTitle],
          ["Billing", billingCycle],
          ["Amount", price],
          ["Currency", currency],
          ["Expires", expiry],
          ["Time", new Date().toLocaleString("en-GH")],
        ])}
        ${ctaButton("View in admin", `${APP}/admin/subscriptions`)}
      `,
    }),
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// 3. AD BOOST ACTIVATED
// ═══════════════════════════════════════════════════════════════════════════════
export async function sendBoostEmails({
  username,
  email,
  adTitle,
  adId,
  tier,
  tierLabel,
  days,
  amount,
  currency,
}) {
  const sym = currency === "NGN" ? "₦" : "₵";
  const displayName = username || email;
  const price = `${sym}${Number(amount).toLocaleString()}`;

  // ── To user ──
  await send({
    to: email,
    subject: `Your ad is now boosted: ${adTitle}`,
    html: baseTemplate({
      title: "Ad Boost Activated",
      previewText: `Your ad "${adTitle}" is now boosted for ${days} days.`,
      body: `
        ${heading("Your Ad is Now Boosted!")}
        ${subheading(`Hi ${displayName}, your ad is now getting priority placement.`)}
        <p style="font-size:15px;color:${BRAND.textDark};line-height:1.7;margin:0 0 20px;">
          Your boosted ad will appear higher in search results and reach more buyers
          across your country for the next ${days} days.
        </p>
        ${infoBox([
          ["Ad title", adTitle],
          ["Boost tier", tierLabel],
          ["Duration", `${days} days`],
          ["Amount paid", price],
          [
            "Expires",
            new Date(Date.now() + days * 86400000).toLocaleDateString("en-GH", {
              dateStyle: "long",
            }),
          ],
        ])}
        ${ctaButton("View your ad", `${APP}/ads/${adId}`)}
        ${divider()}
        <p style="font-size:13px;color:${BRAND.textMuted};line-height:1.6;margin:0;">
          Want to boost more ads? Visit your
          <a href="${APP}/vendor/boost" style="color:${BRAND.yellow};font-weight:700;">
            vendor boost page &rarr;
          </a>
        </p>
      `,
    }),
  });

  // ── To admin ──
  await send({
    to: ADMIN(),
    subject: `Ad boost: ${displayName} — ${tierLabel}`,
    html: baseTemplate({
      title: "Ad Boost Activated",
      previewText: `${displayName} boosted an ad (${tierLabel}).`,
      body: `
        ${adminBadge()}
        ${heading("Ad Boost Activated")}
        ${subheading(`${displayName} just paid for an ad boost.`)}
        ${infoBox([
          ["Vendor", displayName],
          ["Email", email],
          ["Ad title", adTitle],
          ["Boost tier", tierLabel],
          ["Duration", `${days} days`],
          ["Amount", price],
          ["Currency", currency],
          ["Time", new Date().toLocaleString("en-GH")],
        ])}
        ${ctaButton("View ad", `${APP}/ads/${adId}`)}
      `,
    }),
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// 4. PURCHASE RECEIPT (subscription + boost) — vendor gets a formatted receipt
// ═══════════════════════════════════════════════════════════════════════════════

// Shared receipt helper used by both subscription and boost receipts
function receiptId(txRef) {
  // e.g. txRef = "smilebaba-gh-69c98f475abd5fe362fe43bc-1776804619608"
  // → receipt number SMB-69C98F (last 6 chars of the UUID segment, uppercase)
  const parts = String(txRef ?? "").split("-");
  const seg = parts[2] ?? parts[1] ?? parts[0] ?? "000000";
  return `SMB-${seg.slice(0, 8).toUpperCase()}`;
}

function receiptRow(label, value, bold = false) {
  return `
    <tr>
      <td style="padding:10px 16px;font-size:13px;color:${BRAND.textMuted};
        border-bottom:1px solid ${BRAND.border};">${label}</td>
      <td style="padding:10px 16px;font-size:13px;font-weight:${bold ? 800 : 600};
        color:${BRAND.textDark};text-align:right;border-bottom:1px solid ${BRAND.border};">
        ${value}
      </td>
    </tr>`;
}

function receiptTable(rows) {
  return `
  <table width="100%" cellpadding="0" cellspacing="0"
    style="border:1px solid ${BRAND.border};border-radius:12px;
           overflow:hidden;margin:20px 0;border-collapse:collapse;">
    <thead>
      <tr style="background:${BRAND.black};">
        <th style="padding:10px 16px;font-size:11px;font-weight:700;
          color:${BRAND.yellow};text-align:left;text-transform:uppercase;
          letter-spacing:0.05em;">Description</th>
        <th style="padding:10px 16px;font-size:11px;font-weight:700;
          color:${BRAND.yellow};text-align:right;text-transform:uppercase;
          letter-spacing:0.05em;">Amount</th>
      </tr>
    </thead>
    <tbody>
      ${rows.map(([desc, amt, bold]) => receiptRow(desc, amt, bold)).join("")}
    </tbody>
  </table>`;
}

/**
 * Subscription purchase receipt — sent to vendor + admin
 * Called from sendSubscriptionEmails (success path)
 */
export async function sendSubscriptionReceipt({
  username,
  email,
  planId,
  planTitle,
  billingCycle,
  amount,
  currency,
  txRef,
  expiresAt,
  isUpgrade = false,
}) {
  const sym = currency === "NGN" ? "₦" : "₵";
  const displayName = username || email;
  const price = `${sym}${Number(amount).toLocaleString()}`;
  const receipt = receiptId(txRef);
  const expiry = new Date(expiresAt).toLocaleDateString("en-GH", {
    dateStyle: "long",
  });
  const today = new Date().toLocaleDateString("en-GH", { dateStyle: "long" });
  const action = isUpgrade ? "Subscription Upgrade" : "New Subscription";

  // ── To vendor ────────────────────────────────────────────────────────────
  await send({
    to: email,
    subject: `Receipt: ${planTitle} — ${receipt}`,
    html: baseTemplate({
      title: `${action} Receipt`,
      previewText: `Your receipt for ${planTitle}. Receipt: ${receipt}`,
      body: `
        ${heading(`${action} Receipt`)}
        ${subheading(`Hi ${displayName}, thank you for your payment. Here is your receipt.`)}

        <!-- Receipt header -->
        <div style="background:${BRAND.gray};border-radius:12px;padding:16px 20px;
          margin:0 0 4px;display:flex;justify-content:space-between;">
          <div>
            <p style="margin:0;font-size:11px;font-weight:700;color:${BRAND.textMuted};
              text-transform:uppercase;letter-spacing:0.05em;">Receipt number</p>
            <p style="margin:4px 0 0;font-size:18px;font-weight:900;color:${BRAND.textDark};
              font-family:monospace;">${receipt}</p>
          </div>
          <div style="text-align:right;">
            <p style="margin:0;font-size:11px;font-weight:700;color:${BRAND.textMuted};
              text-transform:uppercase;letter-spacing:0.05em;">Date</p>
            <p style="margin:4px 0 0;font-size:13px;font-weight:600;
              color:${BRAND.textDark};">${today}</p>
          </div>
        </div>

        ${receiptTable([
          ["SmileBaba Hub", "", false],
          [planTitle, price, false],
          [
            `${billingCycle === "monthly" ? "Monthly" : "Annual"} billing`,
            "",
            false,
          ],
          ["Total paid", price, true],
        ])}

        ${infoBox([
          ["Plan", planTitle],
          ["Billing", billingCycle === "monthly" ? "Monthly" : "Annual"],
          ["Valid from", today],
          ["Valid until", expiry],
          ["Currency", currency],
          ["Reference", receipt],
        ])}

        <p style="font-size:14px;color:${BRAND.textDark};line-height:1.7;margin:0 0 24px;">
          Your vendor subscription is now active. You can post listings, boost your ads
          to the top of results, and reach buyers across Ghana and Nigeria.
        </p>

        <table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">
          <tr>
            <td style="padding-right:8px;">
              ${ctaButton("Go to dashboard →", `${APP}/vendor/dashboard`)}
            </td>
          </tr>
          <tr>
            <td style="padding-top:12px;text-align:center;">
              <a href="${APP}/sell"
                style="font-size:13px;color:${BRAND.textMuted};text-decoration:none;">
                Post your first listing &rarr;
              </a>
            </td>
          </tr>
        </table>

        ${divider()}
        <p style="font-size:12px;color:${BRAND.textMuted};line-height:1.6;margin:0;">
          Keep this email as your payment receipt.
          Questions? Email
          <a href="mailto:support@smilebabahub.com"
            style="color:${BRAND.yellow};font-weight:700;">
            support@smilebabahub.com
          </a>
          and quote reference <strong>${receipt}</strong>.
        </p>
      `,
    }),
  }).catch((e) => console.error("[receipt email] vendor:", e.message));

  // ── To admin ──────────────────────────────────────────────────────────────
  await send({
    to: ADMIN(),
    subject: `[${action}] ${displayName} — ${planTitle} — ${receipt}`,
    html: baseTemplate({
      title: action,
      previewText: `${displayName} subscribed to ${planTitle}. Ref: ${receipt}`,
      body: `
        ${adminBadge()}
        ${heading(action)}
        ${subheading(`${displayName} just completed a subscription payment.`)}
        ${infoBox([
          ["Vendor", displayName],
          ["Email", email],
          ["Plan", planTitle],
          ["Plan ID", planId],
          ["Billing", billingCycle],
          ["Amount", price],
          ["Currency", currency],
          ["Valid until", expiry],
          ["Receipt", receipt],
          ["Tx ref", txRef ?? "—"],
          ["Time", new Date().toLocaleString("en-GH")],
        ])}
        ${ctaButton("View in admin dashboard", `${APP}/admin/subscriptions`)}
        <p style="font-size:12px;color:${BRAND.textMuted};margin:16px 0 0;text-align:center;">
          <a href="${APP}/admin/users" style="color:${BRAND.yellow};">View user profile &rarr;</a>
        </p>
      `,
    }),
  }).catch((e) => console.error("[receipt email] admin:", e.message));
}

/**
 * Boost purchase receipt — sent to vendor + admin
 */
export async function sendBoostReceipt({
  username,
  email,
  adTitle,
  adId,
  tier,
  tierLabel,
  days,
  amount,
  currency,
  txRef,
}) {
  const sym = currency === "NGN" ? "₦" : "₵";
  const displayName = username || email;
  const price = `${sym}${Number(amount).toLocaleString()}`;
  const receipt = receiptId(txRef);
  const today = new Date().toLocaleDateString("en-GH", { dateStyle: "long" });
  const expiry = new Date(Date.now() + days * 86400000).toLocaleDateString(
    "en-GH",
    { dateStyle: "long" },
  );

  // ── To vendor ─────────────────────────────────────────────────────────────
  await send({
    to: email,
    subject: `Receipt: Ad Boost — ${adTitle} — ${receipt}`,
    html: baseTemplate({
      title: "Ad Boost Receipt",
      previewText: `Your ad boost receipt. ${adTitle} is now boosted. Ref: ${receipt}`,
      body: `
        ${heading("Ad Boost Receipt")}
        ${subheading(`Hi ${displayName}, your ad has been successfully boosted.`)}

        <div style="background:${BRAND.gray};border-radius:12px;padding:16px 20px;margin:0 0 4px;">
          <div>
            <p style="margin:0;font-size:11px;font-weight:700;color:${BRAND.textMuted};
              text-transform:uppercase;letter-spacing:0.05em;">Receipt number</p>
            <p style="margin:4px 0 0;font-size:18px;font-weight:900;color:${BRAND.textDark};
              font-family:monospace;">${receipt}</p>
          </div>
        </div>

        ${receiptTable([
          ["Ad Boost — SmileBaba Hub", "", false],
          [adTitle, "", false],
          [tierLabel + " boost tier", price, false],
          [`${days}-day duration`, "", false],
          ["Total paid", price, true],
        ])}

        ${infoBox([
          ["Ad title", adTitle],
          ["Boost tier", tierLabel],
          ["Duration", `${days} days`],
          ["Boost from", today],
          ["Boost until", expiry],
          ["Amount paid", price],
          ["Currency", currency],
          ["Reference", receipt],
        ])}

        <p style="font-size:14px;color:${BRAND.textDark};line-height:1.7;margin:0 0 24px;">
          ⚡ Your ad is now getting priority placement in search results and
          will reach more buyers across Ghana and Nigeria for the next ${days} days.
        </p>

        ${ctaButton("View your boosted ad →", `${APP}/ads/${adId}`)}

        <p style="text-align:center;margin:12px 0 0;">
          <a href="${APP}/vendor/dashboard"
            style="font-size:13px;color:${BRAND.textMuted};text-decoration:none;">
            Go to vendor dashboard &rarr;
          </a>
        </p>

        ${divider()}
        <p style="font-size:12px;color:${BRAND.textMuted};line-height:1.6;margin:0;">
          Questions? Email
          <a href="mailto:support@smilebabahub.com"
            style="color:${BRAND.yellow};font-weight:700;">support@smilebabahub.com</a>
          and quote reference <strong>${receipt}</strong>.
        </p>
      `,
    }),
  }).catch((e) => console.error("[boost receipt] vendor:", e.message));

  // ── To admin ───────────────────────────────────────────────────────────────
  await send({
    to: ADMIN(),
    subject: `[Boost] ${displayName} — ${tierLabel} — ${receipt}`,
    html: baseTemplate({
      title: "Ad Boost",
      previewText: `${displayName} boosted "${adTitle}". Ref: ${receipt}`,
      body: `
        ${adminBadge()}
        ${heading("Ad Boost Activated")}
        ${subheading(`${displayName} just paid for an ad boost.`)}
        ${infoBox([
          ["Vendor", displayName],
          ["Email", email],
          ["Ad title", adTitle],
          ["Boost tier", tierLabel],
          ["Duration", `${days} days`],
          ["Amount", price],
          ["Currency", currency],
          ["Boost until", expiry],
          ["Receipt", receipt],
          ["Tx ref", txRef ?? "—"],
          ["Time", new Date().toLocaleString("en-GH")],
        ])}
        ${ctaButton("View ad", `${APP}/ads/${adId}`)}
        <p style="font-size:12px;color:${BRAND.textMuted};margin:16px 0 0;text-align:center;">
          <a href="${APP}/admin/subscriptions?type=boost" style="color:${BRAND.yellow};">
            View all boosts in admin &rarr;
          </a>
        </p>
      `,
    }),
  }).catch((e) => console.error("[boost receipt] admin:", e.message));
}

// ═══════════════════════════════════════════════════════════════════════════════
// 4. MARKETER REGISTRATION
// ═══════════════════════════════════════════════════════════════════════════════
export async function sendMarketerRegistrationEmails({
  name,
  email,
  referralCode,
}) {
  // ── To marketer ──
  await send({
    to: email,
    subject: "Welcome to the SmileBaba Marketer Program!",
    html: baseTemplate({
      title: "Marketer Registration",
      previewText: `Your referral code is ${referralCode}. Start earning today!`,
      body: `
        ${heading("Welcome to the Marketer Program!")}
        ${subheading(`Hi ${name}, you're officially a SmileBaba marketer.`)}
        <p style="font-size:15px;color:${BRAND.textDark};line-height:1.7;margin:0 0 20px;">
          Share your referral code with vendors and earn
          <strong>15% commission</strong> on every subscription they purchase.
          Vendors who use your code also get a 15% discount — a win for everyone.
        </p>
        ${infoBox([
          ["Your name", name],
          ["Email", email],
          [
            "Referral code",
            `<span style="font-family:monospace;font-size:15px;
                               font-weight:900;color:${BRAND.yellow};">${referralCode}</span>`,
          ],
          ["Commission", "15% per referred subscription"],
          ["Vendor discount", "15% off their plan"],
        ])}
        <div style="background:${BRAND.black};border-radius:12px;padding:20px;
          text-align:center;margin:20px 0;">
          <p style="margin:0 0 8px;font-size:13px;color:#999;">Your referral link</p>
          <p style="margin:0;font-family:monospace;font-size:14px;
            color:${BRAND.yellow};word-break:break-all;">
            https://smilebabahub.com/subscribe?ref=${referralCode}
          </p>
        </div>
        ${ctaButton("View your dashboard", `${APP}/marketer/dashboard`)}
        ${divider()}
        <p style="font-size:13px;color:${BRAND.textMuted};line-height:1.6;margin:0;">
          Share your code on WhatsApp, social media, or directly with vendors.
          You get paid every time someone subscribes using your link.
        </p>
      `,
    }),
  });

  // ── To admin ──
  await send({
    to: ADMIN(),
    subject: `New marketer: ${name}`,
    html: baseTemplate({
      title: "New Marketer Registered",
      previewText: `${name} just joined the SmileBaba marketer program.`,
      body: `
        ${adminBadge()}
        ${heading("New Marketer Registered")}
        ${subheading(`${name} just signed up as a SmileBaba marketer.`)}
        ${infoBox([
          ["Name", name],
          ["Email", email],
          ["Referral code", referralCode],
          ["Time", new Date().toLocaleString("en-GH")],
        ])}
        ${ctaButton("View in admin", `${APP}/admin/marketers`)}
      `,
    }),
  });
}

// ── Admin direct / bulk email ──────────────────────────────────────────────
export async function sendAdminDirectEmail({ to, name, subject, message }) {
  const html = baseTemplate({
    title: subject,
    previewText: message.slice(0, 100),
    body: `
      ${heading(`Hi ${name || "there"},`)}
      <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#333;">
        ${message.replace(/\n/g, "<br/>")}
      </p>
      ${divider()}
      <p style="margin:0;font-size:13px;color:#888;text-align:center;">
        This message was sent by the SmileBaba admin team.<br/>
        Questions? Reply to this email or visit
        <a href="https://smilebabahub.com" style="color:#ffc105;">smilebabahub.com</a>
      </p>
    `,
  });
  await send({ to, subject, html });
}

// ── sendDirectEmail — generic helper for any email with html body ──────────
// Used by chatNotifier and other ad-hoc sends.
export async function sendDirectEmail({ to, subject, html, text }) {
  if (!to || !subject || (!html && !text)) {
    console.warn("[sendDirectEmail] missing required field");
    return;
  }
  // Previously built its own Gmail transport with TLS verification turned
  // off. Now shares the one transport. Still throws on failure because
  // chatNotifier relies on that.
  const r = await deliver({ to, subject, html: html ?? text, text });
  if (!r.ok) throw new Error(r.error);
  return r;
}




// ═══════════════════════════════════════════════════════════════════════
// 5. CONTACT FORM
// ═══════════════════════════════════════════════════════════════════════
 
/** Topics that shouldn't sit in a queue overnight. */
const URGENT_TOPICS = ["money", "report"];
 
export async function sendContactEmails({
  reference,
  topic,
  topicLabel,
  name,
  email,
  phone,
  orderReference,
  message,
}) {
  const urgent = URGENT_TOPICS.includes(topic);
  const displayName = name || email;
 
  // ── To the sender ────────────────────────────────────────────────
  await send({
    to: email,
    subject: `We've got your message — ${reference}`,
    html: baseTemplate({
      title: "Message received",
      previewText: `Your reference is ${reference}. We'll reply within ${urgent ? "12" : "24"} hours.`,
      body: `
        ${heading("Message received")}
        ${subheading(`Hi ${displayName.split(" ")[0]}, thanks for getting in touch.`)}
 
        <p style="font-size:15px;color:${BRAND.textDark};line-height:1.7;margin:0 0 20px;">
          ${
            urgent
              ? "Because this involves money or a safety report, it's been prioritised. Expect a reply within <strong>12 hours</strong>."
              : "We'll reply to this address within <strong>24 hours</strong>."
          }
        </p>
 
        ${infoBox([
          [
            "Reference",
            `<span style="font-family:monospace;font-weight:900;
              color:${BRAND.yellow};">${reference}</span>`,
          ],
          ["Topic", topicLabel ?? topic ?? "General"],
          ...(orderReference ? [["Order/transfer", orderReference]] : []),
          ["Received", new Date().toLocaleString("en-GH")],
        ])}
 
        <div style="background:${BRAND.gray};border-radius:12px;padding:16px 20px;margin:0 0 8px;">
          <p style="margin:0 0 8px;font-size:11px;font-weight:700;
            text-transform:uppercase;letter-spacing:0.05em;color:${BRAND.textMuted};">
            What you sent us
          </p>
          <p style="margin:0;font-size:13px;color:${BRAND.textDark};
            line-height:1.6;white-space:pre-wrap;">${escapeHtml(message)}</p>
        </div>
 
        ${divider()}
        <p style="font-size:13px;color:${BRAND.textMuted};line-height:1.6;margin:0;">
          You can reply to this email to add anything you've forgotten —
          it reaches the same person.
        </p>
      `,
    }),
  });
 
  // ── To the team ──────────────────────────────────────────────────
  await send({
    to: ADMIN(),
    replyTo: email,
    subject: `${urgent ? "[URGENT] " : ""}${topicLabel ?? "Contact"} — ${displayName} — ${reference}`,
    html: baseTemplate({
      title: "New contact message",
      previewText: `${displayName}: ${message.slice(0, 90)}`,
      body: `
        ${adminBadge()}
        ${heading(urgent ? "Urgent contact message" : "New contact message")}
        ${subheading(`${displayName} has been in touch. Reply to this email to answer them directly.`)}
 
        ${infoBox([
          ["Reference", reference],
          ["Topic", topicLabel ?? topic ?? "General"],
          ["Name", displayName],
          ["Email", email],
          ...(phone ? [["Phone", phone]] : []),
          ...(orderReference ? [["Order/transfer", orderReference]] : []),
          ["Time", new Date().toLocaleString("en-GH")],
        ])}
 
        <div style="background:${BRAND.gray};border-radius:12px;padding:16px 20px;">
          <p style="margin:0;font-size:14px;color:${BRAND.textDark};
            line-height:1.7;white-space:pre-wrap;">${escapeHtml(message)}</p>
        </div>
 
        ${ctaButton("Open admin inbox", `${APP}/admin/support`)}
      `,
    }),
  });
}
 
// ═══════════════════════════════════════════════════════════════════════
// 6. ACCOUNT DELETION
//
// Three emails across the lifecycle. The confirmation one matters most —
// without it, anyone who knows an email address could close the account
// behind it.
// ═══════════════════════════════════════════════════════════════════════
 
export async function sendDeletionConfirmEmail({
  username,
  email,
  confirmUrl,
  graceDays,
}) {
  await send({
    to: email,
    subject: "Confirm your SmileBaba Hub account deletion",
    html: baseTemplate({
      title: "Confirm account deletion",
      previewText: "Nothing has been deleted yet. Confirm to continue.",
      body: `
        ${heading("Confirm account deletion")}
        ${subheading(`Hi ${username || "there"}, we received a request to delete your account.`)}
 
        <div style="background:#FEF3C7;border:1px solid ${BRAND.yellow};
          border-radius:12px;padding:16px 20px;margin:0 0 24px;">
          <p style="margin:0;font-size:14px;font-weight:700;color:#92400E;">
            Nothing has been deleted yet
          </p>
          <p style="margin:8px 0 0;font-size:13px;color:#B45309;line-height:1.6;">
            We need you to confirm first, so nobody else can close your account.
          </p>
        </div>
 
        <p style="font-size:15px;color:${BRAND.textDark};line-height:1.7;margin:0 0 4px;">
          If this was you, confirm below. This link expires in 48 hours.
        </p>
 
        <div style="text-align:center;margin:28px 0 0;">
          <a href="${confirmUrl}" style="display:inline-block;background:#DC2626;
            color:${BRAND.white};font-weight:900;font-size:15px;padding:14px 36px;
            border-radius:50px;text-decoration:none;letter-spacing:0.3px;">
            Confirm account deletion
          </a>
        </div>
 
        <p style="font-size:13px;color:${BRAND.textMuted};line-height:1.6;
          margin:24px 0 0;text-align:center;">
          Your account is then deleted after <strong>${graceDays} days</strong>.
          Signing in before that cancels the request.
        </p>
 
        ${divider()}
        <p style="font-size:13px;color:${BRAND.textDark};line-height:1.6;margin:0 0 12px;">
          <strong>If this wasn't you</strong>, ignore this email — nothing will
          happen. You may also want to change your password.
        </p>
        <p style="font-size:12px;color:${BRAND.textMuted};line-height:1.6;margin:0;">
          Some records are kept after deletion where the law requires it.
          <a href="${APP}/legal/privacy#account-deletion"
            style="color:${BRAND.yellow};font-weight:700;">Read why &rarr;</a>
        </p>
      `,
    }),
  });
 
  // Privacy team gets a heads-up so nothing lands unnoticed
  await send({
    to: process.env.PRIVACY_EMAIL || ADMIN(),
    subject: `Deletion request — ${email}`,
    html: baseTemplate({
      title: "Account deletion requested",
      previewText: `${email} requested deletion. Awaiting their confirmation.`,
      body: `
        ${adminBadge()}
        ${heading("Account deletion requested")}
        ${subheading("Awaiting the user's email confirmation. No action needed yet.")}
        ${infoBox([
          ["User", username || "—"],
          ["Email", email],
          ["Grace period", `${graceDays} days after confirmation`],
          ["Time", new Date().toLocaleString("en-GH")],
        ])}
      `,
    }),
  });
}
 
export async function sendDeletionScheduledEmail({
  username,
  email,
  scheduledFor,
}) {
  const when = new Date(scheduledFor).toLocaleDateString("en-GH", {
    dateStyle: "long",
  });
 
  await send({
    to: email,
    subject: "Your SmileBaba Hub account will be deleted",
    html: baseTemplate({
      title: "Deletion confirmed",
      previewText: `Your account will be deleted on ${when}.`,
      body: `
        ${heading("Deletion confirmed")}
        ${subheading(`Hi ${username || "there"}, your request is confirmed.`)}
        ${infoBox([
          ["Account", email],
          ["Deletion date", when],
          ["Status", "Scheduled"],
        ])}
        <div style="background:#F0FDF4;border:1px solid #BBF7D0;border-radius:12px;
          padding:16px 20px;margin:0 0 24px;">
          <p style="margin:0;font-size:14px;font-weight:700;color:#166534;">
            Changed your mind?
          </p>
          <p style="margin:8px 0 0;font-size:13px;color:#15803D;line-height:1.6;">
            Sign in before ${when} and the request is cancelled automatically.
            Nothing else to do.
          </p>
        </div>
        ${ctaButton("Sign in to cancel", `${APP}/login`)}
      `,
    }),
  });
}
 
export async function sendDeletionCompleteEmail({
  email,
  retentionNotes = [],
}) {
  const notes = retentionNotes.length
    ? `
      <div style="background:${BRAND.gray};border-radius:12px;padding:16px 20px;margin:0 0 24px;">
        <p style="margin:0 0 10px;font-size:11px;font-weight:700;
          text-transform:uppercase;letter-spacing:0.05em;color:${BRAND.textMuted};">
          Records we're required to keep
        </p>
        <ul style="margin:0;padding:0 0 0 18px;">
          ${retentionNotes
            .map(
              (n) =>
                `<li style="font-size:13px;color:${BRAND.textDark};padding:3px 0;">${escapeHtml(n)}</li>`,
            )
            .join("")}
        </ul>
        <p style="margin:12px 0 0;font-size:12px;color:${BRAND.textMuted};line-height:1.6;">
          These hold only what's legally necessary and aren't used for
          anything else.
        </p>
      </div>`
    : "";
 
  await send({
    to: email,
    subject: "Your SmileBaba Hub account has been deleted",
    html: baseTemplate({
      title: "Account deleted",
      previewText: "Your account and personal information have been removed.",
      body: `
        ${heading("Your account has been deleted")}
        ${subheading("Your personal information has been removed as requested.")}
        ${notes}
        <p style="font-size:14px;color:${BRAND.textDark};line-height:1.7;margin:0 0 24px;">
          Thanks for having been part of SmileBaba Hub. You're welcome back
          any time — a new account starts fresh.
        </p>
        ${divider()}
        <p style="font-size:12px;color:${BRAND.textMuted};line-height:1.6;margin:0;">
          Questions about your data? Email
          <a href="mailto:privacy@smilebabahub.com"
            style="color:${BRAND.yellow};font-weight:700;">privacy@smilebabahub.com</a>
        </p>
      `,
    }),
  });
}



export async function sendPasswordResetEmail({
  email,
  username,
  resetUrl,
  expiresInMinutes = 30,
}) {
  return send({
    to: email,
    subject: "Reset your SmileBaba Hub password",
    html: baseTemplate({
      title: "Reset your password",
      previewText: `This link works for ${expiresInMinutes} minutes.`,
      body: `
        ${heading("Reset your password")}
        ${subheading(`Hi ${username || "there"}, we got a request to reset your password.`)}
 
        <p style="font-size:15px;color:${BRAND.textDark};line-height:1.7;margin:0 0 24px;">
          Click below to choose a new one. This link works for
          <strong>${expiresInMinutes} minutes</strong> and can only be used once.
        </p>
 
        ${ctaButton("Choose a new password", resetUrl)}
 
        <p style="font-size:12px;color:${BRAND.textMuted};line-height:1.6;margin:20px 0 0;text-align:center;">
          Button not working? Paste this into your browser:<br>
          <span style="word-break:break-all;color:${BRAND.textDark};">${resetUrl}</span>
        </p>
 
        ${divider()}
 
        <p style="font-size:13px;color:${BRAND.textDark};line-height:1.6;margin:0;">
          <strong>If this wasn't you</strong>, ignore this email — your password
          stays as it is. Nobody can change it without this link.
        </p>
      `,
    }),
  });
}

export async function sendPasswordChangedEmail({ email, username, at }) {
  return send({
    to: email,
    subject: "Your SmileBaba Hub password was changed",
    html: baseTemplate({
      title: "Password changed",
      previewText: "If this wasn't you, contact us straight away.",
      body: `
        ${heading("Your password was changed")}
        ${subheading(`Hi ${username || "there"}, this is just to let you know.`)}
 
        ${infoBox([
          ["Account", email],
          ["Changed", new Date(at).toLocaleString("en-GH")],
        ])}
 
        <p style="font-size:14px;color:${BRAND.textDark};line-height:1.7;margin:0 0 20px;">
          You've been signed out everywhere else, so anyone using your account
          on another device will need the new password.
        </p>
 
        <div style="background:#FEF2F2;border:1px solid #FECACA;border-radius:12px;padding:16px 20px;">
          <p style="margin:0;font-size:14px;font-weight:700;color:#991B1B;">
            Didn't do this?
          </p>
          <p style="margin:8px 0 0;font-size:13px;color:#B91C1C;line-height:1.6;">
            Someone else may have access to your email. Contact us immediately at
            <a href="mailto:support@smilebabahub.com" style="color:#991B1B;font-weight:700;">support@smilebabahub.com</a>.
          </p>
        </div>
      `,
    }),
  });
}
 
// ─── util ────────────────────────────────────────────────────────────
// User-supplied text goes into HTML emails, so it has to be escaped.
function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
 

// ═══════════════════════════════════════════════════════════════════════
// CAMPAIGN EMAIL (bulk / marketing)
//
// Used by lib/campaignRunner.js. The admin's text is escaped, line breaks
// kept, and links in it made clickable. Every campaign email carries an
// unsubscribe link — Gmail and Yahoo send bulk mail without one to spam,
// and it's required by law in most places.
// ═══════════════════════════════════════════════════════════════════════
const esc = (s = "") =>
  String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const safeHttpUrl = (u) => {
  try {
    const url = new URL(String(u));
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
};

export function renderCampaignEmail({ name, subject, message, ctaLabel, ctaUrl, unsubscribeUrl }) {
  const bodyHtml = esc(message)
    .replace(/(https?:\/\/[^\s<]+)/g, (m) => `<a href="${m}" style="color:#b45309;">${m}</a>`)
    .replace(/\n/g, "<br/>");
  const cta = safeHttpUrl(ctaUrl);
  const html = baseTemplate({
    title: esc(subject),
    previewText: esc(String(message).slice(0, 110)),
    body: `
      ${heading(`Hi ${esc(name || "there")},`)}
      <p style="margin:0 0 20px;font-size:15px;line-height:1.7;color:#333;">${bodyHtml}</p>
      ${cta && ctaLabel ? ctaButton(esc(ctaLabel), cta) : ""}
      ${divider()}
      <p style="margin:0;font-size:12px;color:#888;text-align:center;line-height:1.6;">
        You're getting this because you have a SmileBaba Hub account.<br/>
        ${unsubscribeUrl ? `<a href="${unsubscribeUrl}" style="color:#888;">Unsubscribe from announcements</a>` : ""}
      </p>
    `,
  });
  const text =
    `Hi ${name || "there"},\n\n${message}\n\n` +
    (cta && ctaLabel ? `${ctaLabel}: ${cta}\n\n` : "") +
    (unsubscribeUrl ? `Unsubscribe: ${unsubscribeUrl}\n` : "");
  return { html, text };
}

// ═══════════════════════════════════════════════════════════════════════
// SMILESTAYS HOST INVITE — an admin set up this host's account
// ═══════════════════════════════════════════════════════════════════════
export async function sendHostInviteEmail({ email, name, setPasswordUrl, listings = 0, days = 7 }) {
  const safe = (v) => String(v ?? "").replace(/[<>&"]/g, "");
  const html = baseTemplate({
    title: "Your SmileStays host account is ready",
    previewText: "Set your password to manage your bookings.",
    body: `
      ${heading(`Welcome to SmileStays, ${safe(name) || "host"}`)}
      ${subheading("Our team has set up your host account on SmileBaba Hub.")}
      <p style="font-size:15px;color:${BRAND.textDark};line-height:1.7;margin:0 0 16px;">
        ${listings > 0 ? `We've listed <strong>${listings} place${listings === 1 ? "" : "s"}</strong> for you. ` : ""}
        Guests book and pay on SmileBaba, and the money is held safely until they check in.
        Choose a password to see your bookings, chat with guests and update your listings.
      </p>
      ${ctaButton("Set my password", setPasswordUrl)}
      <p style="font-size:12px;color:${BRAND.textMuted};line-height:1.6;margin:20px 0 0;text-align:center;">
        This link works for ${days} days and only once. Button not working? Paste this into your browser:<br>
        <span style="word-break:break-all;color:${BRAND.textDark};">${setPasswordUrl}</span>
      </p>
      ${divider()}
      <p style="font-size:13px;color:${BRAND.textDark};line-height:1.6;margin:0;">
        Questions? Call or WhatsApp us on <strong>+233 26 978 3374</strong>.
      </p>
    `,
  });
  return send({ to: email, subject: "Your SmileStays host account is ready", html });
}

// ═══════════════════════════════════════════════════════════════════════
// HOST: a booking was PAID — accept it
// ═══════════════════════════════════════════════════════════════════════
const esc6 = (v) => String(v ?? "").replace(/[<>&"]/g, "");

export async function sendHostBookingEmail({ email, name, property, dates, nights, guests, guestName, payout, reference, url }) {
  return send({
    to: email,
    subject: `New paid booking: ${esc6(property)} (${esc6(dates)})`,
    html: baseTemplate({
      title: "New paid booking",
      previewText: `${esc6(guestName)} paid for ${esc6(dates)}. Accept the booking.`,
      body: `
        ${heading(`You have a new booking, ${esc6(name) || "host"}`)}
        ${subheading("The guest has paid. We hold the money safely until they check in.")}
        ${infoBox([
          ["Place", esc6(property)],
          ["Dates", `${esc6(dates)} (${Number(nights) || 1} night${Number(nights) === 1 ? "" : "s"})`],
          ["Guests", String(Number(guests) || 1)],
          ["Guest", esc6(guestName)],
          ["Your payout", esc6(payout)],
          ["Reference", esc6(reference)],
        ])}
        ${ctaButton("Accept the booking", url)}
        <p style="font-size:13px;color:${BRAND.textMuted};line-height:1.6;margin:16px 0 0;text-align:center;">
          Accept it so the guest knows they're confirmed. If you can't host them, decline and they're refunded in full.
        </p>
      `,
    }),
  });
}

// ═══════════════════════════════════════════════════════════════════════
// VENDOR: an order was PAID — prepare it
// ═══════════════════════════════════════════════════════════════════════
export async function sendVendorOrderEmail({ email, name, items, total, reference, url }) {
  return send({
    to: email,
    subject: `New paid order ${esc6(reference)} on SmileBaba Hub`,
    html: baseTemplate({
      title: "New paid order",
      previewText: "A customer has paid. Prepare the order.",
      body: `
        ${heading(`New order, ${esc6(name) || "seller"}`)}
        ${subheading("The customer has paid. We hold the money until they receive it.")}
        ${infoBox([
          ["Items", esc6(items)],
          ["Total", esc6(total)],
          ["Reference", esc6(reference)],
        ])}
        ${ctaButton("View the order", url)}
      `,
    }),
  });
}

// ═══════════════════════════════════════════════════════════════════════
// SECURITY: new sign-in / account locked
// ═══════════════════════════════════════════════════════════════════════
export async function sendNewSignInEmail({ email, username, device, place, at, secureUrl }) {
  return send({
    to: email,
    subject: "New sign-in to your SmileBaba Hub account",
    html: baseTemplate({
      title: "New sign-in",
      previewText: "Was this you? If not, secure your account now.",
      body: `
        ${heading("New sign-in to your account")}
        ${subheading(`Hi ${esc6(username) || "there"}, we noticed a sign-in from a device we haven't seen before.`)}
        ${infoBox([
          ["Device", esc6(device)],
          ["Location", esc6(place) || "Unknown"],
          ["Time", new Date(at).toLocaleString("en-GH", { timeZone: "Africa/Accra" }) + " (GMT)"],
        ])}
        <p style="font-size:14px;color:${BRAND.textDark};line-height:1.7;margin:0 0 16px;">If this was you, you can ignore this email.</p>
        <div style="background:#FEF2F2;border:1px solid #FECACA;border-radius:12px;padding:16px 20px;">
          <p style="margin:0;font-size:14px;font-weight:700;color:#991B1B;">Wasn't you?</p>
          <p style="margin:8px 0 12px;font-size:13px;color:#B91C1C;line-height:1.6;">
            Tap below. We'll sign everyone out of your account straight away and help you choose a new password.
          </p>
          <a href="${secureUrl}" style="display:inline-block;background:#991B1B;color:#fff;padding:10px 18px;border-radius:10px;font-weight:700;font-size:13px;text-decoration:none;">Secure my account</a>
        </div>
      `,
    }),
  });
}

export async function sendAccountLockedEmail({ email, username, minutes, resetUrl }) {
  return send({
    to: email,
    subject: "Too many sign-in attempts on your SmileBaba Hub account",
    html: baseTemplate({
      title: "Sign-in paused",
      previewText: "We paused sign-in after several wrong passwords.",
      body: `
        ${heading("We paused sign-in to protect your account")}
        ${subheading(`Hi ${esc6(username) || "there"}, someone entered the wrong password for your account several times.`)}
        <p style="font-size:14px;color:${BRAND.textDark};line-height:1.7;margin:0 0 16px;">
          Sign-in is paused for ${Number(minutes) || 15} minutes. If it was you, just wait and try again,
          or reset your password now. If it wasn't you, reset your password — and turn on
          Google Authenticator in Account → Security for extra protection.
        </p>
        ${ctaButton("Reset my password", resetUrl)}
      `,
    }),
  });
}
