// adminSecurity.js — Skyline Control v2 security core:
//   PIN second factor + trusted devices + login recording + session tokens.
//   No mailer required: the PIN is a secret only the admin knows, and every
//   login (good or bad) lands in the AdminAuditLog for the Security screen.
'use strict';
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const AdminAuditLog = require('./AdminAuditLog');

// ── in-memory 2FA challenges (10-min expiry, 5 attempts each) ──
const CHALLENGES = new Map(); // challengeId -> { userId, pinHash, expires, attempts }

function sha(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function deviceKey(req) {
  const ua = String(req.headers['user-agent'] || '');
  const lang = String(req.headers['accept-language'] || '');
  return crypto.createHash('sha256').update(ua + '|' + lang).digest('hex').slice(0, 32);
}

function hashPin(pin) {
  // Always keyed on JWT_SECRET so set + verify can NEVER disagree.
  return sha(`${process.env.JWT_SECRET || 'skyline'}:${pin}`);
}

function safeEq(a, b) {
  const ab = Buffer.from(String(a || '')), bb = Buffer.from(String(b || ''));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function issueChallenge(userId, pinHash) {
  const challengeId = crypto.randomBytes(16).toString('hex');
  CHALLENGES.set(challengeId, {
    userId: String(userId),
    pinHash,
    expires: Date.now() + 10 * 60 * 1000,
    attempts: 0
  });
  // opportunistic cleanup
  for (const [k, v] of CHALLENGES) if (v.expires < Date.now()) CHALLENGES.delete(k);
  return { challengeId };
}

function verifyChallenge(challengeId, pin) {
  const c = CHALLENGES.get(String(challengeId || ''));
  if (!c) return { ok: false, reason: 'challenge_not_found' };
  if (c.expires < Date.now()) { CHALLENGES.delete(challengeId); return { ok: false, reason: 'challenge_expired' }; }
  if (c.attempts >= 5) { CHALLENGES.delete(challengeId); return { ok: false, reason: 'too_many_attempts' }; }
  c.attempts++;
  if (!safeEq(hashPin(pin), c.pinHash)) return { ok: false, reason: 'wrong_pin' };
  CHALLENGES.delete(challengeId);
  return { ok: true, userId: c.userId };
}

function isTrustedDevice(user, key) {
  return Array.isArray(user.trustedDevices) && user.trustedDevices.some(d => d && d.key === key);
}

function rememberDevice(user, key) {
  if (!Array.isArray(user.trustedDevices)) user.trustedDevices = [];
  if (!user.trustedDevices.some(d => d && d.key === key)) {
    user.trustedDevices.push({ key, at: new Date().toISOString() });
    if (user.trustedDevices.length > 10) user.trustedDevices = user.trustedDevices.slice(-10);
  }
}

async function recordLogin(user, req, action, meta = {}) {
  try {
    await AdminAuditLog.create({
      actorId: String(user._id || ''),
      actorEmail: user.email || '',
      action,
      targetType: 'admin_session',
      targetId: deviceKey(req),
      meta,
      ip: (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').toString().slice(0, 64),
      ua: String(req.headers['user-agent'] || '').slice(0, 200)
    });
  } catch (e) { console.warn('[adminSecurity] audit write failed:', e.message); }
}

function signAdminToken(user) {
  return jwt.sign(
    { userId: user._id, email: user.email, tv: user.tokenVersion || 0 },
    process.env.JWT_SECRET,
    { expiresIn: '7d' }
  );
}

module.exports = { deviceKey, hashPin, issueChallenge, verifyChallenge, isTrustedDevice, rememberDevice, recordLogin, signAdminToken };
