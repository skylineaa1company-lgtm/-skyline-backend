// leadRoutes.js — HTTP endpoints for saved search results
'use strict';

const express = require('express');
const mongoose = require('mongoose');
const Lead = require('./Lead');
const SavedCompany = require('./SavedCompany');
const CorrectionReport = require('./CorrectionReport');
const { requireUserId } = require('./auth');

const router = express.Router();

// ✅ Helper: Generate a stable unique ID for a company
function generateCompanyId(company) {
    const name = (company.companyName || company.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const domain = (company.officialWebsite || company.domain || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    return `${name}-${domain}`;
}

// ────────────────────────────────────────────────────────────────
// POST /api/leads/feedback
// Targeted $set update — does NOT load or re-validate the companies array.
// ────────────────────────────────────────────────────────────────
router.post('/feedback', async (req, res) => {
    const uid = requireUserId(req, res);
    if (!uid) return;

    const { jobId, rating, comment } = req.body;

    if (!jobId) {
        return res.status(400).json({ ok: false, error: 'Job ID is required' });
    }

    const numericRating = Number(rating);
    if (!Number.isInteger(numericRating) || numericRating < 1 || numericRating > 5) {
        return res.status(400).json({ ok: false, error: 'Rating must be between 1 and 5' });
    }

    try {
        const updated = await Lead.findOneAndUpdate(
            { jobId, userId: uid },
            {
                $set: {
                    rating: numericRating,
                    feedbackComment: typeof comment === 'string' ? comment.trim() : '',
                    feedbackStatus: 'pending',
                    feedbackCreatedAt: new Date()
                }
            },
            { new: true, select: 'jobId rating feedbackStatus feedbackCreatedAt' }
        ).lean();

        if (!updated) {
            return res.status(404).json({ ok: false, error: 'Lead not found or access denied' });
        }

        res.json({ ok: true, message: 'Feedback submitted successfully' });

    } catch (err) {
        console.error('[leadRoutes /feedback] error:', err?.message || err);
        res.status(500).json({ ok: false, error: 'Failed to submit feedback' });
    }
});

// ────────────────────────────────────────────────────────────────
// GET /api/leads
// ────────────────────────────────────────────────────────────────
router.get('/', async (req, res) => {
    const uid = requireUserId(req, res);
    if (!uid) return;

    try {
        const leads = await Lead.find({ userId: uid })
            .sort({ createdAt: -1 })
            .lean();

        const savedDocs = await SavedCompany.find({ userId: uid }).select('companyId').lean();
        const savedCompanyIds = savedDocs.map(d => d.companyId);

        res.json({
            ok: true,
            count: leads.length,
            ttlDays: Lead.TTL_DAYS,
            savedCompanyIds,
            leads: leads.map(l => ({
                id: String(l._id),
                query: l.query,
                companies: l.companies || [],
                createdAt: l.createdAt,
                expiresAt: l.expiresAt,
            })),
        });
    } catch (err) {
        console.error('[Leads GET] error:', err?.message || err);
        res.status(500).json({ ok: false, error: 'Failed to load leads' });
    }
});

// ────────────────────────────────────────────────────────────────
// GET /api/leads/history-paginated?page=1&pageSize=10
// ────────────────────────────────────────────────────────────────
router.get('/history-paginated', async (req, res) => {
    const uid = requireUserId(req, res);
    if (!uid) return;

    try {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const pageSize = Math.min(50, Math.max(1, parseInt(req.query.pageSize, 10) || 10));

        const leads = await Lead.find({ userId: uid })
            .sort({ createdAt: -1 })
            .lean();

        const allCompanies = [];
        for (const lead of leads) {
            for (const company of (lead.companies || [])) {
                allCompanies.push({
                    ...company,
                    _sourceQuery: lead.query,
                    _leadId: String(lead._id),
                    _leadCreatedAt: lead.createdAt
                });
            }
        }

        const total = allCompanies.length;
        const start = (page - 1) * pageSize;
        const end = start + pageSize;
        const pageCompanies = allCompanies.slice(start, end);

        console.log(`[HistoryPaginated] user=${uid} total=${total} page=${page} returning ${pageCompanies.length}`);

        res.json({
            ok: true,
            companies: pageCompanies,
            total,
            page,
            pageSize,
            hasMore: end < total
        });
    } catch (err) {
        console.error('[HistoryPaginated] error:', err?.message || err);
        res.status(500).json({ ok: false, error: 'Failed to load paginated history' });
    }
});

// ────────────────────────────────────────────────────────────────
// GET /api/leads/saved-companies
// ────────────────────────────────────────────────────────────────
router.get('/saved-companies', async (req, res) => {
    const uid = requireUserId(req, res);
    if (!uid) return;

    try {
        const saved = await SavedCompany.find({ userId: uid })
            .sort({ savedAt: -1 })
            .lean();

        res.json({
            ok: true,
            count: saved.length,
            companies: saved.map(s => ({
                companyId: s.companyId,
                savedAt: s.savedAt,
                ...(s.companyData || {}),
            })),
        });
    } catch (err) {
        console.error('[Saved Companies GET] error:', err?.message || err);
        res.status(500).json({ ok: false, error: 'Failed to load saved companies' });
    }
});

// ────────────────────────────────────────────────────────────────
// POST /api/leads
// ────────────────────────────────────────────────────────────────
router.post('/', async (req, res) => {
    const uid = requireUserId(req, res);
    if (!uid) return;

    const { query, companies } = req.body || {};
    if (typeof query !== 'string' || !query.trim()) {
        return res.status(400).json({ ok: false, error: 'query is required' });
    }
    if (!Array.isArray(companies)) {
        return res.status(400).json({ ok: false, error: 'companies must be an array' });
    }

    try {
        const existing = await Lead.findOne({ userId: uid, query: query.trim() });
        if (existing) {
            existing.companies = companies;
            existing.createdAt = new Date();
            existing.expiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
            await existing.save();
            return res.json({ ok: true, lead: { id: String(existing._id) } });
        }

        const lead = await Lead.create({ userId: uid, query: query.trim(), companies });
        res.status(201).json({ ok: true, lead: { id: String(lead._id) } });
    } catch (err) {
        console.error('[Leads POST] error:', err?.message || err);
        res.status(500).json({ ok: false, error: 'Failed to save lead' });
    }
});

// ────────────────────────────────────────────────────────────────
// DELETE /api/leads/save-company/:companyId
// ⚠️  DECLARED BEFORE '/:id' so Express doesn't swallow this route
//     with the generic ObjectId handler below.
// ────────────────────────────────────────────────────────────────
router.delete('/save-company/:companyId', async (req, res) => {
    const uid = requireUserId(req, res);
    if (!uid) {
        console.error('[Unsave] requireUserId returned falsy — auth failed');
        return;
    }

    const { companyId } = req.params;

    console.log('════════════════════════════════════════');
    console.log('[Unsave] HIT — request received');
    console.log('[Unsave] user:', String(uid));
    console.log('[Unsave] companyId:', JSON.stringify(companyId));
    console.log('[Unsave] params:', req.params);
    console.log('[Unsave] headers.origin:', req.headers.origin);
    console.log('════════════════════════════════════════');

    try {
        const result = await SavedCompany.deleteOne({ userId: uid, companyId });

        console.log('[Unsave] deleteOne result:', JSON.stringify(result));

        if (result.deletedCount === 0) {
            console.warn('[Unsave] NOT FOUND — no document matched');
            console.warn('[Unsave] query was:', { userId: String(uid), companyId });

            const existing = await SavedCompany.find({ userId: uid }).select('companyId').lean();
            console.warn('[Unsave] existing companyIds for user:', existing.map(d => d.companyId));

            return res.status(404).json({
                ok: false,
                error: 'Saved company not found',
                companyId,
            });
        }

        console.log('[Unsave] SUCCESS — deleted', result.deletedCount, 'document(s)');
        res.json({ ok: true, companyId, deleted: result.deletedCount });

    } catch (err) {
        console.error('[Unsave] ❌ EXCEPTION');
        console.error('[Unsave] name:', err?.name);
        console.error('[Unsave] message:', err?.message);
        console.error('[Unsave] stack:', err?.stack);
        console.error('[Unsave] full error:', err);

        res.status(500).json({
            ok: false,
            error: 'Failed to unsave company',
            details: err?.message || String(err),
            errorName: err?.name,
        });
    }
});

// ────────────────────────────────────────────────────────────────
// POST /api/leads/save-company
// ────────────────────────────────────────────────────────────────
router.post('/save-company', async (req, res) => {
    const uid = requireUserId(req, res);
    if (!uid) return;

    const { company } = req.body;
    if (!company || typeof company !== 'object') {
        return res.status(400).json({ ok: false, error: 'company object required' });
    }

    const companyId = generateCompanyId(company);

    console.log('[Save] user:', String(uid), 'companyId:', JSON.stringify(companyId));

    try {
        await SavedCompany.findOneAndUpdate(
            { userId: uid, companyId },
            { $set: { companyData: company, savedAt: new Date() } },
            { upsert: true, new: true }
        );
        res.json({ ok: true, companyId });
    } catch (err) {
        console.error('[Save Company] error:', err?.message || err);
        res.status(500).json({ ok: false, error: 'Failed to save company' });
    }
});

// ────────────────────────────────────────────────────────────────
// ✅ NEW: POST /api/leads/report-correction
// User submits a data correction from inside the View Details modal.
// Body: { companyId, companyName, field, currentValue, correction }
// ────────────────────────────────────────────────────────────────
router.post('/report-correction', async (req, res) => {
    const uid = requireUserId(req, res);
    if (!uid) return;

    const { companyId, companyName, field, currentValue, correction } = req.body || {};

    // ── Validate companyId ──
    if (typeof companyId !== 'string' || !companyId.trim()) {
        return res.status(400).json({ ok: false, error: 'Company ID is required' });
    }

    // ── Validate field against whitelist ──
    if (typeof field !== 'string' || !CorrectionReport.REPORTABLE_FIELDS.includes(field)) {
        return res.status(400).json({ ok: false, error: 'Please select a valid field' });
    }

    // ── Validate correction text ──
    if (typeof correction !== 'string' || !correction.trim()) {
        return res.status(400).json({ ok: false, error: 'Please describe the correct information' });
    }

    const cleanCorrection = correction.trim().slice(0, 500);
    const cleanCompanyId = companyId.trim();
    const cleanCompanyName = typeof companyName === 'string' ? companyName.trim().slice(0, 200) : '';
    const cleanCurrentValue = typeof currentValue === 'string' ? currentValue.trim().slice(0, 2000) : '';

    try {
        // ── Rate limit: 10 reports per user per hour ──
        const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
        const recentCount = await CorrectionReport.countDocuments({
            userId: uid,
            reportedAt: { $gte: oneHourAgo }
        });

        if (recentCount >= 10) {
            return res.status(429).json({
                ok: false,
                error: 'You have submitted several reports recently. Please try again later.'
            });
        }

        // ── Duplicate guard: same user + company + field still pending ──
        const duplicate = await CorrectionReport.findOne({
            userId: uid,
            companyId: cleanCompanyId,
            field,
            status: 'pending'
        }).select('_id').lean();

        if (duplicate) {
            return res.status(409).json({
                ok: false,
                error: 'You already reported this field. It is awaiting review.'
            });
        }

        const report = await CorrectionReport.create({
            companyId: cleanCompanyId,
            companyName: cleanCompanyName,
            userId: uid,
            field,
            currentValue: cleanCurrentValue,
            correction: cleanCorrection,
            status: 'pending',
            reportedAt: new Date()
        });

        console.log(`[ReportCorrection] user=${uid} company=${cleanCompanyId} field=${field} id=${report._id}`);

        res.status(201).json({
            ok: true,
            message: 'Thank you. Your correction has been submitted and will be reviewed.',
            reportId: String(report._id)
        });

    } catch (err) {
        console.error('[ReportCorrection] error:', err?.message || err);
        res.status(500).json({ ok: false, error: 'Could not submit your report. Please try again.' });
    }
});

// ────────────────────────────────────────────────────────────────
// DELETE /api/leads/:id
// ⚠️  MUST stay AFTER '/save-company/:companyId'
// ────────────────────────────────────────────────────────────────
router.delete('/:id', async (req, res) => {
    const uid = requireUserId(req, res);
    if (!uid) return;

    const id = req.params.id;

    console.log('[Leads DELETE] user:', String(uid), 'id:', JSON.stringify(id));

    if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.status(400).json({ ok: false, error: 'Invalid lead id' });
    }

    try {
        const result = await Lead.deleteOne({ _id: id, userId: uid });
        if (result.deletedCount === 0) {
            return res.status(404).json({ ok: false, error: 'Lead not found' });
        }
        res.json({ ok: true, deleted: id });
    } catch (err) {
        console.error('[Leads DELETE] error:', err?.message || err);
        res.status(500).json({ ok: false, error: 'Failed to delete lead' });
    }
});

module.exports = router;
