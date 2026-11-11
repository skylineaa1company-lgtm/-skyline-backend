// historyRoutes.js — Paginated search history endpoints
'use strict';

const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const SearchHistory = require('./SearchHistory');

const router = express.Router();

// ────────────────────────────────────────────────────────────────
// Helper: extract user id from cookie/header JWT
// ────────────────────────────────────────────────────────────────
function resolveUserId(req) {
    if (!req) return null;

    const candidates = [req.user?._id, req.user?.id, req.user?.userId, req.userId];
    for (const c of candidates) {
        if (!c) continue;
        const s = String(c);
        if (mongoose.Types.ObjectId.isValid(s)) return s;
    }

    const token =
        req.cookies?.auth_token ||
        (typeof req.headers?.authorization === 'string' &&
            req.headers.authorization.startsWith('Bearer ')
            ? req.headers.authorization.slice(7)
            : null);

    if (!token) return null;

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const id = decoded.userId || decoded._id || decoded.id || decoded.sub;
        if (!id) return null;
        const s = String(id);
        return mongoose.Types.ObjectId.isValid(s) ? s : null;
    } catch {
        return null;
    }
}

// ────────────────────────────────────────────────────────────────
// GET /api/history?limit=13&skip=0
// Returns a paginated list of the logged-in user's search history,
// newest first. Also returns a `hasMore` flag.
// ────────────────────────────────────────────────────────────────
router.get('/', async (req, res) => {
    const userId = resolveUserId(req);
    if (!userId) {
        return res.status(401).json({ ok: false, error: 'Not authenticated' });
    }

    // Parse + clamp pagination params
    const rawLimit = parseInt(req.query.limit, 10);
    const rawSkip  = parseInt(req.query.skip, 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 50) : 13;
    const skip  = Number.isFinite(rawSkip)  ? Math.max(rawSkip, 0)               : 0;

    try {
        // Fetch one extra to know if there are more pages
        const docs = await SearchHistory.find({ userId })
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit + 1)
            .lean();

        const hasMore = docs.length > limit;
        const items = (hasMore ? docs.slice(0, limit) : docs).map(d => ({
            id: String(d._id),
            query: d.query,
            createdAt: d.createdAt,
        }));

        res.json({
            ok: true,
            limit,
            skip,
            count: items.length,
            hasMore,
            items,
        });
    } catch (err) {
        console.error('[history GET] error:', err?.message || err);
        res.status(500).json({ ok: false, error: 'Failed to load search history' });
    }
});

// ────────────────────────────────────────────────────────────────
// POST /api/history — save a search query (upsert by user + query)
// Called automatically by Free.js when a search starts.
// ────────────────────────────────────────────────────────────────
router.post('/', async (req, res) => {
    const userId = resolveUserId(req);
    if (!userId) {
        return res.status(401).json({ ok: false, error: 'Not authenticated' });
    }

    const { query } = req.body || {};
    if (typeof query !== 'string' || !query.trim()) {
        return res.status(400).json({ ok: false, error: 'query is required' });
    }

    const cleanQuery = query.trim().slice(0, 500);

    try {
        // If the same query was searched before, bump its createdAt so it
        // moves to the top of the history list instead of creating a duplicate.
        const doc = await SearchHistory.findOneAndUpdate(
            { userId, query: cleanQuery },
            { $set: { createdAt: new Date() } },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );

        res.json({
            ok: true,
            item: {
                id: String(doc._id),
                query: doc.query,
                createdAt: doc.createdAt,
            },
        });
    } catch (err) {
        console.error('[history POST] error:', err?.message || err);
        res.status(500).json({ ok: false, error: 'Failed to save search history' });
    }
});

module.exports = router;
