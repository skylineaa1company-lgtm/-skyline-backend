// SearchBudget.js
// v5 — ceiling 280. Adds client_hunt phase for key_clients.
// Field swap is credit-neutral: service_lines comes from existing payloads,
// key_clients reuses pages already fetched, profile_url reuses the DM hunt.
'use strict';

const TAVILY_SEARCH_ENDPOINT = 'https://api.tavily.com/search';
const REQUEST_TIMEOUT_MS = 20000;
const MAX_RETRIES = 1;
const CREDIT_COST = { basic: 1, advanced: 2 };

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
    this.events = [];
    this.phaseSpend = {};
    VALID_PHASES.forEach(p => { this.phaseSpend[p] = 0; });
  }

  remaining() {
    return Math.max(0, this.maxCredits - this.spent);
  }

  canAfford(cost = 1) {
    return this.spent + cost <= this.maxCredits;
  }

  canAffordInPhase(phase, cost = 1) {
    if (!this.canAfford(cost)) return false;
    const cap = PHASE_SOFT_CAPS[phase];
    if (cap === undefined) return true;
    return (this.phaseSpend[phase] || 0) + cost <= cap;
  }

  async runSearch({ query, phase, includeDomains = [], maxResults = 10 }) {
    if (!VALID_PHASES.includes(phase)) {
      throw new Error(`Invalid search phase: ${phase}. Valid: ${VALID_PHASES.join(', ')}`);
    }

    const cost = CREDIT_COST.basic;

    if (!this.canAfford(cost)) {
      console.warn(`[SearchBudget] REFUSED (${phase}) — hard ceiling`, {
        jobId: this.jobId, spent: this.spent, max: this.maxCredits, query
      });
      this.events.push({ phase, query, status: 'refused_budget', credits: 0, at: new Date().toISOString() });
      return { ok: false, refused: true, results: [], creditsUsed: 0 };
    }

    if (!this.canAffordInPhase(phase, cost)) {
      console.warn(`[SearchBudget] REFUSED (${phase}) — phase cap`, {
        jobId: this.jobId, phaseSpent: this.phaseSpend[phase], cap: PHASE_SOFT_CAPS[phase], query
      });
      this.events.push({ phase, query, status: 'refused_phase_cap', credits: 0, at: new Date().toISOString() });
      return { ok: false, refused: true, results: [], creditsUsed: 0 };
    }

    const apiKey = process.env.TAVILY_API_KEY;
    if (!apiKey) {
      console.error('[SearchBudget] TAVILY_API_KEY missing');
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
            search_depth: 'basic',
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
          this.events.push({
            phase, query, status: `http_${response.status}`, credits: 0, at: new Date().toISOString()
          });
          return { ok: false, refused: false, results: [], creditsUsed: 0 };
        }

        const data = await response.json();
        const results = Array.isArray(data.results) ? data.results : [];

        this.spent += cost;
        this.phaseSpend[phase] = (this.phaseSpend[phase] || 0) + cost;
        this.events.push({
          phase, query, status: 'completed',
          resultCount: results.length, credits: cost, at: new Date().toISOString()
        });

        console.log(`[SearchBudget] ${phase}: ${this.spent}/${this.maxCredits} credits`, { query });
        return { ok: true, refused: false, results, creditsUsed: cost };

      } catch (err) {
        clearTimeout(timeout);
        if (attempt >= MAX_RETRIES) {
          this.events.push({
            phase, query, status: 'network_error', credits: 0,
            error: err.message, at: new Date().toISOString()
          });
          return { ok: false, refused: false, results: [], creditsUsed: 0 };
        }
        await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
      }
    }

    return { ok: false, refused: false, results: [], creditsUsed: 0 };
  }

  toJSON() {
    return {
      jobId: this.jobId,
      maxCredits: this.maxCredits,
      creditsSpent: this.spent,
      creditsRemaining: this.remaining(),
      phaseSpend: this.phaseSpend,
      phaseCaps: PHASE_SOFT_CAPS,
      searchesExecuted: this.events.filter(e => e.status === 'completed').length,
      searchesRefused: this.events.filter(e => e.status.startsWith('refused')).length,
      events: this.events
    };
  }
}

module.exports = SearchBudget;
