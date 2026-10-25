// controllers/campaignController.js
//
// Bulk email (campaigns) for admins, plus the public unsubscribe link.
//
//   GET    /admin/campaigns                 list + progress
//   GET    /admin/campaigns/preview         ?segment=&country= → { count }
//   POST   /admin/campaigns                 { subject, message, ctaLabel?, ctaUrl?, segment, country?, test? }
//   POST   /admin/campaigns/:id/pause
//   POST   /admin/campaigns/:id/resume
//   POST   /admin/campaigns/:id/cancel
//   POST   /admin/email/bulk                (old admin screens — now creates a campaign)
//
//   GET    /email/unsubscribe?u=&t=         public, shows a confirmation page
//   POST   /email/unsubscribe?u=&t=         public, one-click (Gmail/Yahoo button)

import mongoose from "mongoose";
import User from "../models/user.js";
import Marketer from "../models/marketerModel.js";
import EmailCampaign from "../models/emailCampaignModel.js";
import { activeProvider } from "../lib/mailer.js";
import { countAudience, kickCampaign, verifyUnsubscribe } from "../lib/campaignRunner.js";

const SEGMENTS = ["all", "users", "vendors", "buyers", "subscribers", "marketers"];
const clean = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const isObjectId = (v) => mongoose.isValidObjectId(v) && /^[a-f0-9]{24}$/i.test(String(v));

function readAudience(body = {}) {
  // Old screens send `audience`, new one sends `segment`
  const segment = SEGMENTS.includes(body.segment) ? body.segment
    : SEGMENTS.includes(body.audience) ? body.audience
    : "all";
  const country = ["Ghana", "Nigeria"].includes(body.country) ? body.country : "";
  return { segment, country };
}

function validate(body) {
  const subject = clean(body.subject, 150);
  const message = clean(body.message, 10_000);
  const ctaLabel = clean(body.ctaLabel, 40);
  let ctaUrl = clean(body.ctaUrl, 500);
  if (subject.length < 3) return { error: "Add a subject." };
  if (message.length < 10) return { error: "Write a bit more in the message." };
  if (ctaUrl) {
    try {
      const u = new URL(ctaUrl);
      if (!/^https?:$/.test(u.protocol)) throw new Error();
    } catch {
      return { error: "The button link must start with https://" };
    }
  }
  if (ctaUrl && !ctaLabel) return { error: "Give the button a label." };
  if (!ctaUrl) ctaUrl = "";
  return { subject, message, ctaLabel: ctaUrl ? ctaLabel : "", ctaUrl };
}

async function create(req, res, { legacy = false } = {}) {
  if (!activeProvider()) {
    return res.status(503).json({
      message: "Email isn't set up on the server. Add RESEND_API_KEY and EMAIL_FROM in Render → Environment.",
      code: "MAILER_NOT_CONFIGURED",
    });
  }
  const v = validate(req.body ?? {});
  if (v.error) return res.status(400).json({ message: v.error });

  const isTest = req.body?.test === true || req.body?.test === "true";
  let audience = readAudience(req.body);
  let total;

  if (isTest) {
    const me = await User.findById(req.user.userId).select("email").lean();
    if (!me?.email) return res.status(400).json({ message: "Your admin account has no email." });
    audience = { segment: "test", country: "", testEmail: me.email };
    total = 1;
  } else {
    total = await countAudience(audience);
    if (total === 0) {
      return res.status(400).json({ message: "Nobody matches that audience.", code: "EMPTY_AUDIENCE" });
    }
    // One real campaign at a time — two at once just split the rate limit
    const busy = await EmailCampaign.exists({ status: "sending", "audience.segment": { $ne: "test" } });
    if (busy) {
      return res.status(409).json({
        message: "Another campaign is still sending. Wait for it to finish, or pause it first.",
        code: "CAMPAIGN_BUSY",
      });
    }
  }

  const campaign = await EmailCampaign.create({
    ...v,
    audience,
    total,
    status: "sending",
    createdBy: req.user.userId,
    startedAt: new Date(),
  });
  kickCampaign(campaign._id);

  res.status(202).json({
    message: isTest
      ? `Test email on its way to ${audience.testEmail}.`
      : `Sending to ${total.toLocaleString()} ${total === 1 ? "person" : "people"}. Track progress in Admin → Campaigns.`,
    campaign,
    ...(legacy ? { queued: total } : {}),
  });
}

export const createCampaign = async (req, res) => {
  try {
    await create(req, res);
  } catch (err) {
    console.error("[campaign] create:", err);
    res.status(500).json({ message: "Couldn't start the campaign." });
  }
};

/** POST /admin/email/bulk — kept so the existing Users/Marketers screens work */
export const sendBulkEmail = async (req, res) => {
  try {
    await create(req, res, { legacy: true });
  } catch (err) {
    console.error("[campaign] bulk:", err);
    res.status(500).json({ message: "Couldn't start the bulk email." });
  }
};

export const previewCampaignAudience = async (req, res) => {
  try {
    const count = await countAudience(readAudience(req.query));
    res.json({ count, provider: activeProvider() });
  } catch (err) {
    res.status(500).json({ message: "Couldn't count the audience." });
  }
};

export const listCampaigns = async (req, res) => {
  try {
    const campaigns = await EmailCampaign.find()
      .sort({ createdAt: -1 })
      .limit(30)
      .select("-message")
      .populate("createdBy", "username")
      .lean();
    res.json({ campaigns, provider: activeProvider() });
  } catch (err) {
    res.status(500).json({ message: "Couldn't load campaigns." });
  }
};

async function setStatus(req, res, from, to, extra = {}) {
  if (!isObjectId(req.params.id)) return res.status(400).json({ message: "Invalid id" });
  const c = await EmailCampaign.findOneAndUpdate(
    { _id: req.params.id, status: { $in: from } },
    { $set: { status: to, ...extra } },
    { new: true },
  ).lean();
  if (!c) return res.status(409).json({ message: "That campaign can't be changed right now." });
  if (to === "sending") kickCampaign(c._id);
  res.json({ campaign: c });
}

export const pauseCampaign = (req, res) =>
  setStatus(req, res, ["sending"], "paused", { resumeAfter: null, lastError: "Paused by an admin" })
    .catch(() => res.status(500).json({ message: "Couldn't pause." }));

export const resumeCampaign = (req, res) =>
  setStatus(req, res, ["paused", "failed"], "sending", { resumeAfter: null, lastError: "" })
    .catch(() => res.status(500).json({ message: "Couldn't resume." }));

export const cancelCampaign = (req, res) =>
  setStatus(req, res, ["sending", "paused"], "cancelled", { completedAt: new Date() })
    .catch(() => res.status(500).json({ message: "Couldn't cancel." }));

// ── Public: unsubscribe ───────────────────────────────────────────────────
function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head>
<body style="margin:0;background:#f6f6f6;font-family:Helvetica,Arial,sans-serif;color:#111">
<div style="max-width:440px;margin:60px auto;background:#fff;border-radius:16px;padding:32px;border:1px solid #eee;text-align:center">
<div style="font-size:22px;font-weight:900"><span style="color:#ffc105">SmileBaba</span> Hub</div>
<h1 style="font-size:20px;margin:24px 0 8px">${title}</h1><p style="color:#555;line-height:1.6;font-size:15px">${body}</p>
<p style="margin-top:24px"><a href="https://smilebabahub.com" style="color:#b45309">Back to SmileBaba Hub</a></p></div></body></html>`;
}

export const unsubscribe = async (req, res) => {
  const key = String(req.query.u ?? "");
  const token = String(req.query.t ?? "");
  const m = key.match(/^([um])([a-f0-9]{24})$/i);
  res.set("Content-Type", "text/html; charset=utf-8");
  res.set("Cache-Control", "no-store");
  if (!m || !verifyUnsubscribe(key, token)) {
    return res.status(400).send(page("Link not valid", "This unsubscribe link is broken or incomplete. Email support@smilebabahub.com and we'll remove you."));
  }
  try {
    const model = m[1].toLowerCase() === "m" ? Marketer : User;
    await model.updateOne({ _id: m[2] }, { $set: { emailMarketingOptOut: true } });
    if (req.method === "POST") return res.status(200).send("OK"); // one-click from the mail app
    return res.send(page("You're unsubscribed", "You won't get announcement emails from us any more. Receipts, password resets and security emails will still reach you."));
  } catch {
    return res.status(500).send(page("Something went wrong", "Please try the link again in a minute."));
  }
};
