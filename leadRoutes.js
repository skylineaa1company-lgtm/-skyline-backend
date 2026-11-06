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

// ✅ FIX: hardcoded 90-day duration in milliseconds.
// Using Lead.TTL_DAYS used to be safe, but the previous export was broken.
// Now that Lead.TTL_DAYS works (via statics) we could use it — but a literal
// keeps this file immune to future model-export changes.
const TTL_MS = 90 * 24 * 60 * 60 * 1000;

// ────────────────────────────────────────────────────────────────
// USER ID EXTRACTION (fail-safe)
// ────────────────────────────────────────────────────────────────
function getUserId(req) {
    const candidates = [
        req.user?._id,
        req.user?.id,
        req.userId,
        req.user?.userId,
    ];
    for (const c of candidates) {
        if (!c) continue;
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
            ttlDays: Lead.TTL_DAYS,       // ✅ works now (schema static)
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
            // ✅ FIX: use literal TTL_MS, not Lead.TTL_DAYS
            existing.expiresAt = new Date(Date.now() + TTL_MS);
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
