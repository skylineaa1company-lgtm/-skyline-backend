// SearchBudget.js
// Reset-pipeline Tavily budget with atomic reservations and a short-lived
// public-results cache. Reservations happen before await so concurrent rescue
// workers cannot overspend the job or phase cap.
'use strict';

const freeWeb = require('./freeWeb');

const TAVILY_SEARCH_ENDPOINT = 'https://api.tavily.com/search';
const REQUEST_TIMEOUT_MS = 20000;
const MAX_RETRIES = 1;
const CREDIT_COST = { basic: 1, advanced: 2 };
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

const VALID_PHASES = [
  'discovery',
  'adaptive_discovery',
  'core_profiling',
  'contact_rescue',
  'decision_maker',
  'growth_signal',
  'client_hunt',
  'field_repair',
  'profile_repair',
  'field_verification'
];

const PHASE_SOFT_CAPS = {
  discovery: 20,
  adaptive_discovery: 15,
  core_profiling: 100,
  contact_rescue: 70,
  decision_maker: 45,
  growth_signal: 35,
  client_hunt: 20,
  field_repair: 30,
  profile_repair: 30,
  field_verification: 15
};

class SearchBudget {
  constructor(jobId, maxCredits = 280) {
    this.jobId = jobId;
    this.maxCredits = maxCredits;
    this.spent = 0;
    this.reserved = 0;
    this.events = [];
    this.phaseSpend = {};
    this.phaseReserved = {};
    this.cache = new Map();
    this.emailRecoveryAttempts = new Set();
    VALID_PHASES.forEach(p => { this.phaseSpend[p] = 0; this.phaseReserved[p] = 0; });
  }

  remaining() {
    return Math.max(0, this.maxCredits - this.spent - this.reserved);
  }

  canAfford(cost = 1) {
    return this.remaining() >= cost;
  }

  canAffordInPhase(phase, cost = 1) {
    if (!this.canAfford(cost)) return false;
    const cap = PHASE_SOFT_CAPS[phase];
    if (cap === undefined) return true;
    return (this.phaseSpend[phase] || 0) + (this.phaseReserved[phase] || 0) + cost <= cap;
  }

  reserve(cost, phase) {
    if (!this.canAffordInPhase(phase, cost)) return false;
    this.reserved += cost;
    this.phaseReserved[phase] = (this.phaseReserved[phase] || 0) + cost;
    return true;
  }

  commit(cost, phase) {
    this.reserved = Math.max(0, this.reserved - cost);
    this.phaseReserved[phase] = Math.max(0, (this.phaseReserved[phase] || 0) - cost);
    this.spent += cost;
    this.phaseSpend[phase] = (this.phaseSpend[phase] || 0) + cost;
  }

  release(cost, phase) {
    this.reserved = Math.max(0, this.reserved - cost);
    this.phaseReserved[phase] = Math.max(0, (this.phaseReserved[phase] || 0) - cost);
  }

  // Atomic per-job guard shared by top rescue, reserve promotion and repair.
  // Claim only when a dedicated search is about to run; cache hits still cost 0.
  claimCompanyEmailRecovery(companyDomain) {
    const key = String(companyDomain || '').trim().toLowerCase().replace(/^www\./, '');
    if (!key || this.emailRecoveryAttempts.has(key)) return false;
    this.emailRecoveryAttempts.add(key);
    return true;
  }

  static cacheKey({ query, includeDomains = [], maxResults = 10 }) {
    return JSON.stringify({
      q: String(query || '').trim().toLowerCase(),
      d: [...includeDomains].map(d => String(d).toLowerCase()).sort(),
      n: Math.min(maxResults || 10, 20),
      depth: 'basic'
    });
  }

  async runSearch({ query, phase, includeDomains = [], maxResults = 10, useCache = true }) {
    if (!VALID_PHASES.includes(phase)) {
      throw new Error(`Invalid search phase: ${phase}. Valid: ${VALID_PHASES.join(', ')}`);
    }

    const key = SearchBudget.cacheKey({ query, includeDomains, maxResults });
    if (useCache) {
      const hit = this.cache.get(key);
      if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
        this.events.push({ phase, query, status: 'cache_hit', credits: 0, resultCount: hit.results.length, at: new Date().toISOString() });
        return { ok: true, refused: false, cached: true, results: structuredClone(hit.results), creditsUsed: 0 };
      }
    }

    const cost = CREDIT_COST.basic;
    if (!this.reserve(cost, phase)) {
      const hardRefusal = !this.canAfford(cost);
      const status = hardRefusal ? 'refused_budget' : 'refused_phase_cap';
      console.warn(`[SearchBudget] REFUSED (${phase}) — ${hardRefusal ? 'hard ceiling' : 'phase cap'}`, {
        jobId: this.jobId, spent: this.spent, reserved: this.reserved, max: this.maxCredits, query
      });
      this.events.push({ phase, query, status, credits: 0, at: new Date().toISOString() });
      return { ok: false, refused: true, reason: status, cached: false, results: [], creditsUsed: 0 };
    }

    let committed = false;
    try {
      const apiKey = (process.env.TAVILY_API_KEY || 'free-mode');
      if (!apiKey) {
        console.error('[SearchBudget] TAVILY_API_KEY missing');
        return { ok: false, refused: false, cached: false, results: [], creditsUsed: 0 };
      }

      for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        try {
          const response = await freeWeb.tavilyFetch(TAVILY_SEARCH_ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
            body: JSON.stringify({
              query,
              search_depth: 'basic',
              max_results: Math.min(maxResults, 20),
              include_answer: false,
              include_raw_content: false,
              ...(includeDomains.length ? { include_domains: includeDomains } : {})
            }),
            signal: controller.signal
          });

          if (response.status === 429 && attempt < MAX_RETRIES) {
            const retryAfter = Number(response.headers.get('Retry-After')) || 2;
            await new Promise(r => setTimeout(r, retryAfter * 1000));
            continue;
          }
          if (!response.ok) {
            this.events.push({ phase, query, status: `http_${response.status}`, credits: 0, at: new Date().toISOString() });
            return { ok: false, refused: false, cached: false, results: [], creditsUsed: 0 };
          }

          const data = await response.json();
          const results = Array.isArray(data.results) ? data.results : [];
          this.commit(cost, phase);
          committed = true;
          if (useCache) this.cache.set(key, { at: Date.now(), results: structuredClone(results) });
          this.events.push({ phase, query, status: 'completed', resultCount: results.length, credits: cost, at: new Date().toISOString() });
          console.log(`[SearchBudget] ${phase}: ${this.spent}/${this.maxCredits} credits`, { query });
          return { ok: true, refused: false, cached: false, results, creditsUsed: cost };
        } catch (err) {
          if (attempt >= MAX_RETRIES) {
            this.events.push({ phase, query, status: 'network_error', credits: 0, error: err.message, at: new Date().toISOString() });
            return { ok: false, refused: false, cached: false, results: [], creditsUsed: 0 };
          }
          await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
        } finally {
          clearTimeout(timeout);
        }
      }
      return { ok: false, refused: false, cached: false, results: [], creditsUsed: 0 };
    } finally {
      if (!committed) this.release(cost, phase);
    }
  }

  toJSON() {
    return {
      jobId: this.jobId,
      maxCredits: this.maxCredits,
      creditsSpent: this.spent,
      creditsReserved: this.reserved,
      creditsRemaining: this.remaining(),
      phaseSpend: this.phaseSpend,
      phaseCaps: PHASE_SOFT_CAPS,
      searchesExecuted: this.events.filter(e => e.status === 'completed').length,
      cacheHits: this.events.filter(e => e.status === 'cache_hit').length,
      emailRecoveryAttempts: this.emailRecoveryAttempts.size,
      searchesRefused: this.events.filter(e => e.status.startsWith('refused')).length,
      events: this.events
    };
  }
}

SearchBudget.PHASE_SOFT_CAPS = PHASE_SOFT_CAPS;
module.exports = SearchBudget;
