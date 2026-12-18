'use strict';

const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const { resolveUserId } = require('./auth');
const User = require('./User');
const Lead = require('./Lead');
const Template = require('./Template');
const TemplateUnlock = require('./TemplateUnlock');
const TemplateUsage = require('./TemplateUsage');
const TemplateRating = require('./TemplateRating');
const TemplateReport = require('./TemplateReport');
const CreditService = require('./CreditService');
const MarketplaceLedger = require('./MarketplaceLedger');
const TemplateAiReviewer = require('./TemplateAiReviewer');
const { normalizeTags, normalizeIcp, buildCriteriaPreview, cleanText, publicCard, deriveIcpFromCompanies } = require('./TemplatePolicy');

// Per-account submission cap so nobody can flood Discover or burn AI review calls.
const MAX_SUBMISSIONS_PER_HOUR = 5;

function requireUser(req, res, next) {
  const userId = resolveUserId(req);
  if (!userId) return res.status(401).json({ ok: false, error: 'Not authenticated' });
  req.authUserId = userId;
  return next();
}

function validId(value) {
  return mongoose.Types.ObjectId.isValid(String(value || ''));
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function apiError(res, err, label) {
  if (err instanceof TypeError) return res.status(400).json({ ok: false, error: 'INVALID_INPUT', message: err.message });
  console.error(`[Templates] ${label}:`, err?.stack || err?.message || err);
  return res.status(500).json({ ok: false, error: 'SERVER_ERROR', message: 'Could not complete the template request.' });
}

function detailPayload(template, { unlocked, isOwner, includeIcp = false, creatorStats = null } = {}) {
  const payload = {
    ok: true,
    template: {
      ...publicCard(template),
      creatorDisplayName: template.creatorDisplayName || 'Skyline community member',
      status: isOwner ? template.status : undefined,
      isUnlocked: Boolean(unlocked || isOwner),
      isOwner: Boolean(isOwner),
      reviewNote: isOwner ? template.reviewNote : undefined,
      provenance: template.sourceJobId ? 'research_run' : 'selection',
      creatorStats
    }
  };
  if (includeIcp) payload.template.structuredIcp = template.structuredIcp;
  return payload;
}

async function accessTemplate(req, templateId, { allowArchived = false } = {}) {
  const template = await Template.findById(templateId).select('+structuredIcp +sourceJobId');
  if (!template) return { error: 'not_found' };
  const isOwner = String(template.ownerId) === String(req.authUserId);
  if (template.status !== 'published' && !(allowArchived && template.status === 'archived') && !isOwner) return { error: 'not_found' };
  const unlock = await TemplateUnlock.findOne({ userId: req.authUserId, templateId: template._id }).lean();
  const unlocked = Boolean(unlock) || Number(template.priceCredits) === 0;
  return { template, isOwner, unlocked, unlock };
}

/**
 * Instant AI review gate. Applies the verdict to the template and saves it:
 *   approve → published (+ reviewNote = the AI's approval note)
 *   reject  → rejected  (+ reviewNote = the AI's user-facing reason)
 *   AI unavailable / uncertain → stays `pending_review` (human admin queue).
 * Returns the saved template.
 */
async function runAiReviewGate(template) {
  const verdict = await TemplateAiReviewer.reviewSubmission({
    title: template.title,
    summary: template.summary,
    tags: template.tags,
    priceCredits: template.priceCredits,
    criteriaPreview: template.criteriaPreview,
    provenance: template.sourceJobId ? 'research_run' : 'selection'
  });

  if (!verdict.ok) {
    template.status = 'pending_review';
    template.reviewedByAi = false;
    await template.save();
    return template;
  }

  template.reviewedByAi = true;
  template.reviewerId = null;
  template.reviewedAt = new Date();
  if (verdict.decision === 'approve') {
    template.status = 'published';
    template.publishedAt = new Date();
  } else {
    template.status = 'rejected';
  }
  template.reviewNote = verdict.note;
  await template.save();
  return template;
}

// Public aggregate reputation of a creator — rides along the detail response so
// no owner identity ever has to be exposed to the client.
async function creatorStatsFor(ownerId) {
  try {
    const rows = await Template.aggregate([
      { $match: { ownerId: new mongoose.Types.ObjectId(String(ownerId)), status: 'published' } },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          runs: { $sum: '$metrics.completedRuns' },
          ratingTotal: { $sum: '$metrics.ratingTotal' },
          ratingCount: { $sum: '$metrics.ratingCount' },
          firstPublished: { $min: '$publishedAt' }
        }
      }
    ]);
    const s = rows[0] || {};
    const ratingCount = Number(s.ratingCount || 0);
    return {
      templateCount: Number(s.count || 0),
      totalRuns: Number(s.runs || 0),
      ratingCount,
      ratingAverage: ratingCount > 0 ? Math.round((Number(s.ratingTotal || 0) / ratingCount) * 10) / 10 : null,
      memberSince: s.firstPublished || null
    };
  } catch (err) {
    console.error('[creatorStats]', err?.message || err);
    return null;
  }
}

// GET /api/templates/discover?q=&industry=&country=&price=free|paid&sort=popular|newest|rating&page=1
router.get('/discover', requireUser, async (req, res) => {
  try {
    const query = String(req.query.q || '').trim().slice(0, 80);
    const industry = String(req.query.industry || '').trim().slice(0, 80);
    const country = String(req.query.country || '').trim().slice(0, 80);
    const tag = String(req.query.tag || '').trim().slice(0, 32).toLowerCase();
    const priceFilter = String(req.query.price || '').toLowerCase();
    const sort = String(req.query.sort || 'popular').toLowerCase();
    const page = Math.max(1, Math.min(1000, parseInt(req.query.page, 10) || 1));
    const limit = Math.max(1, Math.min(30, parseInt(req.query.limit, 10) || 12));
    const filter = { status: 'published' };
    if (priceFilter === 'free') filter.priceCredits = 0;
    if (priceFilter === 'paid') filter.priceCredits = { $gt: 0 };
    if (tag) filter.tags = tag;
    if (industry) filter['criteriaPreview.industry'] = new RegExp(escapeRegex(industry), 'i');
    if (country) filter['criteriaPreview.locations'] = new RegExp(escapeRegex(country), 'i');
    if (query) {
      const rx = new RegExp(escapeRegex(query), 'i');
      filter.$or = [{ title: rx }, { summary: rx }, { tags: rx }, { 'criteriaPreview.industry': rx }];
    }

    let sortBy = { 'metrics.completedRuns': -1, publishedAt: -1 };
    if (sort === 'newest') sortBy = { publishedAt: -1, _id: -1 };
    else if (sort === 'rating') sortBy = { 'metrics.ratingCount': -1, 'metrics.ratingTotal': -1, publishedAt: -1 };
    else if (sort !== 'popular') return res.status(400).json({ ok: false, error: 'INVALID_SORT' });

    // Skyline Autopilot: official templates pin to the top in every sort.
    sortBy = { isOfficial: -1, ...sortBy };

    const [rows, total] = await Promise.all([
      Template.find(filter).select('-structuredIcp -sourceJobId -reviewerId -reviewNote -ownerId').sort(sortBy).skip((page - 1) * limit).limit(limit).lean(),
      Template.countDocuments(filter)
    ]);
    const unlocks = await TemplateUnlock.find({ userId: req.authUserId, templateId: { $in: rows.map(x => x._id) } }).select('templateId').lean();
    const unlockedIds = new Set(unlocks.map(x => String(x.templateId)));
    return res.json({
      ok: true,
      page,
      limit,
      total,
      hasMore: page * limit < total,
      templates: rows.map(row => ({
        ...publicCard(row),
        creatorDisplayName: row.creatorDisplayName || 'Skyline community member',
        isUnlocked: Number(row.priceCredits || 0) === 0 || unlockedIds.has(String(row._id))
      }))
    });
  } catch (err) { return apiError(res, err, 'GET discover'); }
});

// GET /api/templates/mine — creator dashboard plus the user's unlocked library.
router.get('/mine', requireUser, async (req, res) => {
  try {
    const [owned, unlockDocs, usage] = await Promise.all([
      Template.find({ ownerId: req.authUserId }).select('-structuredIcp -sourceJobId -reviewerId').sort({ updatedAt: -1 }).lean(),
      TemplateUnlock.find({ userId: req.authUserId }).sort({ unlockedAt: -1 }).lean(),
      CreditService.getUsage(req.authUserId)
    ]);
    const ids = unlockDocs.map(x => x.templateId);
    const unlockedTemplates = await Template.find({ _id: { $in: ids } }).select('-structuredIcp -sourceJobId -reviewerId -reviewNote').lean();
    const byId = new Map(unlockedTemplates.map(x => [String(x._id), x]));
    return res.json({
      ok: true,
      owned: owned.map(row => ({ ...publicCard(row), status: row.status, reviewNote: row.reviewNote || '', creatorDisplayName: row.creatorDisplayName || 'Skyline community member' })),
      unlocked: unlockDocs.map(unlock => {
        const row = byId.get(String(unlock.templateId));
        return row ? { ...publicCard(row), unlockedAt: unlock.unlockedAt, creditsCharged: unlock.creditsCharged } : null;
      }).filter(Boolean),
      credits: usage
    });
  } catch (err) { return apiError(res, err, 'GET mine'); }
});

// GET /api/templates/earnings — creator earnings summary (credits from paid unlocks).
router.get('/earnings', requireUser, async (req, res) => {
  try {
    const ownerOid = new mongoose.Types.ObjectId(String(req.authUserId));
    const rewardTypes = ['creator_reward_accrual', 'creator_reward_clawback'];
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);

    const [grouped, monthRows, recent, creator] = await Promise.all([
      MarketplaceLedger.aggregate([
        { $match: { userId: ownerOid, type: { $in: rewardTypes } } },
        { $group: { _id: '$templateId', netMilli: { $sum: '$creditsMilli' }, events: { $sum: 1 } } },
        { $sort: { netMilli: -1 } }
      ]),
      MarketplaceLedger.aggregate([
        { $match: { userId: ownerOid, type: { $in: rewardTypes }, createdAt: { $gte: monthStart } } },
        { $group: { _id: null, milli: { $sum: '$creditsMilli' } } }
      ]),
      MarketplaceLedger.find({ userId: ownerOid, type: { $in: rewardTypes } })
        .select('templateId creditsMilli createdAt').sort({ createdAt: -1 }).limit(10).lean(),
      User.findById(req.authUserId).select('marketplaceRewardMilliCredits').lean()
    ]);

    const templateIds = grouped.map((g) => g._id).filter(Boolean);
    const [templates, paidUnlocks] = await Promise.all([
      Template.find({ _id: { $in: templateIds }, ownerId: req.authUserId }).select('title priceCredits status').lean(),
      TemplateUnlock.aggregate([
        { $match: { templateId: { $in: templateIds }, creditsCharged: { $gt: 0 } } },
        { $group: { _id: '$templateId', count: { $sum: 1 } } }
      ])
    ]);
    const templateById = new Map(templates.map((t) => [String(t._id), t]));
    const unlockById = new Map(paidUnlocks.map((u) => [String(u._id), Number(u.count || 0)]));
    const titleFor = (id) => (templateById.get(String(id)) || {}).title || 'Removed template';
    const toCredits = (milli) => Math.round(Number(milli || 0)) / 1000;

    const byTemplate = grouped
      .filter((g) => g._id && Number(g.netMilli) > 0)
      .map((g) => {
        const id = String(g._id);
        const meta = templateById.get(id) || {};
        return {
          templateId: id,
          title: meta.title || 'Removed template',
          priceCredits: Number(meta.priceCredits || 0),
          status: meta.status || 'archived',
          paidUnlocks: unlockById.get(id) || 0,
          earnedCredits: toCredits(g.netMilli)
        };
      });

    return res.json({
      ok: true,
      earnings: {
        totalCredits: toCredits(grouped.reduce((sum, g) => sum + Number(g.netMilli || 0), 0)),
        monthCredits: toCredits(monthRows[0]?.milli),
        paidUnlocks: byTemplate.reduce((sum, t) => sum + t.paidUnlocks, 0),
        pendingCredits: toCredits(creator?.marketplaceRewardMilliCredits),
        byTemplate,
        recent: recent.map((entry) => ({
          credits: toCredits(entry.creditsMilli),
          title: titleFor(entry.templateId),
          at: entry.createdAt
        }))
      }
    });
  } catch (err) { return apiError(res, err, 'GET earnings'); }
});

// POST /api/templates — publish only criteria from the authenticated user's completed search.
router.post('/', requireUser, async (req, res) => {
  try {
    const sourceJobId = String(req.body?.sourceJobId || '').trim();
    const rawSelection = req.body?.companySelection;
    const hasSelection = Array.isArray(rawSelection) && rawSelection.length > 0;
    if (!hasSelection && (!sourceJobId || sourceJobId.length > 160)) return res.status(400).json({ ok: false, error: 'INVALID_SOURCE_JOB' });
    if (hasSelection && sourceJobId.length > 160) return res.status(400).json({ ok: false, error: 'INVALID_SOURCE_JOB' });
    const title = cleanText(req.body?.title, 'Title', 100, { required: true });
    const summary = cleanText(req.body?.summary, 'Summary', 500, { required: true });
    const tags = normalizeTags(req.body?.tags);
    const priceCredits = Number(req.body?.priceCredits ?? 0);
    if (!Number.isSafeInteger(priceCredits) || priceCredits < 0 || priceCredits > 50) return res.status(400).json({ ok: false, error: 'INVALID_PRICE', message: 'Template price must be a whole number from 0 to 50 credits.' });
    if (req.body?.confirmRights !== true) return res.status(400).json({ ok: false, error: 'CONFIRMATION_REQUIRED' });

    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const recentSubmissions = await Template.countDocuments({ ownerId: req.authUserId, createdAt: { $gte: oneHourAgo } });
    if (recentSubmissions >= MAX_SUBMISSIONS_PER_HOUR) {
      return res.status(429).json({ ok: false, error: 'SUBMISSION_LIMIT', message: `You can submit up to ${MAX_SUBMISSIONS_PER_HOUR} templates per hour. Please try again later.` });
    }

    let structuredIcp;
    let effectiveJobId = '';
    if (hasSelection) {
      // Selection-derived template: criteria are aggregated server-side from the
      // firmographics of the user's selected companies. Company names never enter the ICP.
      structuredIcp = normalizeIcp(deriveIcpFromCompanies(rawSelection));
      if (sourceJobId) {
        // Provenance only: when a source run is named it must be a completed search the user owns.
        const lead = await Lead.findOne({ userId: req.authUserId, jobId: sourceJobId, deliveryStatus: 'completed' }).select('_id').lean();
        if (!lead) return res.status(404).json({ ok: false, error: 'COMPLETED_SOURCE_NOT_FOUND', message: 'Only a completed search you own can be named as the source of a template.' });
        effectiveJobId = sourceJobId;
      }
    } else {
      const lead = await Lead.findOne({ userId: req.authUserId, jobId: sourceJobId, deliveryStatus: 'completed' }).select('icp').lean();
      if (!lead) return res.status(404).json({ ok: false, error: 'COMPLETED_SOURCE_NOT_FOUND', message: 'Only a completed search you own can be published as a template.' });
      structuredIcp = normalizeIcp(lead.icp);
      effectiveJobId = sourceJobId;
    }
    const creator = await User.findById(req.authUserId).select('username').lean();
    const creatorDisplayName = cleanText(req.body?.creatorDisplayName || creator?.username || 'Skyline community member', 'Creator name', 40, { required: true });

    const created = await Template.create({
      ownerId: req.authUserId,
      sourceJobId: effectiveJobId,
      title,
      summary,
      tags,
      priceCredits,
      structuredIcp,
      criteriaPreview: buildCriteriaPreview(structuredIcp),
      creatorDisplayName,
      status: 'pending_review',
      version: 1
    });
    const template = await runAiReviewGate(created);
    return res.status(201).json({
      ok: true,
      template: {
        ...publicCard(template),
        status: template.status,
        reviewNote: template.reviewNote || '',
        creatorDisplayName: template.creatorDisplayName
      }
    });
  } catch (err) { return apiError(res, err, 'POST publish'); }
});

// POST /api/templates/:id/unlock
router.post('/:id/unlock', requireUser, async (req, res) => {
  try {
    if (!validId(req.params.id)) return res.status(400).json({ ok: false, error: 'INVALID_TEMPLATE_ID' });
    const template = await Template.findOne({ _id: req.params.id, status: 'published' }).select('+structuredIcp');
    if (!template) return res.status(404).json({ ok: false, error: 'TEMPLATE_NOT_FOUND' });
    const result = await CreditService.unlockTemplate({ userId: req.authUserId, template });
    if (!result.ok) {
      if (result.reason === 'insufficient_credits') return res.status(402).json({ ok: false, error: 'INSUFFICIENT_CREDITS', usage: result.usage });
      if (result.reason === 'cannot_unlock_own_template') return res.status(400).json({ ok: false, error: 'OWN_TEMPLATE' });
      if (result.reason === 'paid_unlocks_not_configured') return res.status(503).json({ ok: false, error: 'PAID_UNLOCKS_NOT_CONFIGURED' });
      return res.status(400).json({ ok: false, error: result.reason || 'UNLOCK_FAILED' });
    }
    return res.json({
      ok: true,
      alreadyUnlocked: result.alreadyUnlocked,
      unlock: { templateId: String(template._id), version: template.version, creditsCharged: result.unlock.creditsCharged },
      credits: result.usage
    });
  } catch (err) { return apiError(res, err, 'POST unlock'); }
});

// GET /api/templates/:id/use — retrieves structured criteria only for the owner or a legitimate unlock.
router.get('/:id/use', requireUser, async (req, res) => {
  try {
    if (!validId(req.params.id)) return res.status(400).json({ ok: false, error: 'INVALID_TEMPLATE_ID' });
    const template = await Template.findById(req.params.id).select('+structuredIcp');
    if (!template || !['published', 'archived'].includes(template.status)) return res.status(404).json({ ok: false, error: 'TEMPLATE_NOT_FOUND' });
    const isOwner = String(template.ownerId) === String(req.authUserId);
    let unlock = await TemplateUnlock.findOne({ userId: req.authUserId, templateId: template._id }).lean();
    if (!isOwner && Number(template.priceCredits) === 0 && !unlock && template.status === 'published') {
      const result = await CreditService.unlockTemplate({ userId: req.authUserId, template });
      if (!result.ok) return res.status(400).json({ ok: false, error: result.reason });
      unlock = result.unlock;
    }
    if (!isOwner && !unlock) return res.status(403).json({ ok: false, error: 'TEMPLATE_LOCKED' });
    return res.json({
      ok: true,
      template: {
        id: String(template._id), title: template.title, version: template.version,
        summary: template.summary, priceCredits: template.priceCredits,
        structuredIcp: template.structuredIcp,
        useAsIs: true
      }
    });
  } catch (err) { return apiError(res, err, 'GET use'); }
});

// GET /api/templates/:id — safe preview; full ICP is available only for free, owner, or unlocked.
router.get('/:id', requireUser, async (req, res) => {
  try {
    if (!validId(req.params.id)) return res.status(400).json({ ok: false, error: 'INVALID_TEMPLATE_ID' });
    const result = await accessTemplate(req, req.params.id);
    if (result.error) return res.status(404).json({ ok: false, error: 'TEMPLATE_NOT_FOUND' });
    const creatorStats = await creatorStatsFor(result.template.ownerId);
    return res.json(detailPayload(result.template, {
      unlocked: result.unlocked,
      isOwner: result.isOwner,
      includeIcp: result.unlocked || result.isOwner,
      creatorStats
    }));
  } catch (err) { return apiError(res, err, 'GET detail'); }
});

// POST /api/templates/:id/new-version — published templates are immutable; submit a reviewed successor.
router.post('/:id/new-version', requireUser, async (req, res) => {
  try {
    if (!validId(req.params.id)) return res.status(400).json({ ok: false, error: 'INVALID_TEMPLATE_ID' });
    const current = await Template.findOne({ _id: req.params.id, ownerId: req.authUserId, status: 'published' }).select('+structuredIcp +sourceJobId');
    if (!current) return res.status(404).json({ ok: false, error: 'PUBLISHED_TEMPLATE_NOT_FOUND' });
    const title = cleanText(req.body?.title || current.title, 'Title', 100, { required: true });
    const summary = cleanText(req.body?.summary || current.summary, 'Summary', 500, { required: true });
    const tags = req.body?.tags === undefined ? current.tags : normalizeTags(req.body.tags);
    const priceCredits = req.body?.priceCredits === undefined ? current.priceCredits : Number(req.body.priceCredits);
      if (!Number.isSafeInteger(priceCredits) || priceCredits < 0 || priceCredits > 50) return res.status(400).json({ ok: false, error: 'INVALID_PRICE' });
    const createdSuccessor = await Template.create({
      ownerId: req.authUserId,
      sourceJobId: current.sourceJobId,
      title, summary, tags, priceCredits,
      structuredIcp: normalizeIcp(current.structuredIcp),
      criteriaPreview: current.criteriaPreview,
      creatorDisplayName: current.creatorDisplayName,
      version: Number(current.version || 1) + 1,
      supersedesTemplateId: current._id,
      status: 'pending_review'
    });
    const successor = await runAiReviewGate(createdSuccessor);
    return res.status(201).json({ ok: true, template: { ...publicCard(successor), status: successor.status, reviewNote: successor.reviewNote || '' } });
  } catch (err) { return apiError(res, err, 'POST new-version'); }
});

// PATCH /api/templates/:id — edits only pre-publication metadata. Published criteria stay immutable.
router.patch('/:id', requireUser, async (req, res) => {
  try {
    if (!validId(req.params.id)) return res.status(400).json({ ok: false, error: 'INVALID_TEMPLATE_ID' });
    const template = await Template.findOne({ _id: req.params.id, ownerId: req.authUserId, status: { $in: ['pending_review', 'rejected'] } }).select('+sourceJobId');
    if (!template) return res.status(404).json({ ok: false, error: 'EDITABLE_TEMPLATE_NOT_FOUND' });
    if (req.body?.title !== undefined) template.title = cleanText(req.body.title, 'Title', 100, { required: true });
    if (req.body?.summary !== undefined) template.summary = cleanText(req.body.summary, 'Summary', 500, { required: true });
    if (req.body?.tags !== undefined) template.tags = normalizeTags(req.body.tags);
    if (req.body?.priceCredits !== undefined) {
      const price = Number(req.body.priceCredits);
      if (!Number.isSafeInteger(price) || price < 0 || price > 50) return res.status(400).json({ ok: false, error: 'INVALID_PRICE' });
      template.priceCredits = price;
    }
    template.status = 'pending_review';
    template.reviewNote = '';
    // Resubmissions pass through the same instant AI review gate.
    const reviewed = await runAiReviewGate(template);
    return res.json({ ok: true, template: { ...publicCard(reviewed), status: reviewed.status, reviewNote: reviewed.reviewNote || '' } });
  } catch (err) { return apiError(res, err, 'PATCH template'); }
});

router.post('/:id/unpublish', requireUser, async (req, res) => {
  try {
    if (!validId(req.params.id)) return res.status(400).json({ ok: false, error: 'INVALID_TEMPLATE_ID' });
    const result = await Template.updateOne({ _id: req.params.id, ownerId: req.authUserId, status: 'published' }, { $set: { status: 'archived' } });
    if (!result.modifiedCount) return res.status(404).json({ ok: false, error: 'PUBLISHED_TEMPLATE_NOT_FOUND' });
    // Buyer protection: paid unlocks are auto-refunded on takedown. Never blocks unpublish.
    try {
      await CreditService.refundTemplateUnlocks({ templateId: req.params.id, reason: 'template_unpublished' });
    } catch (refundErr) {
      console.error('[Unpublish refund]', refundErr?.message || refundErr);
    }
    return res.json({ ok: true, status: 'archived' });
  } catch (err) { return apiError(res, err, 'POST unpublish'); }
});

router.post('/:id/rating', requireUser, async (req, res) => {
  try {
    if (!validId(req.params.id)) return res.status(400).json({ ok: false, error: 'INVALID_TEMPLATE_ID' });
    const rating = Number(req.body?.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) return res.status(400).json({ ok: false, error: 'INVALID_RATING' });
    const template = await Template.findById(req.params.id).select('status');
    if (!template || !['published', 'archived'].includes(template.status)) return res.status(404).json({ ok: false, error: 'TEMPLATE_NOT_FOUND' });
    const used = await TemplateUsage.exists({ userId: req.authUserId, templateId: req.params.id });
    if (!used) return res.status(403).json({ ok: false, error: 'RUN_TEMPLATE_BEFORE_RATING' });
    await TemplateRating.create({ userId: req.authUserId, templateId: req.params.id, rating, comment: String(req.body?.comment || '').trim().slice(0, 500) });
    await Template.updateOne({ _id: req.params.id }, { $inc: { 'metrics.ratingTotal': rating, 'metrics.ratingCount': 1 } });
    return res.status(201).json({ ok: true });
  } catch (err) {
    if (err?.code === 11000) return res.status(409).json({ ok: false, error: 'ALREADY_RATED' });
    return apiError(res, err, 'POST rating');
  }
});

router.post('/:id/report', requireUser, async (req, res) => {
  try {
    if (!validId(req.params.id)) return res.status(400).json({ ok: false, error: 'INVALID_TEMPLATE_ID' });
    const reason = String(req.body?.reason || '');
    if (!['private_information', 'misleading_claim', 'copyright', 'spam', 'other'].includes(reason)) return res.status(400).json({ ok: false, error: 'INVALID_REPORT_REASON' });
    const details = String(req.body?.details || '').trim().slice(0, 1000);
    const templateExists = await Template.exists({ _id: req.params.id, status: { $in: ['published', 'archived'] } });
    if (!templateExists) return res.status(404).json({ ok: false, error: 'TEMPLATE_NOT_FOUND' });
    await TemplateReport.create({ reporterId: req.authUserId, templateId: req.params.id, reason, details });
    return res.status(201).json({ ok: true, message: 'Report submitted for review.' });
  } catch (err) {
    if (err?.code === 11000) return res.status(409).json({ ok: false, error: 'ALREADY_REPORTED' });
    return apiError(res, err, 'POST report');
  }
});

module.exports = router;
