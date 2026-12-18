// outreachRoutes.js — Outreach Email Composer API (Pass 1 · Feature 3).
//
// POST /api/outreach/drafts  (authenticated, rate limited)
//   Builds personalized outreach email drafts from the user's OWN saved
//   companies or research results. Template drafts are free; optional AI
//   polish costs 1 credit per 10 emails and is charged ONLY on success.
//   Writes drafts only — never sends email.
'use strict';

const express = require('express');
const mongoose = require('mongoose');
const crypto = require('crypto');
const router = express.Router();

const { resolveUserId } = require('./auth');
const User = require('./User');
const Lead = require('./Lead');
const MarketplaceLedger = require('./MarketplaceLedger');
const { makeRateLimiter } = require('./rateLimit');
const { buildTemplateDrafts, polishWithAi, TONES, GOALS } = require('./outreachDrafts');

const batchLimiter = makeRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 10,
  message: 'Too many draft batches this hour. Please wait and try again.'
});

const MAX_BATCH = 50;
const AI_EMAILS_PER_CREDIT = 10;
const ID_RE = /^[A-Za-z0-9_.@-]{1,160}$/; // ids may be ObjectIds, saved ids, or domains

// Pull a human string out of loosely-shaped company data (contract fields
// store {value, source, ...} objects; names may live on nested objects).
function pick(obj, keys, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 3) return '';
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  for (const k of keys) {
    const v = obj[k];
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const inner = pick(v, ['value', 'name', 'text', 'email', 'title'], depth + 1);
      if (inner) return inner;
    }
  }
  return '';
}

function firstContactFromList(d, contract) {
  const lists = [d.contacts, d.decisionMakers, d.decision_makers, d.key_contacts, contract.contacts, contract.decision_makers];
  for (const list of lists) {
    if (Array.isArray(list) && list.length) {
      const c = list[0] && typeof list[0] === 'object' ? list[0] : {};
      const name = pick(c, ['name', 'fullName', 'full_name', 'contactName']) || cleanName(pick(c, ['value']));
      const email = pick(c, ['email', 'workEmail', 'work_email']);
      const role = pick(c, ['title', 'role', 'jobTitle', 'job_title', 'position']);
      if (name || email) return { name, email, role };
    }
  }
  return null;
}

function cleanName(s) {
  const t = String(s || '').trim();
  return /^[A-Za-z .'\-]{2,60}$/.test(t) ? t : '';
}

function rowFromCompanyLike(data, companyId) {
  const d = data || {};
  const contract = d.contract || d.optional_metadata || d.enrichment || {};
  const contact = firstContactFromList(d, contract);
  const companyName = pick(d, ['companyName', 'company_name', 'name', 'company']) || 'your company';
  const domain = pick(d, ['companyDomain', 'domain', 'website', 'companyWebsite', 'url']);
  const industry = pick(d, ['industry', 'companyIndustry', 'industryName', 'sector']);
  const city = pick(d, ['city', 'location', 'companyCity', 'headquarters', 'country']);
  const summary = pick(d, ['companyInformation', 'company_information', 'summary', 'about', 'description', 'whyMatched', 'why_matched']);
  const contactName = (contact && contact.name) ||
    pick(d, ['contactName', 'contact_name', 'decisionMakerName', 'decision_maker_name']) ||
    cleanName(pick(contract, ['decision_maker', 'decision_maker_name', 'key_contact', 'primary_contact', 'contact_name', 'full_name']));
  const contactEmail = (contact && contact.email) ||
    pick(d, ['contactEmail', 'contact_email', 'companyEmail', 'company_email', 'workEmail']) ||
    pick(contract, ['decision_maker_email', 'contact_email', 'email', 'work_email', 'company_email']);
  const role = (contact && contact.role) ||
    pick(d, ['role', 'title', 'jobTitle', 'job_title', 'position']) ||
    pick(contract, ['decision_maker_title', 'decision_maker_role', 'title', 'role', 'job_title']);
  const angle = pick(d, ['outreachAngle', 'outreach_angle', 'angle']);
  return {
    companyId: String(companyId || ''),
    companyName: cleanName(companyName) || String(companyName).slice(0, 120),
    domain,
    industry: String(industry).slice(0, 120),
    city: String(city).slice(0, 80),
    summary: String(summary).slice(0, 400),
    contactName: String(contactName).slice(0, 120),
    contactEmail: String(contactEmail).slice(0, 160),
    role: String(role).slice(0, 120),
    angle: String(angle).slice(0, 240)
  };
}

async function rowsFromSaved(userId, ids) {
  const SavedCompany = mongoose.models.SavedCompany;
  if (!SavedCompany) return [];
  const docs = await SavedCompany.find({ userId, companyId: { $in: ids } }).lean();
  return docs.map((sc) => rowFromCompanyLike(sc.companyData, sc.companyId));
}

function companyMatchesId(c, wanted) {
  const aliases = [c && c._id, c && c.companyId, c && c.companyDomain, c && c.domain, c && c.companyName, c && c.name]
    .filter(Boolean).map((x) => String(x).toLowerCase());
  return wanted.some((w) => aliases.includes(w));
}

async function rowsFromLead(userId, jobId, ids) {
  const lead = await Lead.findOne({ userId, jobId }).lean();
  if (!lead || !Array.isArray(lead.companies)) return [];
  const wanted = ids.map((x) => String(x).toLowerCase());
  const rows = [];
  for (const c of lead.companies) {
    if (!companyMatchesId(c, wanted)) continue;
    const cid = String((c && (c._id || c.companyId || c.companyDomain || c.companyName)) || '');
    rows.push(rowFromCompanyLike(c, cid));
    if (rows.length >= MAX_BATCH) break;
  }
  return rows;
}

router.post('/drafts', batchLimiter, async (req, res) => {
  try {
    const userId = resolveUserId(req);
    if (!userId) return res.status(401).json({ ok: false, error: 'Not authenticated' });

    const { scope, jobId, ids, goal, tone, senderName, senderCompany, ai } = req.body || {};
    if (scope !== 'saved' && scope !== 'lead') {
      return res.status(400).json({ ok: false, error: 'INVALID_SCOPE', message: "scope must be 'saved' or 'lead'." });
    }
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_BATCH ||
        ids.some((id) => typeof id !== 'string' || !ID_RE.test(id))) {
      return res.status(400).json({ ok: false, error: 'INVALID_SELECTION', message: `Select between 1 and ${MAX_BATCH} companies.` });
    }
    if (scope === 'lead' && (typeof jobId !== 'string' || !ID_RE.test(jobId))) {
      return res.status(400).json({ ok: false, error: 'INVALID_JOB', message: 'A valid search job id is required.' });
    }
    const g = String(goal || 'intro');
    const t = String(tone || 'friendly');
    if (!GOALS.includes(g) || !TONES.includes(t)) {
      return res.status(400).json({ ok: false, error: 'INVALID_OPTIONS', message: 'Unknown goal or tone.' });
    }

    const user = await User.findById(userId);
    if (!user) return res.status(401).json({ ok: false, error: 'Not authenticated' });

    const rows = scope === 'saved'
      ? await rowsFromSaved(userId, ids)
      : await rowsFromLead(userId, jobId, ids);
    if (!rows.length) {
      return res.status(404).json({ ok: false, error: 'NO_DATA', message: 'No matching companies found for this request.' });
    }

    const wantAi = ai === true;
    const cost = wantAi ? Math.ceil(rows.length / AI_EMAILS_PER_CREDIT) : 0;
    const state = user.getCreditState();
    if (state.totalRemaining < cost) {
      return res.status(402).json({
        ok: false,
        error: 'INSUFFICIENT_CREDITS',
        message: `AI polish costs ${cost} ${cost === 1 ? 'credit' : 'credits'} for ${rows.length} ${rows.length === 1 ? 'email' : 'emails'}. You have ${state.totalRemaining} ${state.totalRemaining === 1 ? 'credit' : 'credits'}.`,
        required: cost,
        available: state.totalRemaining
      });
    }

    const opts = {
      goal: g,
      tone: t,
      senderName: String(senderName || '').slice(0, 80),
      senderCompany: String(senderCompany || '').slice(0, 80)
    };
    let drafts = buildTemplateDrafts(rows, opts);
    let polished = false;
    if (wantAi) {
      try {
        drafts = await polishWithAi(drafts, rows, opts);
        polished = drafts.some((d) => d.polished);
      } catch (err) {
        console.error('[Outreach] AI polish failed — serving template drafts:', err && err.message ? err.message : err);
      }
    }

    // Charge only for successful AI polish (template fallback stays free).
    if (polished && cost > 0) {
      const consumed = user.consumeCredits(cost);
      if (!consumed) {
        return res.status(409).json({ ok: false, error: 'CONFLICT', message: 'Credit balance changed during generation. Please retry.' });
      }
      await user.save();
      try {
        await MarketplaceLedger.create({
          userId: user._id,
          type: 'outreach_generation',
          creditsMilli: cost * 1000,
          entryKey: `outreach:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`
        });
      } catch (ledgerErr) {
        console.error('[Outreach] Ledger entry failed (drafts still delivered):', ledgerErr.message);
      }
    }

    const remaining = user.getCreditState().totalRemaining;
    try { res.setHeader('x-credits-remaining', String(remaining)); } catch (_) { /* informational */ }
    return res.json({
      ok: true,
      drafts: drafts.map((d) => ({
        companyId: d.companyId,
        to: { name: d.contactName || '', email: d.contactEmail || '' },
        role: d.role || '',
        company: d.companyName,
        subject: d.subject,
        body: d.body,
        polished: d.polished === true
      })),
      cost: polished ? cost : 0,
      aiFallback: wantAi && !polished,
      creditsRemaining: remaining
    });
  } catch (err) {
    console.error('[Outreach] drafts error:', err && err.stack ? err.stack : err);
    return res.status(500).json({ ok: false, error: 'SERVER_ERROR', message: 'Could not generate drafts.' });
  }
});

module.exports = router;
