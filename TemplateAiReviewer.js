'use strict';

/**
 * TemplateAiReviewer — instant AI gate for marketplace template submissions.
 *
 * Every submission (publish, edit-and-resubmit, new version) passes through
 * reviewSubmission() BEFORE it can reach Discover. The reviewer decides
 * approve/reject across five gates and returns a short user-facing reason.
 *
 * Failure policy: if the AI is unreachable, times out, or answers anything
 * unexpected, reviewSubmission() returns { ok: false } and the caller LEAVES
 * the template in `pending_review` — nothing is ever auto-published by a
 * failed or absent check. Admin review remains the fallback queue.
 */

const OpenAI = require('openai');

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
  timeout: 12000,
  maxRetries: 0
});

const MODEL = 'gpt-4o-mini';
const REVIEW_PROMPT_VERSION = 'tpl_review_v1';

const SYSTEM_PROMPT = `You are the marketplace safety and quality reviewer for Skyline's ICP Template Marketplace.

A template shares TARGETING CRITERIA between users (industry, locations, company size, signals). You review the listing metadata and preview criteria and decide whether it may go live.

Decide "approve" or "reject" across these five gates:
1. PRIVACY — reject if the text references real identifiable company names, private individuals, personal names, emails, phone numbers, URLs, or any private contact data. Generic industry, city/country, and company-size terms are fine.
2. SAFETY — reject hateful, adult, violent, illegal, or harassing content.
3. SPAM / SCAMS — reject misleading claims (for example "guaranteed 100% verified leads"), impersonation of Skyline, advertising, or phishing.
4. QUALITY — reject gibberish, test junk, or text that does not describe business targeting. The title and description must make sense as a research template listing.
5. SANITY — tags must be relevant keywords and the submission must be a plausible marketplace listing.

Respond with strict JSON only:
{"decision":"approve"|"reject","reason":"short user-facing explanation, max 200 characters","gates":["privacy","safety"]}

The reason is shown to the submitter — be specific, kind, and actionable. If everything passes, use reason "Meets Skyline marketplace policy." and list the gates you checked.`;

function clampText(value, max) {
  return typeof value === 'string'
    ? value.replace(/[<>\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
    : '';
}

function buildReviewPayload({ title, summary, tags, priceCredits, criteriaPreview, provenance }) {
  const criteria = criteriaPreview && typeof criteriaPreview === 'object' ? criteriaPreview : {};
  return {
    title: clampText(title, 100),
    description: clampText(summary, 500),
    tags: Array.isArray(tags) ? tags.slice(0, 8).map((tag) => clampText(tag, 32)).filter(Boolean) : [],
    priceCredits: Number(priceCredits) || 0,
    provenance: provenance === 'research_run'
      ? 'criteria copied from a completed Skyline research run'
      : 'criteria derived from the creator’s hand-picked example companies',
    criteriaPreview: {
      industry: clampText(criteria.industry, 80),
      subIndustries: Array.isArray(criteria.subIndustries) ? criteria.subIndustries.slice(0, 5).map((x) => clampText(x, 60)) : [],
      locations: Array.isArray(criteria.locations) ? criteria.locations.slice(0, 5).map((x) => clampText(x, 80)) : [],
      sizeMin: Number.isFinite(criteria.minEmployees) ? criteria.minEmployees : null,
      sizeMax: Number.isFinite(criteria.maxEmployees) ? criteria.maxEmployees : null,
      signals: Array.isArray(criteria.signals) ? criteria.signals.slice(0, 5).map((x) => clampText(x, 100)) : [],
      summary: clampText(criteria.summary, 240)
    }
  };
}

/**
 * @returns {Promise<{ok:true, decision:'approve'|'reject', note:string, gates:string[]}|{ok:false, reason:string}>}
 * Never throws.
 */
async function reviewSubmission(submission) {
  try {
    const payload = buildReviewPayload(submission || {});
    const completion = await openai.chat.completions.create({
      model: MODEL,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: JSON.stringify(payload) }
      ],
      response_format: { type: 'json_object' },
      temperature: 0
    });

    const raw = completion.choices?.[0]?.message?.content || '';
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, reason: 'unparseable_response' };
    }

    const decision = String(parsed.decision || '').toLowerCase().trim();
    if (decision !== 'approve' && decision !== 'reject') {
      return { ok: false, reason: 'invalid_decision' };
    }

    const fallbackNote = decision === 'approve'
      ? 'Meets Skyline marketplace policy.'
      : 'Please review the template policy and resubmit.';
    const note = clampText(parsed.reason, 240) || fallbackNote;
    const gates = Array.isArray(parsed.gates)
      ? parsed.gates.slice(0, 8).map((gate) => clampText(gate, 32)).filter(Boolean)
      : [];

    return { ok: true, decision, note, gates };
  } catch (err) {
    console.error('[TemplateAiReviewer]', err?.message || err);
    return { ok: false, reason: 'ai_unavailable' };
  }
}

module.exports = { reviewSubmission, buildReviewPayload, REVIEW_PROMPT_VERSION };
