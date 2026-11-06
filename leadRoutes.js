// leadRoutes.js — HTTP endpoints for saved search results
// Mounted at /api/leads by server.js.
//
//   GET    /api/leads           → list the user's non-expired leads
//   POST   /api/leads           → manually save a search result
//   DELETE /api/leads/:id       → remove a lead early (before TTL kicks in)

'use strict';

const express = require('express');
const mongoose = require('mongoose');
const Lead = require('./Lead');

const router = express.Router();

// ────────────────────────────────────────────────────────────────
// USER ID EXTRACTION (fail-safe)
// ────────────────────────────────────────────────────────────────
// We don't yet know exactly how your auth middleware populates the
// user on the request. This function handles the common shapes:
//   req.user._id       (passport / mongoose User doc)
//   req.user.id        (some JWT libs)
//   req.userId         (custom middleware)
//   req.user.userId    (some wrappers)
// Returns an ObjectId string or null.
//
// 🔧 Once you confirm your auth shape, this can be simplified to a
// single line. For now it tries every plausible location safely.
function getUserId(req) {
    const candidates = [
        req.user?._id,
        req.user?.id,
        req.userId,
        req.user?.userId,
    ];
    for (const c of candidates) {
        if (!c) continue;
        // Return as string; will be validated next
        return String(c);
    }
    return null;
}

function requireUserId(req, res) {
    const uid = getUserId(req);
    if (!uid) {
        res.status(401).json({ ok: false, error: 'Not authenticated' });
        return null;
    }
    if (!mongoose.Types.ObjectId.isValid(uid)) {
        res.status(400).json({ ok: false, error: 'Invalid user id' });
        return null;
    }
    return uid;
}

// ────────────────────────────────────────────────────────────────
// GET /api/leads
// ────────────────────────────────────────────────────────────────
// Returns the user's leads newest-first. MongoDB TTL has already
// removed expired docs, so no date filtering is needed here.
router.get('/', async (req, res) => {
    const uid = requireUserId(req, res);
    if (!uid) return;

    try {
        const leads = await Lead.find({ userId: uid })
            .sort({ createdAt: -1 })
            .lean();

        res.json({
            ok: true,
            count: leads.length,
            ttlDays: Lead.TTL_DAYS,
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
// POST /api/leads
// ────────────────────────────────────────────────────────────────
// Body: { query: string, companies: array }
// Creates a new Lead doc. Rejects if the same user already has a
// live lead with the same query (avoids duplicate rows on retry).
// If you'd rather upsert (reset the 90-day clock on repeat runs),
// change the strategy below to findOneAndUpdate with $set.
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
        // Reuse the existing doc for the same (userId, query) so we
        // don't stack identical rows on every retry.
        const existing = await Lead.findOne({ userId: uid, query: query.trim() });

        if (existing) {
            existing.companies = companies;
            existing.createdAt = new Date();
            existing.expiresAt = new Date(Date.now() + Lead.TTL_DAYS * 24 * 60 * 60 * 1000);
            await existing.save();
            return res.json({
                ok: true,
                lead: {
                    id: String(existing._id),
                    query: existing.query,
                    companies: existing.companies,
                    createdAt: existing.createdAt,
                    expiresAt: existing.expiresAt,
                },
            });
        }

        const lead = await Lead.create({
            userId: uid,
            query: query.trim(),
            companies,
        });

        res.status(201).json({
            ok: true,
            lead: {
                id: String(lead._id),
                query: lead.query,
                companies: lead.companies,
                createdAt: lead.createdAt,
                expiresAt: lead.expiresAt,
            },
        });
    } catch (err) {
        console.error('[Leads POST] error:', err?.message || err);
        res.status(500).json({ ok: false, error: 'Failed to save lead' });
    }
});

// ────────────────────────────────────────────────────────────────
// DELETE /api/leads/:id
// ────────────────────────────────────────────────────────────────
// Removes a lead before its 90-day TTL expires. Scoped to the
// current user so one user can't delete another's leads.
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
