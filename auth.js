// auth.js — shared authentication helpers
//
// resolveUserId(req): tries to identify the authenticated user from:
//   1. req.user / req.userId (if any middleware set them)
//   2. The JWT in the auth_token HttpOnly cookie (signed with JWT_SECRET)
//
// The JWT payload from authRoutes.js is:
//   { userId: <ObjectId string>, email: <string> }
//
// Returns the user id as a string, or null if no valid token is found.

'use strict';

const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

function resolveUserId(req) {
    if (!req) return null;

    // 1. Any auth middleware may have populated these
    const candidates = [
        req.user?._id,
        req.user?.id,
        req.user?.userId,
        req.userId,
    ];
    for (const c of candidates) {
        if (!c) continue;
        const s = String(c);
        if (mongoose.Types.ObjectId.isValid(s)) return s;
    }

    // 2. Decode the JWT from the cookie
    const token =
        req.cookies?.auth_token ||
        (typeof req.headers?.authorization === 'string' &&
            req.headers.authorization.startsWith('Bearer ')
            ? req.headers.authorization.slice(7)
            : null);

    if (!token) return null;

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const id =
            decoded.userId ||
            decoded._id ||
            decoded.id ||
            decoded.sub;
        if (!id) return null;
        const s = String(id);
        return mongoose.Types.ObjectId.isValid(s) ? s : null;
    } catch (err) {
        // Token missing, expired, or JWT_SECRET mismatch — treated as anonymous
        return null;
    }
}

// Convenience middleware for routes that MUST have a user.
// searchController uses resolveUserId directly (so search never breaks),
// but leadRoutes should use this so GET /api/leads correctly 401s when
// an anonymous user tries to fetch.
function requireUserId(req, res) {
    const uid = resolveUserId(req);
    if (!uid) {
        res.status(401).json({ ok: false, error: 'Not authenticated' });
        return null;
    }
    return uid;
}

module.exports = {
    resolveUserId,
    requireUserId,
};
