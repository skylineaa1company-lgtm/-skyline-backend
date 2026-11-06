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

    // 2. Decode the JWT from cookie or Authorization header
    const token =
        req.cookies?.auth_token ||
        (typeof req.headers?.authorization === 'string' &&
            req.headers.authorization.startsWith('Bearer ')
            ? req.headers.authorization.slice(7)
            : null);

    // ✅ TEMP DEBUG — remove once saving is confirmed
    console.log('[auth.resolveUserId]',
        '| cookie:', req.cookies?.auth_token ? 'YES' : 'NO',
        '| header:', req.headers?.authorization ? 'YES' : 'NO',
        '| token-length:', token ? token.length : 0);

    if (!token) return null;

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const id =
            decoded.userId ||
            decoded._id ||
            decoded.id ||
            decoded.sub;
        if (!id) {
            console.log('[auth.resolveUserId] decoded but no id field:', Object.keys(decoded));
            return null;
        }
        const s = String(id);
        const ok = mongoose.Types.ObjectId.isValid(s);
        console.log('[auth.resolveUserId] decoded →', s, '| valid ObjectId:', ok);
        return ok ? s : null;
    } catch (err) {
        console.log('[auth.resolveUserId] JWT verify failed:', err?.message || err);
        return null;
    }
}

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
