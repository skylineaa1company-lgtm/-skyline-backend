// GrowthSignalHunter.js
// v4 — Cascade ladder for field 9 (growth_signal).
// Runs ONLY on candidates that already passed identity + contact + DM gates.
// Returns { signal_type, summary, evidence_quote, source_url, signal_date }.
'use strict';

const SIGNAL_TYPES = ['hiring', 'funding', 'expansion', 'launch', 'client_win'];

const HIRING_PATTERNS = [
  /\b(\d+)\s+(open|new|active)\s+(roles?|positions?|jobs?|vacancies?)\b/i,
  /\bwe(?:\s+are|['’]re)\s+(hiring|recruiting|growing|expanding)\s+(our\s+)?team\b/i,
  /\bjoin\s+(our|the)\s+team\b/i,
  /\bcareers?\s*at\b/i,
  /\bnow\s+hiring\b/i,
  /\bwe(?:\s+are|['’]re)\s+looking\s+for\b/i
];

const FUNDING_PATTERNS = [
  /\b(series\s+[a-z]|seed|pre-seed|round|raised|funding|investment)\b.*?\$[\d,.]+\s*(m|k|million|billion)?/i,
  /\braised\s+\$[\d,.]+\s*(m|k|million|billion)?/i,
  /\bsecures?\s+\$[\d,.]+/i,
  /\bfunding\s+(round|announcement)/i
];

const EXPANSION_PATTERNS = [
  /\b(open(ed|ing)|launched|established)\s+(a\s+)?(new\s+)?(office|location|branch|studio|warehouse|facility|headquarters|hq)\b/i,
  /\bexpand(ed|ing)\s+(into|to)\b/i,
  /\bmoved\s+(to|into)\s+(new|larger|bigger)\b/i,
  /\bnew\s+(office|location|branch|studio)\s+in\b/i
];

const LAUNCH_PATTERNS = [
  /\b(launch(ed|ing)|released|introduced|unveiled)\s+(a\s+)?(new\s+)?(product|service|collection|line|platform|app|feature|campaign)\b/i,
  /\bnew\s+(product|service|collection|line|platform)\s+(launch|release)/i
];

const CLIENT_WIN_PATTERNS = [
  /\b(appointed|selected|chosen|won|secured|partnered\s+with|signed)\s+(by\s+)?[A-Z][\w\s&.,-]{2,40}(as|for|to)\b/i,
  /\b(new|major|key)\s+client\b/i,
  /\bcase\s+study:\s+[A-Z]/i,
  /\bworked\s+with\s+[A-Z][\w\s&]{2,30}\b/i
];

const DATE_PATTERNS = [
  /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s+\d{4}\b/i,
  /\b\d{1,2}\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4}\b/i,
  /\b\d{4}-\d{2}-\d{2}\b/,
  /\b(Q[1-4])\s+\d{4}\b/i,
  /\b(?:in|during)\s+\d{4}\b/i
];

function extractDate(text) {
  for (const pattern of DATE_PATTERNS) {
    const match = text.match(pattern);
    if (match) return match[0].trim();
  }
  return null;
}

function detectSignalType(text) {
  const lower = text.toLowerCase();
  if (HIRING_PATTERNS.some(p => p.test(lower))) return 'hiring';
  if (FUNDING_PATTERNS.some(p => p.test(lower))) return 'funding';
  if (EXPANSION_PATTERNS.some(p => p.test(lower))) return 'expansion';
  if (LAUNCH_PATTERNS.some(p => p.test(lower))) return 'launch';
  if (CLIENT_WIN_PATTERNS.some(p => p.test(lower))) return 'client_win';
  return null;
}

function extractEvidenceQuote(text, signalType) {
  const sentences = text.split(/[.!?\n]+/).map(s => s.trim()).filter(s => s.length > 20 && s.length < 300);
  const patterns = {
    hiring: HIRING_PATTERNS,
    funding: FUNDING_PATTERNS,
    expansion: EXPANSION_PATTERNS,
    launch: LAUNCH_PATTERNS,
    client_win: CLIENT_WIN_PATTERNS
  };
  const typePatterns = patterns[signalType] || [];
  for (const sentence of sentences) {
    if (typePatterns.some(p => p.test(sentence))) {
      return sentence.slice(0, 250);
    }
  }
  return sentences[0]?.slice(0, 250) || null;
}

class GrowthSignalHunter {
  /**
   * Hunt for a growth signal on a single candidate.
   * @param {object} dossier - research dossier with company_name, domain, business_type
   * @param {object} budget - SearchBudget instance
   * @returns {object} { signal_type, summary, evidence_quote, source_url, signal_date, searches_used } or null
   */
  static fromEvidence(dossier, evidenceStore) {
    const context = evidenceStore?.context(dossier);
    if (!context) return null;
    const documents = [
      ...(context.pages || []).map(p => ({ url: p.url, text: p.text })),
      ...(context.snippets || []).map(s => ({ url: s.url, text: s.text }))
    ];
    for (const doc of documents) {
      if (!doc.url || !doc.text) continue;
      const signalType = detectSignalType(doc.text);
      if (!signalType) continue;
      const evidenceQuote = extractEvidenceQuote(doc.text, signalType);
      if (!evidenceQuote) continue;
      // Dates must occur in/near the signal sentence, never a footer copyright.
      const signalDate = extractDate(evidenceQuote);
      return {
        signal_type: signalType,
        summary: evidenceQuote,
        evidence_quote: evidenceQuote,
        source_url: doc.url,
        signal_date: signalDate,
        freshness: signalDate || (signalType === 'hiring' ? 'current_page' : 'date_not_stated'),
        searches_used: 0
      };
    }
    return null;
  }

  static async hunt(dossier, budget, evidenceStore = null) {
    const existing = GrowthSignalHunter.fromEvidence(dossier, evidenceStore);
    if (existing) return existing;
    const name = dossier.company_name;
    const domain = dossier.domain;
    const isProduct = ['product_brand', 'retailer', 'manufacturer'].includes(dossier.business_type);

    if (!name || !domain || !budget.canAfford(1)) return null;

    // Two-rung cascade: own-site first (cheapest, most authoritative), then press.
    const ladder = isProduct
      ? [
          { q: `site:${domain} careers OR hiring OR "join our team" OR "open positions"`, dom: [domain] },
          { q: `"${name}" funding OR raised OR "series " OR "new office" OR launched OR "appointed by" OR "new client"`, dom: [] }
        ]
      : [
          { q: `site:${domain} careers OR hiring OR "join our team" OR "open roles" OR news OR press`, dom: [domain] },
          { q: `"${name}" funding OR raised OR "new office" OR expanded OR launched OR "appointed by" OR "won contract"`, dom: [] }
        ];

    let searchesUsed = 0;

    for (const step of ladder) {
      if (!budget.canAfford(1)) break;

      const resp = await budget.runSearch({
        query: step.q,
        phase: 'growth_signal',
        includeDomains: step.dom,
        maxResults: 6
      });

      if (resp.refused) break;
      if (!resp.ok) continue;
      if (!resp.cached) searchesUsed++;

      for (const result of resp.results || []) {
        const blob = [result.title, result.content].filter(Boolean).join(' ');
        const signalType = detectSignalType(blob);

        if (signalType) {
          const evidenceQuote = extractEvidenceQuote(blob, signalType);
          const signalDate = extractDate(blob);

          return {
            signal_type: signalType,
            summary: evidenceQuote || `${signalType} signal detected`,
            evidence_quote: evidenceQuote,
            source_url: result.url || null,
            signal_date: signalDate,
            searches_used: searchesUsed
          };
        }
      }
    }

    return { signal_type: null, summary: null, evidence_quote: null, source_url: null, signal_date: null, searches_used: searchesUsed };
  }

  /**
   * Batch-hunt growth signals for an array of dossiers.
   * Only runs on candidates that already have identity + contact + DM verified.
   */
  static async huntBatch(dossiers, budget, concurrency = 3) {
    const results = new Map();
    let index = 0;

    async function worker() {
      while (index < dossiers.length) {
        const i = index++;
        const d = dossiers[i];
        try {
          const signal = await GrowthSignalHunter.hunt(d, budget);
          results.set(d.candidate_id, signal);
        } catch (err) {
          console.warn('[GrowthSignalHunter] hunt failed:', d.company_name, err.message);
          results.set(d.candidate_id, null);
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, dossiers.length) }, worker));
    return results;
  }
}

module.exports = GrowthSignalHunter;
