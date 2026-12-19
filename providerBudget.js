// ────────────────────────────────────────────────────────────────
// providerBudget.js — polite pacing + retries for free search providers
// Token-bucket rate limiter per provider, daily caps, and retry/backoff.
// Keeps free sources (DuckDuckGo, SearXNG, Scaff, You.com) from ever
// being hammered into silence.
// ────────────────────────────────────────────────────────────────
'use strict';

class TokenBucket {
  constructor(perMinute, burst = null) {
    this.perMinute = Math.max(1, perMinute);
    this.capacity = burst || Math.max(2, Math.ceil(this.perMinute / 3));
    this.tokens = this.capacity;
    this.refillPerMs = this.perMinute / 60000;
    this.lastRefill = Date.now();
  }

  _refill() {
    const now = Date.now();
    const gained = (now - this.lastRefill) * this.refillPerMs;
    if (gained > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + gained);
      this.lastRefill = now;
    }
  }

  // Resolves when a token is available (waits if needed).
  async take() {
    for (;;) {
      this._refill();
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      const waitMs = Math.min(5000, Math.ceil((1 - this.tokens) / this.refillPerMs) + 25);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

class ProviderBudget {
  constructor() {
    this.buckets = new Map();
    this.daily = new Map(); // provider -> { date, count }
    this.config = {
      searxng: { perMinute: Number(process.env.BUDGET_SEARXNG_RPM || 60), perDay: 100000 },
      ddg: { perMinute: Number(process.env.BUDGET_DDG_RPM || 20), perDay: 5000 },
      scaff: { perMinute: Number(process.env.BUDGET_SCAFF_RPM || 30), perDay: 5000 },
      you: { perMinute: Number(process.env.BUDGET_YOU_RPM || 8), perDay: Number(process.env.BUDGET_YOU_PER_DAY || 90) },
      tavily: { perMinute: 60, perDay: 100000 },
    };
  }

  _bucket(name) {
    if (!this.buckets.has(name)) {
      const cfg = this.config[name] || { perMinute: 20, perDay: 100000 };
      this.buckets.set(name, new TokenBucket(cfg.perMinute));
    }
    return this.buckets.get(name);
  }

  _underDailyCap(name) {
    const cfg = this.config[name] || { perDay: 100000 };
    const today = new Date().toISOString().slice(0, 10);
    const rec = this.daily.get(name);
    if (!rec || rec.date !== today) {
      this.daily.set(name, { date: today, count: 0 });
    }
    const cur = this.daily.get(name);
    return cur.count < cfg.perDay;
  }

  _recordUse(name) {
    const today = new Date().toISOString().slice(0, 10);
    const rec = this.daily.get(name);
    if (!rec || rec.date !== today) this.daily.set(name, { date: today, count: 0 });
    this.daily.get(name).count += 1;
  }

  // Gate one attempt at a provider. Returns false if daily cap is exhausted.
  async gate(name) {
    if (!this._underDailyCap(name)) return false;
    await this._bucket(name).take();
    this._recordUse(name);
    return true;
  }
}

// Retry helper: 2 attempts, short backoff. Never throws — returns null.
async function withRetry(fn, { attempts = 2, backoffMs = 700, label = 'op' } = {}) {
  let lastErr = null;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i < attempts) await new Promise((r) => setTimeout(r, backoffMs * i));
    }
  }
  console.warn(`[providerBudget] ${label} failed after ${attempts} attempts:`, lastErr && lastErr.message);
  return null;
}

module.exports = { ProviderBudget, TokenBucket, withRetry };
