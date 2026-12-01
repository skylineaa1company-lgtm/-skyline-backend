// SearchBudget.js
// Hard per-request search ledger. Every Tavily call in the pipeline
// MUST go through runSearch(). Enforces the 100-credit ceiling.
'use strict';

const TAVILY_SEARCH_ENDPOINT = 'https://api.tavily.com/search';
const REQUEST_TIMEOUT_MS = 20000;
const MAX_RETRIES = 1;

// Tavily billing: basic search = 1 credit, advanced = 2 credits.
// We ONLY allow basic. Advanced is rejected at the gate.
const CREDIT_COST = { basic: 1, advanced: 2 };

class SearchBudget {
  constructor(jobId, maxCredits = 100) {
    this.jobId = jobId;
    this.maxCredits = maxCredits;
    this.spent = 0;
    this.events = []; // full audit trail, saved into SearchJob
  }

  remaining() {
    return Math.max(0, this.maxCredits - this.spent);
  }

  canAfford(cost = 1) {
    return this.spent + cost <= this.maxCredits;
  }

  /**
   * The ONLY sanctioned way to call Tavily Search in the new pipeline.
   * Returns { ok, results, creditsUsed, refused } — never throws.
   */
  async runSearch({ query, phase, includeDomains = [], maxResults = 10 }) {
    const cost = CREDIT_COST.basic; // hard rule: basic only

    if (!this.canAfford(cost)) {
      console.warn(`[SearchBudget] REFUSED (${phase}) — budget exhausted`, {
        jobId: this.jobId, spent: this.spent, max: this.maxCredits, query
      });
      this.events.push({
        phase, query, status: 'refused_budget',
        credits: 0, at: new Date().toISOString()
      });
      return { ok: false, refused: true, results: [], creditsUsed: 0 };
    }

    const apiKey = process.env.TAVILY_API_KEY;
    if (!apiKey) {
      return { ok: false, refused: false, results: [], creditsUsed: 0 };
    }

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

      try {
        const response = await fetch(TAVILY_SEARCH_ENDPOINT, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`
          },
          body: JSON.stringify({
            query,
            search_depth: 'basic',        // ← 1 credit. Never advanced.
            max_results: Math.min(maxResults, 20),
            include_answer: false,
            include_raw_content: false,
            ...(includeDomains.length ? { include_domains: includeDomains } : {})
          }),
          signal: controller.signal
        });
        clearTimeout(timeout);

        if (response.status === 429 && attempt < MAX_RETRIES) {
          const retryAfter = Number(response.headers.get('Retry-After')) || 2;
          await new Promise(r => setTimeout(r, retryAfter * 1000));
          continue;
        }

        if (!response.ok) {
          // Failed HTTP call: Tavily does not bill failed requests,
          // so we do NOT charge the ledger.
          this.events.push({
            phase, query, status: `http_${response.status}`,
            credits: 0, at: new Date().toISOString()
          });
          return { ok: false, refused: false, results: [], creditsUsed: 0 };
        }

        const data = await response.json();
        const results = Array.isArray(data.results) ? data.results : [];

        // Charge ONLY on a successful, billed call.
        this.spent += cost;
        this.events.push({
          phase, query, status: 'completed',
          resultCount: results.length,
          credits: cost, at: new Date().toISOString()
        });

        console.log(`[SearchBudget] ${phase}: ${this.spent}/${this.maxCredits} credits`, { query });
        return { ok: true, refused: false, results, creditsUsed: cost };

      } catch (err) {
        clearTimeout(timeout);
        if (attempt >= MAX_RETRIES) {
          this.events.push({
            phase, query, status: 'network_error',
            credits: 0, error: err.message, at: new Date().toISOString()
          });
          return { ok: false, refused: false, results: [], creditsUsed: 0 };
        }
        await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
    return { ok: false, refused: false, results: [], creditsUsed: 0 };
  }

  /** Persisted into SearchJob so your admin dashboard shows exact spend. */
  toJSON() {
    return {
      jobId: this.jobId,
      maxCredits: this.maxCredits,
      creditsSpent: this.spent,
      creditsRemaining: this.remaining(),
      searchesExecuted: this.events.filter(e => e.status === 'completed').length,
      searchesRefused: this.events.filter(e => e.status === 'refused_budget').length,
      events: this.events
    };
  }
}

module.exports = SearchBudget;
