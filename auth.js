// auth.js — shared authentication helpers
//
// resolveUserId(req): tries to identify the authenticated user from:
//   1. req.user / req.userId (if any middleware set them)
//   2. The JWT in skyline_user_token or skyline_admin_token HttpOnly cookie
//   3. The Authorization: Bearer header
//
// The JWT payload from authRoutes.js is:
//   { userId: <ObjectId string>, email: <string> }
//
// Returns the user id as a string, or null if no valid token is found.

'use strict';

const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

// ✅ Cookie names — separated per app to prevent session collision
const USER_COOKIE  = 'skyline_user_token';
const ADMIN_COOKIE = 'skyline_admin_token';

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
    //    Check user cookie first, then admin cookie, then Bearer header
    const token =
        req.cookies?.[USER_COOKIE] ||
        req.cookies?.[ADMIN_COOKIE] ||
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
    } catch {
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
    USER_COOKIE,
    ADMIN_COOKIE,
};
