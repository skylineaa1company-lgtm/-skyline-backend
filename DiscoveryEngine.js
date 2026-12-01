// DiscoveryEngine.js
// ✅ v5: Targets 60+ candidates with zero-tolerance junk filtering.
'use strict';

const crypto = require('crypto');
const CONCURRENT_LIMIT = 3;

const NON_COMPANY_DOMAINS = new Set([
  'google.com','youtube.com','facebook.com','instagram.com','twitter.com','x.com',
  'tiktok.com','wikipedia.org','reddit.com','quora.com','pinterest.com','linkedin.com',
  'crunchbase.com','zoominfo.com','glassdoor.com','indeed.com','yelp.com',
  'yellowpages.com','clutch.co','goodfirms.co','designrush.com','upcity.com',
  'sortlist.com','themanifest.com','medium.com','blogspot.com','tavily.com',
  'builtin.com','forbes.com','entrepreneur.com','inc.com','hubspot.com'
]);

const NON_COMPANY_PATH_PATTERNS = [
  /\/events?(\/|$)/i,/\/webinars?(\/|$)/i,/\/news(\/|$)/i,/\/articles?(\/|$)/i,
  /\/blog(\/|$)/i,/\/press(-|_)?releases?(\/|$)/i,/\/careers?(\/|$)/i,/\/jobs?(\/|$)/i,
  /\/directory(\/|$)/i,/\/listings?(\/|$)/i,/\/search(\/|$)/i,/\/tag\//i,/\/category\//i,
  /\/guide(\/|$)/i,/\/how-to(\/|$)/i,/\/tips(\/|$)/i,/\/resources?(\/|$)/i,/\/learn(\/|$)/i
];

const JUNK_TITLE_PATTERNS = [
  /\bhow to\b/i,/\bguides?\b/i,/\btips?\b/i,/\bvs\.?\b/i,/\bversus\b/i,
  /\bwhat is\b/i,/\bwhy you should\b/i,/\d+\s+ways\b/i,/\d+\s+reasons\b/i,
  /\bjoin (a |the )?group\b/i,/\bthinking of joining\b/i,/\btax obligations?\b/i,
  /\blist of\b/i,/\blimits?\s+of\b/i,/\binformation about\b/i,
  /\bbest\s+\d+\b/i,/\btop\s+\d+\b/i,/\d+\s+best\b/i,/\d+\s+top\b/i,
  /^(marketing|digital|seo|advertising|branding|creative|design|web)\s+(agency|agencies|firm|firms|services?)\s+(in|for)\b/i,
  /^homepage$/i,/^home page$/i,/^welcome$/i
];

function normalizeUrl(url) {
  try {
    const p = new URL(url); p.protocol = 'https:';
    p.hostname = p.hostname.toLowerCase().replace(/^www\./,'');
    p.search = ''; p.hash = '';
    return `${p.origin}${p.pathname.replace(/\/+$/,'')}`;
  } catch { return null; }
}

function normalizeDomain(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./,''); } catch { return null; }
}

function extractCandidate(result, query, queryId) {
  const url = result?.url;
  if (!url) return null;
  const domain = normalizeDomain(url);
  if (!domain || NON_COMPANY_DOMAINS.has(domain)) return null;
  try {
    const pathname = new URL(url).pathname || '/';
    if (NON_COMPANY_PATH_PATTERNS.some(p => p.test(pathname))) return null;
  } catch { return null; }

  const title = String(result?.title || '').trim();
  if (!title || title.length < 3 || title.length > 80) return null;
  if (JUNK_TITLE_PATTERNS.some(p => p.test(title))) return null;

  const companyName = title.split(/ - | \| | – | — /)[0].trim();
  if (!companyName || companyName.length < 3 || companyName.split(/\s+/).length > 6) return null;
  if (JUNK_TITLE_PATTERNS.some(p => p.test(companyName))) return null;

  const normalizedUrl = normalizeUrl(url);
  if (!normalizedUrl) return null;

  return {
    candidate_id: `cand_${crypto.randomUUID()}`,
    company_name: companyName, website: `https://${domain}`, domain,
    normalized_url: normalizedUrl, source_url: url,
    source_snippet: result?.content || '',
    source_type: query.expected_source_type || 'company_website',
    search_query_id: queryId,
    discovery_score: typeof result.score === 'number' ? result.score : 0.5,
    status: 'candidate', discovered_at: new Date().toISOString()
  };
}

class DiscoveryEngine {
  static async discover(job, dependencies = {}) {
    const { searchJobRepository, budget } = dependencies;
    if (!searchJobRepository) throw new Error('searchJobRepository is required.');
    if (!budget?.runSearch) throw new Error('SearchBudget instance is required.');

    const plan = job?.searchPlan;
    if (!plan || !Array.isArray(plan.queries) || plan.queries.length === 0) {
      return { status: 'failed', code: 'INVALID_SEARCH_PLAN', message: 'No valid search plan.' };
    }

    const maxCandidates = Math.min(plan.max_candidates || 60, 60);
    const candidatesByDomain = new Map();
    const candidatesByUrl = new Map();
    const queryEvents = [];
    let searchesUsed = 0, failedSearches = 0, totalRaw = 0, duplicates = 0, rejected = 0;

    for (let i = 0; i < plan.queries.length; i += CONCURRENT_LIMIT) {
      if (candidatesByDomain.size >= maxCandidates) break;
      const batch = plan.queries.slice(i, i + CONCURRENT_LIMIT);
      const responses = await Promise.all(batch.map(q =>
        budget.runSearch({ query: q.query, phase: 'discovery', maxResults: q.max_results || 10 })
      ));

      for (let b = 0; b < responses.length; b++) {
        const q = batch[b], resp = responses[b];
        if (resp.ok) searchesUsed++; else failedSearches++;
        queryEvents.push({ query_id: q.query_id, query: q.query, status: resp.ok ? 'completed' : (resp.refused ? 'refused_budget' : 'failed'), result_count: resp.results?.length || 0, created_at: new Date().toISOString() });
        if (!resp.ok) continue;
        totalRaw += resp.results.length;

        for (const r of resp.results) {
          if (candidatesByDomain.size >= maxCandidates) break;
          const c = extractCandidate(r, q, q.query_id);
          if (!c) { rejected++; continue; }
          if (candidatesByUrl.has(c.normalized_url) || candidatesByDomain.has(c.domain)) { duplicates++; continue; }
          candidatesByUrl.set(c.normalized_url, c);
          candidatesByDomain.set(c.domain, c);
        }
      }
    }

    const pool = Array.from(candidatesByDomain.values()).sort((a,b) => b.discovery_score - a.discovery_score).slice(0, maxCandidates);
    const discoveryResult = {
      jobId: job.jobId, status: pool.length > 0 ? 'discovery_complete' : 'no_candidates',
      candidate_pool: { total_raw_results: totalRaw, unique_candidates: pool.length, duplicate_results_removed: duplicates, invalid_results_rejected: rejected, candidates: pool },
      search_usage: { searches_used: searchesUsed, failed_searches: failedSearches, queries_planned: plan.queries.length, credits_spent_so_far: budget.spent },
      query_events: queryEvents, updatedAt: new Date().toISOString()
    };

    console.log('[DiscoveryEngine] Result:', { jobId: job.jobId, candidates: pool.length, rejected, credits: budget.spent });
    await searchJobRepository.updateDiscoveryResult(job.jobId, { discoveryResult, searchBudget: budget.toJSON() });
    return { status: discoveryResult.status, code: pool.length > 0 ? 'CANDIDATE_POOL_READY' : 'NO_CANDIDATES_FOUND', candidate_count: pool.length, candidateCount: pool.length, search_usage: discoveryResult.search_usage };
  }
}
module.exports = DiscoveryEngine;
