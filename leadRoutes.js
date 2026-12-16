// leadRoutes.js — HTTP endpoints for saved search results
// ✅ v2: contract-aware companyId, save payload guard,
//        extended correction fields for the 24-field contract.
'use strict';

const express = require('express');
const mongoose = require('mongoose');
const crypto = require('crypto');
const Lead = require('./Lead');
const SavedCompany = require('./SavedCompany');
const CorrectionReport = require('./CorrectionReport');
const { requireUserId } = require('./auth');
const CompanyEmailGuard = require('./CompanyEmailGuard');

const router = express.Router();

// Max serialized size of one saved company object (bytes).
// A full 24-field contract company is ~15–25kb; 40kb is generous headroom.
const MAX_COMPANY_BYTES = 40 * 1024;

// ────────────────────────────────────────────────────────────────
// ✅ v2 Helper: stable unique company ID with contract fallbacks.
// Priority: explicit companyId → name+website → name+domain →
//           contract values → hash (never returns a bare "-").
// ────────────────────────────────────────────────────────────────
function generateCompanyId(company) {
    // Respect an existing stable ID (saved companies already carry one).
    if (company.companyId != null && String(company.companyId).trim()) {
        return String(company.companyId).trim();
    }

    const contract = company.contract || {};
    const contractVal = key => {
        const v = contract[key]?.value;
        return typeof v === 'string' && v !== 'Not publicly available' ? v : '';
    };

    const rawName =
        company.companyName || company.name || contractVal('company_name') || '';
    const rawDomain =
        company.officialWebsite || company.domain ||
        company.companyDomain || contractVal('company_domain') ||
        contractVal('official_website') || '';

    const name = String(rawName).toLowerCase().replace(/[^a-z0-9]/g, '');
    const domain = String(rawDomain).toLowerCase().replace(/[^a-z0-9]/g, '');

    if (name || domain) {
        return `${name}-${domain}`;
    }

    // Last resort: deterministic hash of the object — never collide on "-".
    const hash = crypto
        .createHash('sha1')
        .update(JSON.stringify(company))
        .digest('hex')
        .slice(0, 16);
    return `unknown-${hash}`;
}

// ────────────────────────────────────────────────────────────────
// ✅ v2 Helper: strip dangerous keys + enforce size on save payloads.
// Returns { ok, company, error }.
// ────────────────────────────────────────────────────────────────
function sanitizeCompanyPayload(company) {
    if (!company || typeof company !== 'object' || Array.isArray(company)) {
        return { ok: false, error: 'company object required' };
    }

    // Block prototype-pollution / Mongo-operator keys at any depth.
    const hasDangerousKeys = obj => {
        if (!obj || typeof obj !== 'object') return false;
        for (const key of Object.keys(obj)) {
            if (key.startsWith('$') || key === '__proto__' || key === 'constructor') {
                return true;
            }
            if (typeof obj[key] === 'object' && hasDangerousKeys(obj[key])) {
                return true;
            }
        }
        return false;
    };

    if (hasDangerousKeys(company)) {
        return { ok: false, error: 'Invalid company payload' };
    }

    let serialized;
    try {
        serialized = JSON.stringify(company);
    } catch {
        return { ok: false, error: 'Company payload is not serializable' };
    }

    if (Buffer.byteLength(serialized, 'utf8') > MAX_COMPANY_BYTES) {
        return { ok: false, error: 'Company payload too large' };
    }

    return { ok: true, company };
}

// ────────────────────────────────────────────────────────────────
// POST /api/leads/feedback  (unchanged)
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
// GET /api/leads  (unchanged — contract flows inside companies[])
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
            leads: leads.map(l => {
                const safeLead = CompanyEmailGuard.sanitizeLeadForRead(l);
                return {
                    id: String(l._id),
                    query: safeLead.query,
                    companies: safeLead.companies,
                    companiesRequested: safeLead.companiesRequested,
                    companiesDelivered: safeLead.companiesDelivered,
                    deliveryStatus: safeLead.deliveryStatus,
                    blockers: safeLead.blockers,
                    createdAt: safeLead.createdAt,
                    expiresAt: safeLead.expiresAt,
                };
            }),
        });
    } catch (err) {
        console.error('[Leads GET] error:', err?.message || err);
        res.status(500).json({ ok: false, error: 'Failed to load leads' });
    }
});

// ────────────────────────────────────────────────────────────────
// GET /api/leads/history-paginated  (unchanged)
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
            const safeLead = CompanyEmailGuard.sanitizeLeadForRead(lead);
            for (const company of safeLead.companies) {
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
// GET /api/leads/saved-companies  (unchanged — companyData is Mixed,
// so the full contract passes through automatically)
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
                ...CompanyEmailGuard.sanitizeCompanyForRead(s.companyData || {}),
            })),
        });
    } catch (err) {
        console.error('[Saved Companies GET] error:', err?.message || err);
        res.status(500).json({ ok: false, error: 'Failed to load saved companies' });
    }
});

// ────────────────────────────────────────────────────────────────
// POST /api/leads  (unchanged)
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

    const prepared = [];
    for (const item of companies) {
        const validPayload = sanitizeCompanyPayload(item);
        if (!validPayload.ok) return res.status(400).json({ ok: false, error: validPayload.error });
        prepared.push(CompanyEmailGuard.scrubCompanyForWrite(validPayload.company).company);
    }
    const companiesRequested = prepared.length;
    const companiesDelivered = prepared.filter(CompanyEmailGuard.evaluateCompanyDeliverability).length;
    const deliveryStatus = companiesDelivered === 0 ? 'no_results' : companiesDelivered < companiesRequested ? 'partial' : 'completed';

    try {
        const existing = await Lead.findOne({ userId: uid, query: query.trim() });
        if (existing) {
            existing.companies = prepared;
            existing.companiesRequested = companiesRequested;
            existing.companiesDelivered = companiesDelivered;
            existing.deliveryStatus = deliveryStatus;
            existing.createdAt = new Date();
            existing.expiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
            await existing.save();
            return res.json({ ok: true, lead: { id: String(existing._id) } });
        }

        const lead = await Lead.create({ userId: uid, query: query.trim(), companies: prepared, companiesRequested, companiesDelivered, deliveryStatus });
        res.status(201).json({ ok: true, lead: { id: String(lead._id) } });
    } catch (err) {
        console.error('[Leads POST] error:', err?.message || err);
        res.status(500).json({ ok: false, error: 'Failed to save lead' });
    }
});

// ────────────────────────────────────────────────────────────────
// DELETE /api/leads/save-company/:companyId  (unchanged)
// ⚠️  DECLARED BEFORE '/:id'
// ────────────────────────────────────────────────────────────────
router.delete('/save-company/:companyId', async (req, res) => {
    const uid = requireUserId(req, res);
    if (!uid) return;

    const { companyId } = req.params;

    console.log('[Unsave] user:', String(uid), 'companyId:', JSON.stringify(companyId));

    try {
        const result = await SavedCompany.deleteOne({ userId: uid, companyId });

        if (result.deletedCount === 0) {
            return res.status(404).json({
                ok: false,
                error: 'Saved company not found',
                companyId,
            });
        }

        res.json({ ok: true, companyId, deleted: result.deletedCount });

    } catch (err) {
        console.error('[Unsave] error:', err?.message || err);
        res.status(500).json({
            ok: false,
            error: 'Failed to unsave company',
            details: err?.message || String(err),
        });
    }
});

// ────────────────────────────────────────────────────────────────
// POST /api/leads/save-company
// ✅ v2: payload sanitization + size guard + robust companyId.
// ────────────────────────────────────────────────────────────────
router.post('/save-company', async (req, res) => {
    const uid = requireUserId(req, res);
    if (!uid) return;

    const { company } = req.body || {};

    const sanitized = sanitizeCompanyPayload(company);
    if (!sanitized.ok) {
        return res.status(400).json({ ok: false, error: sanitized.error });
    }

    const scrubbed = CompanyEmailGuard.scrubCompanyForWrite(sanitized.company);
    const companyId = generateCompanyId(scrubbed.company);

    console.log('[Save] user:', String(uid), 'companyId:', JSON.stringify(companyId));

    try {
        await SavedCompany.findOneAndUpdate(
            { userId: uid, companyId },
            { $set: { companyData: scrubbed.company, savedAt: new Date() } },
            { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
        );
        res.json({ ok: true, companyId, emailRemoved: scrubbed.scrub.changed, emailSanitized: scrubbed.scrub.sanitized });
    } catch (err) {
        console.error('[Save Company] error:', err?.message || err);
        res.status(500).json({ ok: false, error: 'Failed to save company' });
    }
});

// ────────────────────────────────────────────────────────────────
// POST /api/leads/report-correction
// ✅ v2: whitelist now comes from the model (extended for contract fields).
// ────────────────────────────────────────────────────────────────
router.post('/report-correction', async (req, res) => {
    const uid = requireUserId(req, res);
    if (!uid) return;

    const { companyId, companyName, field, currentValue, correction } = req.body || {};

    if (typeof companyId !== 'string' || !companyId.trim()) {
        return res.status(400).json({ ok: false, error: 'Company ID is required' });
    }

    if (typeof field !== 'string' || !CorrectionReport.REPORTABLE_FIELDS.includes(field)) {
        return res.status(400).json({ ok: false, error: 'Please select a valid field' });
    }

    if (typeof correction !== 'string' || !correction.trim()) {
        return res.status(400).json({ ok: false, error: 'Please describe the correct information' });
    }

    const cleanCorrection = correction.trim().slice(0, 500);
    const cleanCompanyId = companyId.trim();
    const cleanCompanyName = typeof companyName === 'string' ? companyName.trim().slice(0, 200) : '';
    const cleanCurrentValue = typeof currentValue === 'string' ? currentValue.trim().slice(0, 2000) : '';

    try {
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
// DELETE /api/leads/:id  (unchanged)
// ⚠️  MUST stay AFTER '/save-company/:companyId'
// ────────────────────────────────────────────────────────────────
router.delete('/:id', async (req, res) => {
    const uid = requireUserId(req, res);
    if (!uid) return;

    const id = req.params.id;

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
