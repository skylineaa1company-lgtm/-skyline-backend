// SmokeTest.js
// Layer 4 of the Intelligence Pipeline: zero-Tavily-cost filter.
// Verifies each candidate website is a live business site, then
// ranks and shortlists the top 20 for Core Profiling.
// ✅ Cost: 0 Tavily credits. Internal HTTP fetches only.

'use strict';

const FETCH_TIMEOUT_MS = 6000;
const CONCURRENCY_LIMIT = 6;
const SHORTLIST_SIZE = 20;

const PARKING_SIGNALS = [
  'domain is for sale',
  'buy this domain',
  'this domain may be for sale',
  'parked domain',
  'domain parking',
  'sedoparking',
  'godaddy',
  'hugedomains',
  'afternic',
  'this webpage is parked',
  'website coming soon',
  'under construction'
];

const DIRECTORY_SIGNALS = [
  'clutch', 'goodfirms', 'designrush', 'upcity', 'sortlist',
  'themanifest', 'crunchbase', 'zoominfo', 'yelp', 'yellowpages',
  'glassdoor', 'indeed', 'wellfound', 'angel.co'
];

function looksLikeDirectory(domain) {
  return DIRECTORY_SIGNALS.some(signal => domain.includes(signal));
}

async function fetchWithTimeout(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; SkylineCompanyResearch/2.0)'
      },
      redirect: 'follow',
      signal: controller.signal
    });

    if (!response.ok) {
      return { reachable: false, httpStatus: response.status, head: '' };
    }

    // Read only the first chunk — enough for <title> and parking checks.
    const reader = response.body?.getReader();
    let head = '';

    if (reader) {
      const decoder = new TextDecoder();
      let bytes = 0;

      while (bytes < 8000) {
        const { done, value } = await reader.read();
        if (done) break;
        head += decoder.decode(value, { stream: true });
        bytes += value?.length || 0;
      }
      reader.cancel().catch(() => {});
    } else {
      const text = await response.text();
      head = text.slice(0, 8000);
    }

    return { reachable: true, httpStatus: response.status, head };
  } catch {
    return { reachable: false, httpStatus: null, head: '' };
  } finally {
    clearTimeout(timeout);
  }
}

function analyzeHead(head) {
  const lower = String(head || '').toLowerCase();

  const titleMatch = lower.match(/<title[^>]*>([^<]+)<\/title>/i);
  const title = titleMatch ? titleMatch[1].trim() : '';

  const isParked = PARKING_SIGNALS.some(signal => lower.includes(signal));
  const hasTitle = title.length > 0;

  return { title, hasTitle, isParked };
}

async function testCandidate(candidate) {
  const domain = candidate.domain || '';

  if (!domain || looksLikeDirectory(domain)) {
    return {
      ...candidate,
      smoke_test: {
        passed: false,
        reason: 'directory_or_invalid_domain',
        http_status: null,
        page_title: null
      }
    };
  }

  const url = candidate.website || `https://${domain}`;
  const { reachable, httpStatus, head } = await fetchWithTimeout(url);

  if (!reachable) {
    return {
      ...candidate,
      smoke_test: {
        passed: false,
        reason: 'unreachable',
        http_status: httpStatus,
        page_title: null
      }
    };
  }

  const { title, hasTitle, isParked } = analyzeHead(head);

  if (isParked) {
    return {
      ...candidate,
      smoke_test: {
        passed: false,
        reason: 'parked_domain',
        http_status: httpStatus,
        page_title: title || null
      }
    };
  }

  if (!hasTitle) {
    return {
      ...candidate,
      smoke_test: {
        passed: false,
        reason: 'no_title_not_a_business_site',
        http_status: httpStatus,
        page_title: null
      }
    };
  }

  return {
    ...candidate,
    smoke_test: {
      passed: true,
      reason: 'live_business_site',
      http_status: httpStatus,
      page_title: title
    }
  };
}

async function runWithConcurrency(items, worker, limit) {
  const results = [];
  let index = 0;

  async function runNext() {
    while (index < items.length) {
      const currentIndex = index++;
      results[currentIndex] = await worker(items[currentIndex]);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, runNext)
  );

  return results;
}

class SmokeTest {
  /**
   * @param {object} job
   * @param {object} dependencies
   * @param {object} dependencies.searchJobRepository
   */
  static async run(job, dependencies = {}) {
    const { searchJobRepository } = dependencies;

    if (!searchJobRepository) {
      throw new Error('searchJobRepository is required.');
    }

    const candidates =
      job?.discoveryResult?.candidate_pool?.candidates || [];

    console.log('[SmokeTest] run() called', {
      jobId: job?.jobId,
      inputCandidates: candidates.length
    });

    if (!Array.isArray(candidates) || candidates.length === 0) {
      return {
        status: 'ready',
        code: 'NO_CANDIDATES',
        passedCount: 0,
        shortlistedCount: 0
      };
    }

    const tested = await runWithConcurrency(
      candidates,
      testCandidate,
      CONCURRENCY_LIMIT
    );

    const passed = tested.filter(c => c.smoke_test?.passed);
    const failed = tested.filter(c => !c.smoke_test?.passed);

    // Rank: discovery score first, page-title presence as tiebreak.
    const shortlisted = passed
      .sort((a, b) => (b.discovery_score || 0) - (a.discovery_score || 0))
      .slice(0, SHORTLIST_SIZE);

    const result = {
      jobId: job.jobId,
      status: 'smoke_test_complete',
      smoke_summary: {
        input_candidates: candidates.length,
        passed: passed.length,
        failed: failed.length,
        shortlisted: shortlisted.length,
        tavily_credits_used: 0
      },
      shortlisted_candidates: shortlisted,
      failed_candidates: failed.map(c => ({
        candidate_id: c.candidate_id,
        company_name: c.company_name,
        domain: c.domain,
        reason: c.smoke_test?.reason
      })),
      updatedAt: new Date().toISOString()
    };

    console.log('[SmokeTest] Complete', {
      jobId: job.jobId,
      passed: passed.length,
      shortlisted: shortlisted.length,
      creditsUsed: 0
    });

    await searchJobRepository.updateSmokeTestResult(job.jobId, {
      smokeTestResult: result
    });

    return {
      status: 'ready',
      code: 'SMOKE_TEST_COMPLETE',
      passedCount: passed.length,
      shortlistedCount: shortlisted.length
    };
  }
}

module.exports = SmokeTest;
