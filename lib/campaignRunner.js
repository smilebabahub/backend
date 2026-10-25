// lib/campaignRunner.js
//
// Sends email campaigns in the background.
//
// WHY THE OLD BULK EMAIL "DIDN'T WORK"
//   · It ran inside the HTTP request handler, one email every 3 seconds
//     plus a DNS lookup each. 2,000 users ≈ 2 hours — Render restarts or
//     sleeps long before that, and the loop just dies. Nothing recorded
//     how far it got.
//   · It counted every email as "sent" because the mail helper never
//     throws — failures were invisible.
//   · No unsubscribe link, so Gmail/Yahoo push bulk mail to spam.
//
// HOW THIS WORKS
//   · A campaign is a document (models/emailCampaignModel.js).
//   · This runner takes recipients in _id order, 100 at a time, sends them
//     with ONE Resend batch request, and saves the cursor + counts.
//   · Each batch has an idempotency key, so if the server dies mid-batch
//     and resumes, Resend won't deliver that batch twice.
//   · When the email plan's limit is reached it pauses and resumes itself
//     an hour later. A sweep every 5 minutes (started from index.js) picks
//     up anything paused, or anything left "sending" by a restart.

import crypto from "crypto";
import User from "../models/user.js";
import Marketer from "../models/marketerModel.js";
import EmailCampaign from "../models/emailCampaignModel.js";
import { deliverBatch, activeProvider } from "./mailer.js";
import { renderCampaignEmail } from "./emailService.js";

const BATCH = 100; // Resend's batch maximum
const PAUSE_BETWEEN_BATCHES_MS = 700; // Resend allows ~2 requests/second
const QUOTA_PAUSE_MS = 60 * 60 * 1000; // plan limit hit → try again in an hour
const MAX_RETRIES = 5;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ── Unsubscribe links ─────────────────────────────────────────────────────
// u = <kind><id>, kind "u" user or "m" marketer; t = HMAC so nobody can
// unsubscribe someone else by editing the id.
function unsubSecret() {
  return process.env.UNSUBSCRIBE_SECRET || process.env.JWT_ACCESS_SECRET || "dev-only-secret";
}
export function unsubscribeToken(key) {
  return crypto.createHmac("sha256", unsubSecret()).update(`unsub:${key}`).digest("hex").slice(0, 32);
}
export function verifyUnsubscribe(key, token) {
  if (typeof key !== "string" || typeof token !== "string" || token.length !== 32) return false;
  const expected = unsubscribeToken(key);
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(token));
}
function unsubscribeUrl(key) {
  const base = (process.env.API_PUBLIC_URL || "https://smilebababackend-vvok.onrender.com").replace(/\/+$/, "");
  return `${base}/smilebaba/email/unsubscribe?u=${encodeURIComponent(key)}&t=${unsubscribeToken(key)}`;
}

// ── Audience ──────────────────────────────────────────────────────────────
export function audienceQuery({ segment = "all", country = "" } = {}) {
  if (segment === "marketers") {
    return { model: Marketer, kind: "m", query: { isActive: { $ne: false }, emailMarketingOptOut: { $ne: true } } };
  }
  const q = {
    isActive: { $ne: false },
    isDeleted: { $ne: true },
    isSuspended: { $ne: true },
    emailMarketingOptOut: { $ne: true },
    email: { $exists: true, $nin: [null, ""], $not: /@deleted\.smilebabahub\.com$/ },
  };
  if (segment === "vendors") {
    q.$or = [{ role: "vendor" }, { storeName: { $exists: true, $nin: [null, ""] } }];
  } else if (segment === "buyers") {
    q.role = "guest";
    q.storeName = { $in: [null, ""] };
  } else if (segment === "users") {
    q.role = { $in: ["guest", "vendor"] };
  } else if (segment === "subscribers") {
    q["subscription.plan"] = { $nin: [null, "Basic"] };
    q["subscription.expiresAt"] = { $gt: new Date() };
  }
  if (country === "Ghana" || country === "Nigeria") q.country = country;
  return { model: User, kind: "u", query: q };
}

export async function countAudience(audience) {
  if (audience?.segment === "test") return 1;
  const { model, query } = audienceQuery(audience);
  return model.countDocuments(query);
}

// ── One campaign ──────────────────────────────────────────────────────────
const running = new Set(); // campaign ids being worked on in this process

function buildMessage(c, r, kind) {
  const key = `${kind}${r._id}`;
  const unsub = kind === "t" ? null : unsubscribeUrl(key);
  const { html, text } = renderCampaignEmail({
    name: r.name ?? r.username,
    subject: c.subject,
    message: c.message,
    ctaLabel: c.ctaLabel,
    ctaUrl: c.ctaUrl,
    unsubscribeUrl: unsub,
  });
  return {
    to: String(r.email).trim().toLowerCase(),
    subject: c.subject,
    html,
    text,
    replyTo: process.env.SUPPORT_EMAIL || "support@smilebabahub.com",
    headers: unsub
      ? {
          "List-Unsubscribe": `<${unsub}>`,
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        }
      : undefined,
  };
}

async function runOne(campaignId) {
  const id = String(campaignId);
  if (running.has(id)) return;
  running.add(id);
  try {
    let c = await EmailCampaign.findById(id);
    if (!c || !["sending", "paused"].includes(c.status)) return;
    if (c.status === "paused") {
      if (!c.resumeAfter || c.resumeAfter > new Date()) return; // paused by an admin, or waiting
      c.status = "sending";
      c.resumeAfter = null;
      await c.save();
    }

    if (!activeProvider()) {
      c.status = "failed";
      c.lastError = "No email provider configured on the server (set RESEND_API_KEY and EMAIL_FROM on Render).";
      await c.save();
      return;
    }

    // Test send: just the admin's own address
    if (c.audience.segment === "test") {
      const r = await deliverBatch([buildMessage(c, { _id: c.createdBy, email: c.audience.testEmail, username: "there" }, "t")]);
      c.sent = r.sent;
      c.failed = r.ok ? 0 : 1;
      c.lastError = r.ok ? "" : String(r.error ?? "");
      c.status = r.ok ? "completed" : "failed";
      c.completedAt = new Date();
      await c.save();
      return;
    }

    const { model, kind, query } = audienceQuery(c.audience);
    let retries = 0;

    for (;;) {
      // Re-read status each batch so Pause/Cancel in the admin takes effect
      const fresh = await EmailCampaign.findById(id).select("status").lean();
      if (!fresh || fresh.status !== "sending") return;

      const q = c.lastRecipientId ? { ...query, _id: { $gt: c.lastRecipientId } } : query;
      const recipients = await model
        .find(q)
        .sort({ _id: 1 })
        .limit(BATCH)
        .select(kind === "m" ? "_id email name" : "_id email username")
        .lean();

      if (!recipients.length) {
        await EmailCampaign.updateOne(
          { _id: id },
          { $set: { status: "completed", completedAt: new Date(), lastError: "" } },
        );
        console.log(`[campaign] ${id} completed: ${c.sent} sent, ${c.failed} failed, ${c.skipped} skipped`);
        return;
      }

      const valid = recipients.filter((r) => EMAIL_RE.test(String(r.email ?? "").trim()));
      const skipped = recipients.length - valid.length;
      const messages = valid.map((r) => buildMessage(c, r, kind));
      const lastId = recipients[recipients.length - 1]._id;

      const result = messages.length
        ? await deliverBatch(messages, { idempotencyKey: `campaign-${id}-${lastId}` })
        : { ok: true, sent: 0, failed: 0 };

      if (result.quotaExceeded && !result.partial) {
        c.status = "paused";
        c.resumeAfter = new Date(Date.now() + QUOTA_PAUSE_MS);
        c.lastError = `Email plan limit reached — will continue automatically at ${c.resumeAfter.toISOString().slice(11, 16)} UTC. (${result.error ?? ""})`;
        await c.save();
        console.warn(`[campaign] ${id} paused: ${result.error}`);
        return;
      }
      if (result.retryAfterMs && !result.partial) {
        retries += 1;
        if (retries > MAX_RETRIES) {
          c.status = "paused";
          c.resumeAfter = new Date(Date.now() + 10 * 60 * 1000);
          c.lastError = `Provider kept failing (${result.error}). Retrying in 10 minutes.`;
          await c.save();
          return;
        }
        await wait(result.retryAfterMs * retries);
        continue; // same batch again (same idempotency key)
      }
      if (result.fatal) {
        c.status = "failed";
        c.lastError = String(result.error ?? "Email provider rejected the request");
        await c.save();
        console.error(`[campaign] ${id} failed: ${c.lastError}`);
        return;
      }
      retries = 0;

      // Partial (non-Resend provider hit its limit mid-batch): only move the
      // cursor past the ones that were actually processed.
      let cursor = lastId;
      if (result.partial) {
        const processed = (result.sent ?? 0) + (result.failed ?? 0);
        cursor = processed > 0 ? valid[processed - 1]._id : c.lastRecipientId;
      }

      c.sent += result.sent ?? 0;
      c.failed += result.failed ?? 0;
      c.skipped += skipped;
      c.lastRecipientId = cursor;
      if (result.error) c.lastError = String(result.error).slice(0, 300);
      if (result.partial) {
        c.status = "paused";
        c.resumeAfter = new Date(Date.now() + QUOTA_PAUSE_MS);
        c.lastError = `Email plan limit reached — continuing automatically later. (${result.error ?? ""})`;
      }
      await EmailCampaign.updateOne(
        { _id: id, status: "sending" },
        {
          $set: {
            sent: c.sent,
            failed: c.failed,
            skipped: c.skipped,
            lastRecipientId: c.lastRecipientId,
            lastError: c.lastError,
            ...(result.partial ? { status: "paused", resumeAfter: c.resumeAfter } : {}),
          },
        },
      );
      if (result.partial) return;

      await wait(PAUSE_BETWEEN_BATCHES_MS);
    }
  } catch (err) {
    console.error(`[campaign] ${id} crashed:`, err.message);
    await EmailCampaign.updateOne(
      { _id: id },
      { $set: { status: "paused", resumeAfter: new Date(Date.now() + 5 * 60 * 1000), lastError: err.message } },
    ).catch(() => {});
  } finally {
    running.delete(id);
  }
}

/** Start (or continue) a campaign in the background. Returns immediately. */
export function kickCampaign(id) {
  setImmediate(() => runOne(id));
}

/** Picks up campaigns left "sending" by a restart, and paused ones that are due. */
export async function sweepCampaigns() {
  try {
    const due = await EmailCampaign.find({
      $or: [
        { status: "sending" },
        { status: "paused", resumeAfter: { $ne: null, $lte: new Date() } },
      ],
    })
      .select("_id")
      .limit(5)
      .lean();
    for (const c of due) kickCampaign(c._id);
  } catch (err) {
    console.error("[campaign] sweep failed:", err.message);
  }
}

let timer = null;
export function startCampaignRunner() {
  if (timer) return;
  setTimeout(sweepCampaigns, 15_000); // shortly after boot: resume interrupted sends
  timer = setInterval(sweepCampaigns, 5 * 60 * 1000);
  timer.unref?.();
  console.log("[campaign] runner started (resumes interrupted campaigns every 5 min)");
}

export { runOne as _runOneForTests };
