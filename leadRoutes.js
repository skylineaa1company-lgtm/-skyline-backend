// leadRoutes.js — HTTP endpoints for saved search results
'use strict';

const express = require('express');
const mongoose = require('mongoose');
const Lead = require('./Lead');
const SavedCompany = require('./SavedCompany');
const { requireUserId } = require('./auth');

const router = express.Router();

// ✅ Helper: Generate a stable unique ID for a company
function generateCompanyId(company) {
    const name = (company.companyName || company.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const domain = (company.officialWebsite || company.domain || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    return `${name}-${domain}`;
}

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
// GET /api/leads/saved-companies — Full saved companies for Saved page
// ⚠️ Must be defined BEFORE /:id or /save-company/:companyId routes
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
// DELETE /api/leads/:id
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

// ────────────────────────────────────────────────────────────────
// POST /api/leads/save-company — Save a company permanently
// ────────────────────────────────────────────────────────────────
router.post('/save-company', async (req, res) => {
    const uid = requireUserId(req, res);
    if (!uid) return;

    const { company } = req.body;
    if (!company || typeof company !== 'object') {
        return res.status(400).json({ ok: false, error: 'company object required' });
    }

    const companyId = generateCompanyId(company);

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
// DELETE /api/leads/save-company/:companyId — Unsave
// ────────────────────────────────────────────────────────────────
router.delete('/save-company/:companyId', async (req, res) => {
    const uid = requireUserId(req, res);
    if (!uid) return;

    const { companyId } = req.params;

    try {
        await SavedCompany.deleteOne({ userId: uid, companyId });
        res.json({ ok: true, companyId });
    } catch (err) {
        console.error('[Unsave Company] error:', err?.message || err);
        res.status(500).json({ ok: false, error: 'Failed to unsave company' });
    }
});

module.exports = router;
