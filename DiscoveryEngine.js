/**
 * DiscoveryEngine.js
 * Layer 4: Executes the search plan and builds a candidate pool.
 */

const crypto = require('crypto');

const TAVILY_API_KEY = process.env.TAVILY_API_KEY;
const TAVILY_ENDPOINT = 'https://api.tavily.com/search';

const CONCURRENT_LIMIT = 3;
const REQUEST_TIMEOUT_MS = 20000;
const MAX_RETRIES = 1;

const NON_COMPANY_DOMAINS = new Set([
  'google.com',
  'youtube.com',
  'facebook.com',
  'instagram.com',
  'twitter.com',
  'x.com',
  'tiktok.com',
  'wikipedia.org',
  'reddit.com',
  'quora.com',
  'pinterest.com'
]);

const NON_COMPANY_DOMAIN_PATTERNS = [
  /\.gov$/,
  /\.gov\.[a-z]{2,}$/,
  /\.edu$/,
  /\.org$/
];

const NON_COMPANY_PATH_PATTERNS = [
  /\/events?(\/|$)/i,
  /\/event\//i,
  /\/webinars?(\/|$)/i,
  /\/webinar\//i,
  /\/news(\/|$)/i,
  /\/news\//i,
  /\/articles?(\/|$)/i,
  /\/article\//i,
  /\/blog(\/|$)/i,
  /\/blog\//i,
  /\/press(-|_)?releases?(\/|$)/i,
  /\/contact(\/|$)/i,
  /\/about(\/|$)/i,
  /\/careers?(\/|$)/i,
  /\/jobs?(\/|$)/i,
  /\/directory(\/|$)/i,
  /\/listings?(\/|$)/i,
  /\/search(\/|$)/i,
  /\/tag\//i,
  /\/category\//i
];

const NON_COMPANY_TITLE_PATTERNS = [
  /\bevents?\b/i,
  /\bwebinars?\b/i,
  /\bnews\b/i,
  /\barticles?\b/i,
  /\bblog\b/i,
  /\bpress releases?\b/i,
  /\bcontact\b/i,
  /\babout us\b/i,
  /\bcareers?\b/i,
  /\bjobs?\b/i,
  /\bdirectory\b/i,
  /\blistings?\b/i,
  /\boverview\b/i,
  /\bsearch results?\b/i,
  /^(19|20)\d{2}$/
];

function createCandidateId() {
  return `cand_${crypto.randomUUID()}`;
}

function normalizeUrl(url) {
  try {
    const parsed = new URL(url);

    parsed.protocol = 'https:';
    parsed.hostname = parsed.hostname
      .toLowerCase()
      .replace(/^www\./, '');
    parsed.search = '';
    parsed.hash = '';

    const pathname = parsed.pathname.replace(
      /\/+$/,
      ''
    );

    return `${parsed.origin}${pathname}`;
  } catch {
    return null;
  }
}

function normalizeDomain(url) {
  try {
    const parsed = new URL(url);

    return parsed.hostname
      .toLowerCase()
      .replace(/^www\./, '');
  } catch {
    return null;
  }
}

function isNonCompanyDomain(domain) {
  if (NON_COMPANY_DOMAINS.has(domain)) {
    return true;
  }

  return NON_COMPANY_DOMAIN_PATTERNS.some(
    pattern => pattern.test(domain)
  );
}

function isNonCompanyUrl(url) {
  const domain = normalizeDomain(url);

  if (!domain) {
    return true;
  }

  if (isNonCompanyDomain(domain)) {
    return true;
  }

  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname || '/';

    return NON_COMPANY_PATH_PATTERNS.some(
      pattern => pattern.test(pathname)
    );
  } catch {
    return true;
  }
}

function isGenericOrNonCompanyTitle(title) {
  const normalizedTitle = String(title || '')
    .toLowerCase()
    .trim();

  if (!normalizedTitle) {
    return true;
  }

  if (normalizedTitle.length < 3) {
    return true;
  }

  return NON_COMPANY_TITLE_PATTERNS.some(
    pattern => pattern.test(normalizedTitle)
  );
}

function isValidCompanyUrl(url) {
  return !isNonCompanyUrl(url);
}

function cleanCompanyName(title, domain) {
  const separators = [
    ' - ',
    ' | ',
    ' – ',
    ' — '
  ];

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
      .replace(
        /\b\w/g,
        character => character.toUpperCase()
      );
  }

  return name;
}

function extractCandidate(
  result,
  query,
  queryId
) {
  const url = result?.url;

  if (!url || !isValidCompanyUrl(url)) {
    return null;
  }

  const title = result?.title || '';

  if (isGenericOrNonCompanyTitle(title)) {
    return null;
  }

  const domain = normalizeDomain(url);
  const normalizedUrl = normalizeUrl(url);

  if (!domain || !normalizedUrl) {
    return null;
  }

  const companyName = cleanCompanyName(
    title,
    domain
  );

  if (
    !companyName ||
    companyName.length < 3 ||
    isGenericOrNonCompanyTitle(companyName)
  ) {
    return null;
  }

  return {
    candidate_id: createCandidateId(),
    company_name: companyName,
    website: `https://${domain}`,
    domain,
    normalized_url: normalizedUrl,
    source_url: url,
    source_type:
      query.expected_source_type ||
      'company_website',
    search_query_id: queryId,
    discovery_score:
      typeof result.score === 'number'
        ? result.score
        : 0.5,
    status: 'candidate',
    discovered_at: new Date().toISOString()
  };
}

async function runTavilyQuery(queryObj) {
  const payload = {
    query: queryObj.query,
    max_results: Math.min(
      queryObj.max_results || 10,
      20
    ),
    search_depth: 'basic',
    include_answer: false,
    include_raw_content: false
  };

  for (
    let attempt = 0;
    attempt <= MAX_RETRIES;
    attempt++
  ) {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      REQUEST_TIMEOUT_MS
    );

    try {
      const response = await fetch(
        TAVILY_ENDPOINT,
        {
          method: 'POST',
          headers: {
            'Content-Type':
              'application/json',
            Authorization: `Bearer ${TAVILY_API_KEY}`
          },
          body: JSON.stringify(payload),
          signal: controller.signal
        }
      );

      clearTimeout(timeout);

      if (
        response.status === 429 &&
        attempt < MAX_RETRIES
      ) {
        const retryAfter =
          Number(
            response.headers.get('Retry-After')
          ) || 2;

        await new Promise(resolve =>
          setTimeout(
            resolve,
            retryAfter * 1000
          )
        );

        continue;
      }

      if (!response.ok) {
        throw new Error(
          `Tavily request failed with status ${response.status}`
        );
      }

      const data = await response.json();

      if (
        !data ||
        !Array.isArray(data.results)
      ) {
        throw new Error(
          'Tavily response does not contain a valid results array.'
        );
      }

      return {
        success: true,
        results: data.results,
        raw_result_count:
          data.results.length
      };
    } catch (error) {
      clearTimeout(timeout);

      const isRetryable =
        attempt < MAX_RETRIES &&
        (error.name === 'AbortError' ||
          error.message.includes(
            'status 429'
          ) ||
          error.message.includes(
            'status 5'
          ));

      if (!isRetryable) {
        return {
          success: false,
          error: error.message,
          results: [],
          raw_result_count: 0
        };
      }

      await new Promise(resolve =>
        setTimeout(
          resolve,
          1000 * (attempt + 1)
        )
      );
    }
  }

  return {
    success: false,
    error:
      'Tavily query failed after retries.',
    results: [],
    raw_result_count: 0
  };
}

function validateSearchPlan(plan) {
  if (
    !plan ||
    !Array.isArray(plan.queries) ||
    plan.queries.length === 0
  ) {
    return {
      isValid: false,
      error:
        'No valid search plan or queries found.'
    };
  }

  if (
    !plan.max_candidates ||
    plan.max_candidates < 1
  ) {
    return {
      isValid: false,
      error:
        'max_candidates must be greater than zero.'
    };
  }

  return {
    isValid: true,
    error: null
  };
}

class DiscoveryEngine {
  static async discover(
    job,
    dependencies = {}
  ) {
    const { searchJobRepository } =
      dependencies;

    if (!searchJobRepository) {
      throw new Error(
        'searchJobRepository is required.'
      );
    }

    const plan = job?.searchPlan;
    const planValidation =
      validateSearchPlan(plan);

    if (!planValidation.isValid) {
      return {
        status: 'failed',
        code: 'INVALID_SEARCH_PLAN',
        message: planValidation.error
      };
    }

    const candidatesByDomain = new Map();
    const candidatesByUrl = new Map();
    const queryEvents = [];

    let searchesUsed = 0;
    let failedSearches = 0;
    let totalRawResults = 0;
    let duplicateResultsRemoved = 0;
    let invalidResultsRejected = 0;

    const queries = plan.queries;

    for (
      let index = 0;
      index < queries.length;
      index += CONCURRENT_LIMIT
    ) {
      if (
        candidatesByDomain.size >=
        plan.max_candidates
      ) {
        break;
      }

      const batch = queries.slice(
        index,
        index + CONCURRENT_LIMIT
      );

      const responses = await Promise.all(
        batch.map(query => runTavilyQuery(query))
      );

      for (
        let batchIndex = 0;
        batchIndex < responses.length;
        batchIndex++
      ) {
        const query = batch[batchIndex];
        const response =
          responses[batchIndex];

        searchesUsed++;

        if (!response.success) {
          failedSearches++;

          queryEvents.push({
            query_id: query.query_id,
            query: query.query,
            status: 'failed',
            error: response.error,
            result_count: 0,
            created_at:
              new Date().toISOString()
          });

          continue;
        }

        totalRawResults +=
          response.raw_result_count;

        queryEvents.push({
          query_id: query.query_id,
          query: query.query,
          status: 'completed',
          result_count:
            response.raw_result_count,
          created_at:
            new Date().toISOString()
        });

        for (const result of response.results) {
          if (
            candidatesByDomain.size >=
            plan.max_candidates
          ) {
            break;
          }

          const candidate = extractCandidate(
            result,
            query,
            query.query_id
          );

          if (!candidate) {
            invalidResultsRejected++;
            continue;
          }

          if (
            candidatesByUrl.has(
              candidate.normalized_url
            )
          ) {
            duplicateResultsRemoved++;
            continue;
          }

          if (
            candidatesByDomain.has(
              candidate.domain
            )
          ) {
            duplicateResultsRemoved++;
            continue;
          }

          candidatesByUrl.set(
            candidate.normalized_url,
            candidate
          );

          candidatesByDomain.set(
            candidate.domain,
            candidate
          );
        }
      }
    }

    const candidatePool = Array.from(
      candidatesByDomain.values()
    )
      .sort(
        (a, b) =>
          b.discovery_score - a.discovery_score
      )
      .slice(0, plan.max_candidates);

    const discoveryResult = {
      jobId: job.jobId,
      status:
        candidatePool.length > 0
          ? 'discovery_complete'
          : 'no_candidates',
      candidate_pool: {
        total_raw_results: totalRawResults,
        unique_candidates:
          candidatePool.length,
        duplicate_results_removed:
          duplicateResultsRemoved,
        invalid_results_rejected:
          invalidResultsRejected,
        candidates: candidatePool
      },
      search_usage: {
        searches_used: searchesUsed,
        failed_searches: failedSearches,
        queries_planned: queries.length
      },
      query_events: queryEvents,
      updatedAt: new Date().toISOString()
    };

    console.log(
      '[DiscoveryEngine] Saving discovery result',
      {
        jobId: job.jobId,
        candidateCount:
          candidatePool.length,
        totalRawResults,
        failedSearches,
        invalidResultsRejected
      }
    );

    const updateResult =
      await searchJobRepository.updateDiscoveryResult(
        job.jobId,
        {
          discoveryResult
        }
      );

    if (!updateResult) {
      return {
        status: 'failed',
        code: 'DISCOVERY_SAVE_FAILED',
        message:
          'Discovery completed but the result could not be saved.'
      };
    }

    console.log(
      '[DiscoveryEngine] Discovery result saved',
      {
        jobId: job.jobId,
        candidateCount:
          candidatePool.length,
        invalidResultsRejected
      }
    );

    return {
      status: discoveryResult.status,
      code:
        candidatePool.length > 0
          ? 'CANDIDATE_POOL_READY'
          : 'NO_CANDIDATES_FOUND',
      candidate_count:
        candidatePool.length,
      search_usage:
        discoveryResult.search_usage
    };
  }
}

module.exports = DiscoveryEngine;
