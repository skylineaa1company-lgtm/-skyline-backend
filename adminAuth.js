// adminAuth.js — admin allowlist middleware for Skyline control system
'use strict';

const jwt = require('jsonwebtoken');
const User = require('./User');
const { USER_COOKIE, ADMIN_COOKIE } = require('./auth');

function getAdminEmails() {
  const raw = process.env.ADMIN_EMAILS || '';
  return raw
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(Boolean);
}

function extractUserId(req) {
  // ✅ Admin cookie checked FIRST — prevents user session from shadowing admin session
  const token =
    req.cookies?.[ADMIN_COOKIE] ||
    req.cookies?.[USER_COOKIE] ||
    (typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')
      ? req.headers.authorization.slice(7)
      : null);

  if (!token) return null;

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    return decoded.userId ? String(decoded.userId) : null;
  } catch {
    return null;
  }
}

/**
 * requireAdmin — verifies JWT, loads user, checks email against ADMIN_EMAILS
 * On success: attaches req.adminUser and calls next()
 * On failure: responds 401/403 and returns
 */
async function requireAdmin(req, res, next) {
  try {
    const userId = extractUserId(req);
    if (!userId) {
      return res.status(401).json({ ok: false, error: 'Not authenticated' });
    }

    const user = await User.findById(userId).select('fullName username email');
    if (!user) {
      return res.status(401).json({ ok: false, error: 'User not found' });
    }

    const allowed = getAdminEmails();
    const email = (user.email || '').toLowerCase();

    if (!allowed.length) {
      console.error('[adminAuth] ADMIN_EMAILS is empty — no one can access admin');
      return res.status(403).json({ ok: false, error: 'Admin access not configured' });
    }

    if (!allowed.includes(email)) {
      return res.status(403).json({ ok: false, error: 'Not authorized as admin' });
    }

    if (typeof req.adminUser === 'undefined') { /* placeholder, replaced below */ }
    if (decoded.tv !== undefined && Number(decoded.tv) !== Number(user.tokenVersion || 0)) {
      return res.status(401).json({ ok: false, error: 'Session revoked' });
    }
    req.adminUser = {
      _id: user._id,
      email: user.email,
      username: user.username,
      fullName: user.fullName,
    };
    next();
  } catch (err) {
    console.error('[adminAuth] error:', err?.message || err);
    return res.status(500).json({ ok: false, error: 'Admin auth failed' });
  }
}

module.exports = { requireAdmin, getAdminEmails, extractUserId };
