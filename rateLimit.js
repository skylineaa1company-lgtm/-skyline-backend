// rateLimit.js — dependency-free in-memory per-IP rate limiter.
// Same semantics as the original loginRateLimiter in authRoutes.js.
// NOTE: in-memory = per-process. If the service ever scales to multiple
// instances, move the counters to a shared store (e.g. Redis).
'use strict';

function makeRateLimiter({ windowMs, max, message }) {
  const hits = new Map();
  return function rateLimiter(req, res, next) {
    const ip = req.ip || req.connection?.remoteAddress || 'unknown';
    const now = Date.now();
    if (hits.size > 1000) {
      for (const [key, record] of hits) {
        if (now - record.windowStart > windowMs) hits.delete(key);
      }
    }
    let record = hits.get(ip);
    if (!record || now - record.windowStart > windowMs) {
      record = { count: 0, windowStart: now };
    }
    record.count++;
    hits.set(ip, record);
    if (record.count > max) {
      return res.status(429).json({
        ok: false,
        error: 'RATE_LIMITED',
        message: message || 'Too many requests. Please wait and try again.'
      });
    }
    next();
  };
}

module.exports = { makeRateLimiter };
