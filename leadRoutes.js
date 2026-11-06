// leadRoutes.js — HTTP endpoints for saved search results
// All routes require authentication. Uses the shared resolveUserId
// from auth.js so the extraction logic matches searchController.js.

'use strict';

const express = require('express');
const mongoose = require('mongoose');
const Lead = require('./Lead');
const { requireUserId } = require('./auth');

const router = express.Router();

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
