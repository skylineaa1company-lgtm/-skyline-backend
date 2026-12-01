// DiscoveryEngine.js
// Layer 3 of the Intelligence Pipeline: executes the 10-query plan
// through the SearchBudget ledger and builds a 40-candidate wide net.
// ✅ v11: Hardened title/content filtering to reject articles, lists, guides.

'use strict';

const crypto = require('crypto');

const CONCURRENT_LIMIT = 3;

const NON_COMPANY_DOMAINS = new Set([
  'google.com', 'youtube.com', 'facebook.com', 'instagram.com',
  'twitter.com', 'x.com', 'tiktok.com', 'wikipedia.org',
  'reddit.com', 'quora.com', 'pinterest.com', 'linkedin.com',
  'crunchbase.com', 'zoominfo.com', 'glassdoor.com', 'indeed.com',
  'yelp.com', 'yellowpages.com', 'clutch.co', 'goodfirms.co',
  'designrush.com', 'upcity.com', 'sortlist.com', 'themanifest.com',
  'medium.com', 'blogspot.com', 'tavily.com', 'builtin.com',
  'forbes.com', 'entrepreneur.com', 'inc.com', 'hubspot.com',
  'shopify.com', 'wordpress.com', 'wix.com', 'squarespace.com'
]);

const NON_COMPANY_DOMAIN_PATTERNS = [
  /\.gov$/, /\.gov\.[a-z]{2,}$/, /\.edu$/,
  /news\./, /blog\./, /forum\./, /wiki\./
];

const NON_COMPANY_PATH_PATTERNS = [
  /\/events?(\/|$)/i, /\/webinars?(\/|$)/i, /\/news(\/|$)/i,
  /\/articles?(\/|$)/i, /\/blog(\/|$)/i,
  /\/press(-|_)?releases?(\/|$)/i,
  /\/contact(\/|$)/i, /\/about(\/|$)/i,
  /\/careers?(\/|$)/i, /\/jobs?(\/|$)/i,
  /\/directory(\/|$)/i, /\/listings?(\/|$)/i,
  /\/search(\/|$)/i, /\/tag\//i, /\/category\//i,
  /\/guide(\/|$)/i, /\/how-to(\/|$)/i, /\/tips(\/|$)/i,
  /\/resources?(\/|$)/i, /\/learn(\/|$)/i
];

// ✅ v11: Title patterns that indicate NON-company content
const NON_COMPANY_TITLE_PATTERNS = [
  /\bevents?\b/i, /\bwebinars?\b/i, /\bnews\b/i,
  /\barticles?\b/i, /\bblog\b/i, /\bpress releases?\b/i,
  /\bcontact\b/i, /\babout us\b/i, /\bcareers?\b/i,
  /\bjobs?\b/i, /\bdirectory\b/i, /\blistings?\b/i,
  /\boverview\b/i, /\bsearch results?\b/i,
  /^(19|20)\d{2}$/,
  /\bbest\s+\d+\b/i, /\btop\s+\d+\b/i,
  /\b\d+\s+best\b/i, /\b\d+\s+top\b/i,
  // ✅ v11: Article/guide/list patterns
  /\bhow to\b/i, /\bguide\b/i, /\btips?\b/i,
  /\bvs\.?\b/i, /\bversus\b/i,
  /\bwhat is\b/i, /\bwhy you should\b/i,
  /\b\d+ ways\b/i, /\b\d+ reasons\b/i,
  /\bjoin (a |the )?group\b/i,
  /\bthinking of joining\b/i,
  /\btax obligations?\b/i,
  /\bfreelanc(er|ing)\s+(in|for|at)\b/i,
  /\bagency vs\b/i, /\bconsultant vs\b/i,
  /\blist of\b/i, /\blists?\s+of\b/i,
  /\binformation about\b/i,
  /\bassociation\s+(members?|info)/i,
  /\bcontractors?\s+(operating|in|association)/i,
  /\brecruitment agency for\b/i,
  /\bmarketing strategy consulting services\b/i,
  /\bdigital marketing agency.*can grow\b/i,
  /\bseo agencies?\s+in\b/i,
  /\bbecome a freelance\b/i
];

function createCandidateId() {
  return `cand_${crypto.randomUUID()}`;
}

function normalizeUrl(url) {
  try {
    const parsed = new URL(url);
    parsed.protocol = 'https:';
    parsed.hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
    parsed.search = '';
    parsed.hash = '';
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${pathname}`;
  } catch {
    return null;
  }
}

function normalizeDomain(url) {
  try {
    const parsed = new URL(url);
    return parsed.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

function isNonCompanyDomain(domain) {
  if (NON_COMPANY_DOMAINS.has(domain)) return true;
  return NON_COMPANY_DOMAIN_PATTERNS.some(p => p.test(domain));
}

function isNonCompanyUrl(url) {
  const domain = normalizeDomain(url);
  if (!domain) return true;
  if (isNonCompanyDomain(domain)) return true;
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname || '/';
    return NON_COMPANY_PATH_PATTERNS.some(p => p.test(pathname));
  } catch {
    return true;
  }
}

/**
 * ✅ v11: Hardened title check — rejects articles, guides, lists, associations.
 */
function isGenericOrNonCompanyTitle(title) {
  const t = String(title || '').toLowerCase().trim();
  if (!t || t.length < 3) return true;
  if (t.length > 80) return true; // Article titles are typically long
  return NON_COMPANY_TITLE_PATTERNS.some(p => p.test(t));
}

function cleanCompanyName(title, domain) {
  const separators = [' - ', ' | ', ' – ', ' — '];
  let name = title || '';

  for (const separator of separators) {
    if (name.includes(separator)) {
      name = name.split(separator)[0];
      break;
    }
  }

  name = name
    .replace(/\|.*$/, '')
    .replace(/-.*$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!name || name.length < 3) {
    const domainParts = domain.split('.');
    name = domainParts[0]
      .replace(/[-_]/g, ' ')
      .replace(/\b\w/g, c => c.toUpperCase());
  }

  return name;
}

function extractCandidate(result, query, queryId) {
  const url = result?.url;
  if (!url || isNonCompanyUrl(url)) return null;

  const title = result?.title || '';
  if (isGenericOrNonCompanyTitle(title)) return null;

  const domain = normalizeDomain(url);
  const normalizedUrl = normalizeUrl(url);
  if (!domain || !normalizedUrl) return null;

  const companyName = cleanCompanyName(title, domain);
  if (!companyName || companyName.length < 3 || isGenericOrNonCompanyTitle(companyName)) {
    return null;
  }

  // ✅ v11: Final sanity check — reject if name looks like a sentence
  if (companyName.split(/\s+/).length > 6) return null;

  return {
    candidate_id: createCandidateId(),
    company_name: companyName,
    website: `https://${domain}`,
    domain,
    normalized_url: normalizedUrl,
    source_url: url,
    source_snippet: result?.content || '',
    source_type: query.expected_source_type || 'company_website',
    search_query_id: queryId,
    discovery_score: typeof result.score === 'number' ? result.score : 0.5,
    status: 'candidate',
    discovered_at: new Date().toISOString()
  };
}

function validateSearchPlan(plan) {
  if (!plan || !Array.isArray(plan.queries) || plan.queries.length === 0) {
    return { isValid: false, error: 'No valid search plan or queries found.' };
  }
  if (!plan.max_candidates || plan.max_candidates < 1) {
    return { isValid: false, error: 'max_candidates must be greater than zero.' };
  }
  return { isValid: true, error: null };
}

class DiscoveryEngine {
  static async discover(job, dependencies = {}) {
    const { searchJobRepository, budget } = dependencies;

    if (!searchJobRepository) throw new Error('searchJobRepository is required.');
    if (!budget || typeof budget.runSearch !== 'function') {
      throw new Error('SearchBudget instance is required (v2 pipeline).');
    }

    const plan = job?.searchPlan;
    const planValidation = validateSearchPlan(plan);

    if (!planValidation.isValid) {
      return { status: 'failed', code: 'INVALID_SEARCH_PLAN', message: planValidation.error };
    }

    const maxCandidates = Math.min(plan.max_candidates || 40, 40);
    const candidatesByDomain = new Map();
    const candidatesByUrl = new Map();
    const queryEvents = [];

    let searchesUsed = 0;
    let failedSearches = 0;
    let totalRawResults = 0;
    let duplicateResultsRemoved = 0;
    let invalidResultsRejected = 0;

    const queries = plan.queries;

    for (let index = 0; index < queries.length; index += CONCURRENT_LIMIT) {
      if (candidatesByDomain.size >= maxCandidates) break;

      const batch = queries.slice(index, index + CONCURRENT_LIMIT);

      const responses = await Promise.all(
        batch.map(query =>
          budget.runSearch({
            query: query.query,
            phase: 'discovery',
            maxResults: query.max_results || 10
          })
        )
      );

      for (let batchIndex = 0; batchIndex < responses.length; batchIndex++) {
        const query = batch[batchIndex];
        const response = responses[batchIndex];

        if (response.ok) searchesUsed++;

        if (!response.ok) {
          failedSearches++;
          queryEvents.push({
            query_id: query.query_id, query: query.query,
            status: response.refused ? 'refused_budget' : 'failed',
            result_count: 0, created_at: new Date().toISOString()
          });
          continue;
        }

        totalRawResults += response.results.length;

        queryEvents.push({
          query_id: query.query_id, query: query.query,
          status: 'completed', result_count: response.results.length,
          created_at: new Date().toISOString()
        });

        for (const result of response.results) {
          if (candidatesByDomain.size >= maxCandidates) break;

          const candidate = extractCandidate(result, query, query.query_id);

          if (!candidate) {
            invalidResultsRejected++;
            continue;
          }

          if (
            candidatesByUrl.has(candidate.normalized_url) ||
            candidatesByDomain.has(candidate.domain)
          ) {
            duplicateResultsRemoved++;
            continue;
          }

          candidatesByUrl.set(candidate.normalized_url, candidate);
          candidatesByDomain.set(candidate.domain, candidate);
        }
      }
    }

    const candidatePool = Array.from(candidatesByDomain.values())
      .sort((a, b) => b.discovery_score - a.discovery_score)
      .slice(0, maxCandidates);

    const discoveryResult = {
      jobId: job.jobId,
      status: candidatePool.length > 0 ? 'discovery_complete' : 'no_candidates',
      candidate_pool: {
        total_raw_results: totalRawResults,
        unique_candidates: candidatePool.length,
        duplicate_results_removed: duplicateResultsRemoved,
        invalid_results_rejected: invalidResultsRejected,
        candidates: candidatePool
      },
      search_usage: {
        searches_used: searchesUsed,
        failed_searches: failedSearches,
        queries_planned: queries.length,
        credits_spent_so_far: budget.spent
      },
      query_events: queryEvents,
      updatedAt: new Date().toISOString()
    };

    console.log('[DiscoveryEngine] Saving discovery result', {
      jobId: job.jobId,
      candidateCount: candidatePool.length,
      invalidRejected: invalidResultsRejected,
      creditsSpent: budget.spent
    });

    const updateResult = await searchJobRepository.updateDiscoveryResult(
      job.jobId,
      { discoveryResult, searchBudget: budget.toJSON() }
    );

    if (!updateResult) {
      return { status: 'failed', code: 'DISCOVERY_SAVE_FAILED', message: 'Discovery completed but the result could not be saved.' };
    }

    return {
      status: discoveryResult.status,
      code: candidatePool.length > 0 ? 'CANDIDATE_POOL_READY' : 'NO_CANDIDATES_FOUND',
      candidate_count: candidatePool.length,
      candidateCount: candidatePool.length,
      search_usage: discoveryResult.search_usage
    };
  }
}

module.exports = DiscoveryEngine;
