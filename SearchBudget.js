// SearchBudget.js
// Atomic, cached Tavily budget. Reservations happen synchronously before await,
// so parallel workers cannot overspend the job or a phase cap.
'use strict';

const fetchFn = global.fetch || require('node-fetch');

const DEFAULT_PHASE_CAPS = {
  discovery: 50,
  identity: 30,
  contact: 55,
  decision_maker: 30,
  growth_signal: 12,
  field_repair: 15,
  adaptive: 20,
  rescue: 20
};
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const SEARCH_CACHE = new Map();

class SearchBudget {
  constructor(jobId, maxCredits = 280, options = {}) {
    this.jobId = jobId;
    this.maxCredits = maxCredits;
    this.spent = 0;
    this.reserved = 0;
    this.phaseSpend = {};
    this.phaseReserved = {};
    this.phaseCaps = { ...DEFAULT_PHASE_CAPS, ...(options.phaseCaps || {}) };
    this.events = [];
  }

  remaining() { return Math.max(0, this.maxCredits - this.spent - this.reserved); }
  phaseRemaining(phase) {
    const cap = this.phaseCaps[phase];
    if (cap === undefined) return this.remaining();
    return Math.max(0, Math.min(
      cap - (this.phaseSpend[phase] || 0) - (this.phaseReserved[phase] || 0),
      this.remaining()
    ));
  }
  canAfford(credits = 1, phase = null) {
    if (this.remaining() < credits) return false;
    return !phase || this.phaseRemaining(phase) >= credits;
  }

  reserve(credits = 1, phase = 'discovery') {
    if (!this.canAfford(credits, phase)) return false;
    this.reserved += credits;
    this.phaseReserved[phase] = (this.phaseReserved[phase] || 0) + credits;
    return true;
  }

  commit(credits, phase) {
    this.reserved = Math.max(0, this.reserved - credits);
    this.phaseReserved[phase] = Math.max(0, (this.phaseReserved[phase] || 0) - credits);
    this.spent += credits;
    this.phaseSpend[phase] = (this.phaseSpend[phase] || 0) + credits;
  }

  release(credits, phase) {
    this.reserved = Math.max(0, this.reserved - credits);
    this.phaseReserved[phase] = Math.max(0, (this.phaseReserved[phase] || 0) - credits);
  }

  static cacheKey(params) {
    return JSON.stringify({
      q: String(params.query || '').trim().toLowerCase(),
      n: params.maxResults || 8,
      d: (params.includeDomains || []).slice().sort(),
      x: (params.excludeDomains || []).slice().sort(),
      depth: params.searchDepth || 'basic'
    });
  }

  async runSearch({ query, phase = 'discovery', includeDomains = [], excludeDomains = [], maxResults = 8, useCache = true }) {
    const key = SearchBudget.cacheKey({ query, includeDomains, excludeDomains, maxResults });
    if (useCache) {
      const hit = SEARCH_CACHE.get(key);
      if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
        this.events.push({ phase, query, status: 'cache_hit', credits: 0, at: new Date().toISOString() });
        return { ok: true, refused: false, cached: true, results: hit.results, creditsUsed: 0 };
      }
    }

    if (!this.reserve(1, phase)) {
      const status = this.remaining() < 1 ? 'refused_budget' : 'refused_phase_cap';
      this.events.push({ phase, query, status, credits: 0, at: new Date().toISOString() });
      return { ok: false, refused: true, reason: status, results: [], creditsUsed: 0 };
    }

    const apiKey = process.env.TAVILY_API_KEY;
    if (!apiKey) {
      this.release(1, phase);
      this.events.push({ phase, query, status: 'no_api_key', credits: 0, at: new Date().toISOString() });
      return { ok: false, refused: false, results: [], creditsUsed: 0 };
    }

    let committed = false;
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000);
        try {
          const resp = await fetchFn('https://api.tavily.com/search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              api_key: apiKey,
              query,
              search_depth: 'basic',
              max_results: maxResults,
              include_domains: includeDomains,
              exclude_domains: excludeDomains,
              include_answer: false,
              include_raw_content: false
            }),
            signal: controller.signal
          });
          clearTimeout(timeout);
          if (!resp.ok) {
            if (resp.status === 429 || resp.status >= 500) {
              if (attempt < 2) { await new Promise(r => setTimeout(r, 700 * (attempt + 1))); continue; }
            }
            this.events.push({ phase, query, status: `http_${resp.status}`, credits: 0, at: new Date().toISOString() });
            return { ok: false, refused: false, results: [], creditsUsed: 0 };
          }
          const data = await resp.json();
          const results = Array.isArray(data.results) ? data.results : [];
          this.commit(1, phase);
          committed = true;
          if (useCache) SEARCH_CACHE.set(key, { at: Date.now(), results });
          this.events.push({ phase, query, status: 'completed', credits: 1, resultCount: results.length, at: new Date().toISOString() });
          return { ok: true, refused: false, results, creditsUsed: 1 };
        } catch (err) {
          clearTimeout(timeout);
          if (attempt >= 2) {
            this.events.push({ phase, query, status: 'network_error', credits: 0, error: err.message, at: new Date().toISOString() });
            return { ok: false, refused: false, results: [], creditsUsed: 0 };
          }
          await new Promise(r => setTimeout(r, 700 * (attempt + 1)));
        }
      }
    } finally {
      if (!committed) this.release(1, phase);
    }
    return { ok: false, refused: false, results: [], creditsUsed: 0 };
  }

  toJSON() {
    return {
      jobId: this.jobId,
      maxCredits: this.maxCredits,
      creditsSpent: this.spent,
      creditsReserved: this.reserved,
      creditsRemaining: this.remaining(),
      phaseSpend: this.phaseSpend,
      phaseCaps: this.phaseCaps,
      searchesExecuted: this.events.filter(e => e.status === 'completed').length,
      cacheHits: this.events.filter(e => e.status === 'cache_hit').length,
      searchesRefused: this.events.filter(e => e.status.startsWith('refused')).length,
      events: this.events
    };
  }
}

SearchBudget.PHASE_SOFT_CAPS = DEFAULT_PHASE_CAPS;
SearchBudget.clearCache = () => SEARCH_CACHE.clear();
module.exports = SearchBudget;
