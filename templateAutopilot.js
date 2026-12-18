// templateAutopilot.js — Skyline Autopilot: automatic official template posting.
//
// Daily pipeline:
//   1. Demand scout      — recent real search queries + already-covered templates
//   2. AI drafts         — gpt-4o-mini proposes 10-20 candidate briefs (JSON)
//   3. Dedupe            — drop candidates that duplicate existing templates
//   4. Validation run    — REAL research run on the Skyline system account per
//                          candidate. The pipeline's own ICP (SearchJob.icp) and the
//                          delivered company count are the proof.
//   5. Gates             — IcpBuilder.validateIcp + the same TemplateAiReviewer
//                          policy review every human submission gets. If the AI gate
//                          is unavailable the template is HELD for human review —
//                          it is never auto-published without the policy check.
//   6. Publish           — up to AUTOPILOT_DAILY_PUBLISH_CAP/day, free to unlock,
//                          isOfficial "By Skyline", pinned to the top of Discover.
//
// Config (all optional):
//   AUTOPILOT_ENABLED            'true' (default) | 'false' = kill switch
//   AUTOPILOT_HOUR_UTC           daily run hour, UTC (default 6)
//   AUTOPILOT_DAILY_PUBLISH_CAP  max official publishes / day (default 5)
//   AUTOPILOT_DAILY_RUN_BUDGET   max validation runs / day (default 20)
//   AUTOPILOT_MIN_DELIVERED      companies a validation run must deliver (default 7;
//                                the research engine hard-caps one run at 10)
//   AUTOPILOT_MAX_CANDIDATES     max AI drafts per cycle (default 20)
//   AUTOPILOT_USER_ID | AUTOPILOT_USER_EMAIL — the system account (falls back to the
//                                first admin email; cycles are skipped if none resolves)
'use strict';

const mongoose = require('mongoose');
const OpenAI = require('openai');

const Template = require('./Template');
const TemplatePolicy = require('./TemplatePolicy');
const IcpBuilder = require('./IcpBuilder');
const TemplateAiReviewer = require('./TemplateAiReviewer');
const SearchJob = require('./SearchJob');
const Lead = require('./Lead');
const User = require('./User');
const AutopilotRun = require('./AutopilotRun');
const { generateFreeResponse } = require('./Free');

const RUN_TIMEOUT_MS = 8 * 60 * 1000; // one validation run may legitimately take minutes
const DRAFT_TIMEOUT_MS = 30 * 1000;

function config() {
  const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : d; };
  return {
    enabled: String(process.env.AUTOPILOT_ENABLED || 'true').toLowerCase() !== 'false',
    hourUtc: Math.min(23, int(process.env.AUTOPILOT_HOUR_UTC, 6)),
    publishCap: int(process.env.AUTOPILOT_DAILY_PUBLISH_CAP, 5),
    runBudget: int(process.env.AUTOPILOT_DAILY_RUN_BUDGET, 20),
    minDelivered: int(process.env.AUTOPILOT_MIN_DELIVERED, 7),
    maxCandidates: int(process.env.AUTOPILOT_MAX_CANDIDATES, 20)
  };
}

function startOfUtcDay() {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(label + '_timeout')), ms))
  ]);
}

async function resolveSystemUser() {
  const byId = String(process.env.AUTOPILOT_USER_ID || '').trim();
  if (byId && mongoose.isValidObjectId(byId)) {
    const u = await User.findById(byId).select('_id email').lean();
    if (u) return u;
  }
  const byEmail = String(process.env.AUTOPILOT_USER_EMAIL || '').trim().toLowerCase();
  if (byEmail) {
    const u = await User.findOne({ email: byEmail }).select('_id email').lean();
    if (u) return u;
  }
  const adminEmails = String(process.env.ADMIN_EMAILS || '')
    .split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  if (adminEmails.length) {
    const u = await User.findOne({ email: { $in: adminEmails } }).select('_id email').lean();
    if (u) return u;
  }
  return null;
}

// ── 1. Demand scout ──────────────────────────────────────────────────────────
async function scoutSignals(systemUserId) {
  const since = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
  const jobs = await SearchJob.find({
    createdAt: { $gte: since },
    userId: { $ne: String(systemUserId) }
  }).select('query').sort({ createdAt: -1 }).limit(300).lean();

  const freq = new Map();
  for (const j of jobs) {
    const q = String(j.query || '').trim().slice(0, 120);
    if (q.length < 6) continue;
    const key = q.toLowerCase();
    const prev = freq.get(key);
    freq.set(key, { q, n: (prev ? prev.n : 0) + 1 });
  }
  const queries = [...freq.values()].sort((a, b) => b.n - a.n).slice(0, 12).map(x => x.q);

  const published = await Template.find({ status: 'published' }).select('criteriaPreview title').lean();
  const covered = published.map(t => ({
    title: String(t.title || ''),
    industry: String((t.criteriaPreview && t.criteriaPreview.industry) || '').toLowerCase(),
    locations: ((t.criteriaPreview && t.criteriaPreview.locations) || []).map(x => String(x).toLowerCase())
  }));
  return { queries, covered };
}

// ── 2. AI drafts ─────────────────────────────────────────────────────────────
const DRAFT_SYSTEM = [
  'You design reusable search-brief templates for Skyline, a B2B company research tool.',
  'Given recent searches run by real users and the templates already published, propose NEW',
  'template briefs that fill gaps: underserved industries, locations, and buyer-intent angles.',
  '',
  'Return strict JSON: {"candidates":[{"title":"","summary":"","query":"","industry":"","locations":[],"signals":[],"tags":[]}]}',
  '- title: specific and outcome-oriented, max 60 characters',
  '- summary: 1-2 sentences on who it targets and why it finds buyers, max 220 characters',
  '- query: a natural search brief exactly as a user would type it, for example',
  '  "Find logistics companies in Nigeria with 10-50 employees that are hiring operations staff"',
  '- industry: one short industry label; locations: 0-3 country or city labels; signals: 0-5 buyer-intent signals',
  '- tags: 0-6 short lowercase tags',
  'Rules: 10-20 candidates, no duplicates, no private data (no people, emails, phones),',
  'realistic and runnable, vary industries and regions (include African and global markets).'
].join('\n');

async function draftCandidates(signals, cfg) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return { ok: false, reason: 'OPENAI_API_KEY missing' };
  const openai = new OpenAI({ apiKey });
  const userPayload = JSON.stringify({
    recent_search_queries: signals.queries,
    already_covered: signals.covered.slice(0, 40)
  });
  const completion = await withTimeout(openai.chat.completions.create({
    model: 'gpt-4o-mini',
    temperature: 0.7,
    max_tokens: 3000,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: DRAFT_SYSTEM },
      { role: 'user', content: userPayload }
    ]
  }), DRAFT_TIMEOUT_MS, 'draft');

  let raw = {};
  try { raw = JSON.parse(completion.choices[0].message.content || '{}'); } catch (_) {
    return { ok: false, reason: 'draft JSON parse failed' };
  }
  const list = Array.isArray(raw.candidates) ? raw.candidates : [];
  const out = [];
  for (const c of list) {
    const cand = {
      title: String(c.title || '').trim().slice(0, 100),
      summary: String(c.summary || '').trim().slice(0, 500),
      query: String(c.query || '').trim().slice(0, 400),
      industry: String(c.industry || '').trim().slice(0, 80),
      locations: (Array.isArray(c.locations) ? c.locations : []).map(x => String(x).trim().slice(0, 60)).filter(Boolean).slice(0, 4),
      signals: (Array.isArray(c.signals) ? c.signals : []).map(x => String(x).trim().slice(0, 100)).filter(Boolean).slice(0, 5),
      tags: (Array.isArray(c.tags) ? c.tags : []).map(x => String(x).trim().toLowerCase().slice(0, 24)).filter(Boolean).slice(0, 8)
    };
    if (cand.title.length >= 6 && cand.summary.length >= 20 && cand.query.length >= 12 && cand.industry.length >= 2) {
      out.push(cand);
    }
    if (out.length >= cfg.maxCandidates) break;
  }
  return { ok: true, candidates: out };
}

// ── 3. Dedupe ────────────────────────────────────────────────────────────────
function normalizeIndustry(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
}

function dedupeCandidates(candidates, covered) {
  const seen = new Set();
  const kept = [];
  const discarded = [];
  for (const cand of candidates) {
    const key = normalizeIndustry(cand.industry);
    const locs = cand.locations.map(x => x.toLowerCase());
    const titleKey = cand.title.toLowerCase();
    if (seen.has(titleKey)) { discarded.push({ title: cand.title, reason: 'duplicate_in_batch' }); continue; }

    const clash = covered.some(c => {
      if (!c.industry || !key) return false;
      const sameIndustry = c.industry === key || c.industry.includes(key) || key.includes(c.industry);
      if (!sameIndustry) return false;
      if (!locs.length || !c.locations.length) return true; // same industry, location unspecified on a side
      return locs.some(l => c.locations.some(cl => cl.includes(l) || l.includes(cl))); // shared location
    });
    if (clash) { discarded.push({ title: cand.title, reason: 'duplicate_of_existing_template' }); continue; }

    seen.add(titleKey);
    kept.push(cand);
  }
  return { kept, discarded };
}

// ── 4. Real validation run ───────────────────────────────────────────────────
async function validateCandidate(cand, systemUser, cfg) {
  const q = cand.query;
  const result = await withTimeout(
    generateFreeResponse(q, [], {}, () => {}, { templateSnapshot: null }, () => {}, String(systemUser._id), q, 10),
    RUN_TIMEOUT_MS, 'validation_run'
  );
  const meta = (result && result.meta) || {};
  if (meta.status !== 'completed' || !meta.jobId) {
    return { ok: false, reason: 'run_failed', detail: String((result && result.reply) || meta.status || 'unknown').slice(0, 160) };
  }

  const [job, lead] = await Promise.all([
    SearchJob.findOne({ jobId: meta.jobId }).lean(),
    Lead.findOne({ userId: String(systemUser._id), jobId: meta.jobId }).lean()
  ]);
  const delivered = Number((lead && lead.companiesDelivered) || meta.companiesDelivered || 0);
  const icp = job && job.icp ? job.icp : null;

  if (!icp) return { ok: false, reason: 'no_icp_produced', delivered, jobId: meta.jobId };
  const v = IcpBuilder.validateIcp(icp);
  if (!v.isValid) {
    return { ok: false, reason: 'icp_invalid', delivered, jobId: meta.jobId, detail: (v.errors || []).slice(0, 2).join('; ') };
  }
  if (delivered < cfg.minDelivered) {
    return { ok: false, reason: 'low_yield', delivered, jobId: meta.jobId };
  }
  return { ok: true, delivered, jobId: meta.jobId, icp };
}

// ── 5+6. Gates and publish ───────────────────────────────────────────────────
async function publishCandidate({ cand, validation, systemUser, runId }) {
  let normalized;
  try {
    normalized = TemplatePolicy.normalizeIcp(validation.icp);
  } catch (err) {
    return { ok: false, reason: 'privacy_or_size_gate', detail: String(err.message || err).slice(0, 160) };
  }
  const criteriaPreview = TemplatePolicy.buildCriteriaPreview(normalized);

  const created = await Template.create({
    ownerId: systemUser._id,
    sourceJobId: validation.jobId,
    title: cand.title,
    summary: cand.summary,
    tags: cand.tags.length ? cand.tags : [normalizeIndustry(cand.industry)].filter(Boolean).slice(0, 3),
    priceCredits: 0,
    structuredIcp: normalized,
    criteriaPreview,
    creatorDisplayName: 'Skyline',
    status: 'pending_review',
    version: 1,
    isOfficial: true,
    reviewNote: `Validated by a real research run — delivered ${validation.delivered} companies (job ${validation.jobId}). Curated by Skyline AI.`,
    autopilot: { validatedCount: validation.delivered, validatedAt: new Date(), runId }
  });

  // The SAME policy review every human submission gets. AI unavailable → held, never published.
  let verdict = { ok: false, decision: 'ai_unavailable' };
  try {
    verdict = await TemplateAiReviewer.reviewSubmission({
      title: created.title,
      summary: created.summary,
      tags: created.tags,
      priceCredits: created.priceCredits,
      criteriaPreview: created.criteriaPreview,
      provenance: 'research_run'
    });
  } catch (_) { /* treated as gate-unavailable below */ }

  if (verdict.ok && verdict.decision === 'approve') {
    created.status = 'published';
    created.publishedAt = new Date();
  } else if (verdict.ok && verdict.decision === 'reject') {
    created.status = 'rejected';
  } else {
    created.status = 'pending_review';
    created.reviewNote += ' Held for human review (AI gate unavailable).';
  }
  created.reviewedByAi = verdict.ok === true;
  created.reviewerId = null;
  created.reviewedAt = verdict.ok ? new Date() : null;
  await created.save();

  return {
    ok: created.status === 'published',
    status: created.status,
    id: String(created._id),
    title: created.title
  };
}

// ── Orchestrator ─────────────────────────────────────────────────────────────
let running = false;

async function runAutopilot(trigger = 'schedule') {
  if (running) return { ok: false, busy: true };
  running = true;

  let runDoc = null;
  try {
    runDoc = await AutopilotRun.create({ trigger, status: 'running', startedAt: new Date(), log: [] });
    const log = (m) => {
      const line = String(m).slice(0, 200);
      runDoc.log.push(line);
      console.log('[Autopilot]', line);
    };

    const cfg = config();
    if (!cfg.enabled) {
      log('disabled via AUTOPILOT_ENABLED=false');
      runDoc.status = 'skipped'; runDoc.finishedAt = new Date(); await runDoc.save();
      return { ok: true, skipped: 'disabled' };
    }
    if (mongoose.connection.readyState !== 1) throw new Error('database not connected');

    const systemUser = await resolveSystemUser();
    if (!systemUser) {
      log('no system account resolved — set AUTOPILOT_USER_ID or AUTOPILOT_USER_EMAIL (or configure ADMIN_EMAILS)');
      runDoc.status = 'skipped'; runDoc.finishedAt = new Date(); await runDoc.save();
      return { ok: true, skipped: 'no_system_user' };
    }

    // Daily caps (publish + validation-run budget).
    const since = startOfUtcDay();
    const [publishedToday, budgetRows] = await Promise.all([
      Template.countDocuments({ isOfficial: true, publishedAt: { $gte: since } }),
      AutopilotRun.aggregate([
        { $match: { startedAt: { $gte: since }, _id: { $ne: runDoc._id } } },
        { $group: { _id: null, n: { $sum: '$validationRuns' } } }
      ])
    ]);
    let publishRoom = Math.max(0, cfg.publishCap - publishedToday);
    let runRoom = Math.max(0, cfg.runBudget - (budgetRows[0] ? budgetRows[0].n : 0));
    log(`system account ${systemUser.email} · publish room ${publishRoom}/${cfg.publishCap} · run budget ${runRoom}/${cfg.runBudget} · bar >=${cfg.minDelivered} delivered`);
    if (publishRoom === 0 || runRoom === 0) {
      runDoc.status = 'completed'; runDoc.finishedAt = new Date(); await runDoc.save();
      return { ok: true, published: 0, reason: 'daily_cap_reached' };
    }

    const signals = await scoutSignals(systemUser._id);
    log(`scout: ${signals.queries.length} live queries · ${signals.covered.length} published templates`);

    const draft = await draftCandidates(signals, cfg);
    if (!draft.ok) throw new Error('drafting failed: ' + draft.reason);
    log(`AI drafted ${draft.candidates.length} candidates`);

    const { kept, discarded } = dedupeCandidates(draft.candidates, signals.covered);
    log(`after dedupe: ${kept.length} candidates (${discarded.length} dropped as duplicates)`);
    runDoc.candidates = draft.candidates.length;

    const finalDiscarded = [...discarded];
    let validated = 0;
    let published = 0;

    for (const cand of kept) {
      if (publishRoom <= 0 || runRoom <= 0) break;
      runRoom -= 1;
      runDoc.validationRuns = (runDoc.validationRuns || 0) + 1;
      await runDoc.save();

      let v;
      try {
        v = await validateCandidate(cand, systemUser, cfg);
      } catch (err) {
        v = { ok: false, reason: 'run_error', detail: String(err.message || err).slice(0, 160) };
      }

      if (!v.ok) {
        const why = v.reason + (v.detail ? ' — ' + v.detail : '') + (v.delivered !== undefined ? ` (delivered ${v.delivered})` : '');
        finalDiscarded.push({ title: cand.title, reason: why });
        log(`discarded "${cand.title}" — ${why}`);
        continue;
      }

      validated += 1;
      let pub;
      try {
        pub = await publishCandidate({ cand, validation: v, systemUser, runId: String(runDoc._id) });
      } catch (err) {
        pub = { ok: false, reason: 'publish_error', detail: String(err.message || err).slice(0, 160) };
      }

      if (pub.ok) {
        published += 1;
        publishRoom -= 1;
        log(`published official "${pub.title}" (proven: delivered ${v.delivered} companies in run ${v.jobId})`);
      } else {
        const why = (pub.reason || pub.status || 'not_published') + (pub.detail ? ' — ' + pub.detail : '');
        finalDiscarded.push({ title: cand.title, reason: why });
        log(`not published "${cand.title}" — ${why}`);
      }
    }

    runDoc.validated = validated;
    runDoc.published = published;
    runDoc.discarded = finalDiscarded.slice(0, 50);
    runDoc.status = 'completed';
    runDoc.finishedAt = new Date();
    await runDoc.save();
    log(`cycle complete: ${published} published, ${validated} validated, ${finalDiscarded.length} discarded`);
    return { ok: true, runId: String(runDoc._id), published, validated, discarded: finalDiscarded.length };
  } catch (err) {
    console.error('[Autopilot] run failed:', err && err.message ? err.message : err);
    if (runDoc) {
      try {
        runDoc.status = 'failed';
        runDoc.error = String(err && err.message ? err.message : err).slice(0, 300);
        runDoc.finishedAt = new Date();
        await runDoc.save();
      } catch (_) { /* keep the original error */ }
    }
    return { ok: false, error: String(err && err.message ? err.message : err).slice(0, 200) };
  } finally {
    running = false;
  }
}

// ── Admin surface ────────────────────────────────────────────────────────────
async function autopilotStatus() {
  const cfg = config();
  const since = startOfUtcDay();
  const [publishedToday, budgetRows, runs, systemUser] = await Promise.all([
    Template.countDocuments({ isOfficial: true, publishedAt: { $gte: since } }),
    AutopilotRun.aggregate([
      { $match: { startedAt: { $gte: since } } },
      { $group: { _id: null, n: { $sum: '$validationRuns' } } }
    ]),
    AutopilotRun.find({}).sort({ startedAt: -1 }).limit(10).lean(),
    resolveSystemUser()
  ]);
  return {
    enabled: cfg.enabled,
    running,
    caps: {
      publishCap: cfg.publishCap,
      runBudget: cfg.runBudget,
      minDelivered: cfg.minDelivered,
      hourUtc: cfg.hourUtc
    },
    publishedToday,
    runBudgetUsedToday: budgetRows[0] ? budgetRows[0].n : 0,
    systemAccount: systemUser ? { id: String(systemUser._id), email: systemUser.email } : null,
    recentRuns: runs.map(r => ({
      id: String(r._id),
      trigger: r.trigger,
      status: r.status,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
      candidates: r.candidates,
      validationRuns: r.validationRuns,
      validated: r.validated,
      published: r.published,
      discarded: r.discarded,
      error: r.error,
      log: (r.log || []).slice(-12)
    }))
  };
}

async function triggerManualRun() {
  if (running) return { ok: false, busy: true };
  // Fire-and-forget: a full cycle with real research runs can take many minutes.
  setImmediate(() => { runAutopilot('manual').catch(() => {}); });
  return { ok: true, started: true };
}

function startAutopilotScheduler() {
  const cfg = config();
  const msUntilNext = () => {
    const now = new Date();
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), cfg.hourUtc, 0, 0));
    if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
    return next.getTime() - now.getTime();
  };
  const tick = async () => {
    try {
      await runAutopilot('schedule');
    } catch (e) {
      console.error('[Autopilot] scheduled tick error:', e && e.message ? e.message : e);
    }
    setTimeout(tick, 24 * 60 * 60 * 1000);
  };
  setTimeout(tick, msUntilNext());
  console.log(`[Autopilot] scheduler armed — daily at ${cfg.hourUtc}:00 UTC (enabled=${cfg.enabled})`);
}

module.exports = {
  runAutopilot,
  triggerManualRun,
  autopilotStatus,
  startAutopilotScheduler,
  _internals: { config, startOfUtcDay, resolveSystemUser, scoutSignals, draftCandidates, dedupeCandidates, validateCandidate, publishCandidate }
};
