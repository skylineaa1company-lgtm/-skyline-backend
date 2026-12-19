// SmokeTest.js
// v6 — REPAIRS:
//   1. Shortlist 20 -> 40 so junk cannot displace real companies
//   2. Ranking by company-likelihood, not raw Tavily score
//   3. Stronger article/list detection from page head
'use strict';

const FETCH_TIMEOUT_MS = 6000;
const CONCURRENCY_LIMIT = 6;
const SHORTLIST_SIZE = 40;

const PARKING_SIGNALS = [
  'domain is for sale', 'buy this domain', 'this domain may be for sale',
  'parked domain', 'domain parking', 'sedoparking', 'hugedomains',
  'afternic', 'this webpage is parked', 'website coming soon', 'under construction'
];

const DIRECTORY_DOMAINS = [
  'clutch.co', 'goodfirms', 'designrush', 'upcity', 'sortlist', 'themanifest',
  'crunchbase', 'zoominfo', 'yelp', 'yellowpages', 'glassdoor', 'indeed',
  'wellfound', 'angel.co', 'wikipedia.org', 'reddit.com', 'quora.com',
  'medium.com', 'blogspot', 'builtin', 'forbes.com', 'inc.com',
  'entrepreneur.com', '10best.com', 'citypass.com', 'rocketreach.co',
  'regionaldirectory.us', 'apparelsearch.com', 'makersrow.com',
  'influencedigest.com', 'chicagoreader.com', 'news.medill',
  'accio.com', 'janbox.com', 'qwintry.com', 'clothingbrands.org',
  'fashionabc.org', 'inven.ai', 'nogorpolli.com'
];

const ARTICLE_SIGNALS = [
  'read more', 'share this article', 'published on', 'written by',
  'author:', 'posted on', 'table of contents', 'in this article',
  'leave a reply', 'post a comment', 'related articles',
  'you might also like', 'subscribe to our blog', 'min read'
];

const LIST_SIGNALS = [
  'showing results for', 'filtered by', 'sort by', 'page 1 of',
  'next page', 'previous page', 'compare agencies', 'compare companies',
  'top rated', 'highest rated', 'user reviews', 'our top picks',
  'ranked by', 'we reviewed'
];

const BUSINESS_NAV = [
  'contact', 'about', 'services', 'our work', 'portfolio', 'clients',
  'team', 'careers', 'products', 'shop', 'collection', 'pricing',
  'case studies', 'our story', 'stockists', 'wholesale'
];

const TITLE_JUNK = [
  /^category:/i, /^tag:/i, /^archive/i, /^list of/i,
  /\btop\s+\d+\b/i, /\bbest\s+\d+\b/i, /^\d+\s+(best|top|affordable|classic)/i,
  /\bhow to\b/i, /\bguide\b/i, /\bvs\.?\b/i, /\bopinion:/i,
  /\b(trade\s?show|fashion\s?week)\b/i,
  /\b(expo|summit)\b[\s\-–—:]*20\d\d/i,
  /\b(expo|summit)\b.*\b(attendees?|register|tickets?|agenda|keynote)\b/i,
  /\b(association|coalition|federation|society)\b/i,
  /\bschools?\b/i, /\buniversit(y|ies)\b/i,
  /^homepage$/i, /^home$/i, /^welcome$/i, /^what.s in a name/i
];

function looksLikeDirectory(domain) {
  return DIRECTORY_DOMAINS.some(d => domain.includes(d));
}

async function fetchHead(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SkylineResearch/6.0)' },
      signal: controller.signal
    });
    if (!res.ok) return { reachable: false, httpStatus: res.status, head: '' };

    const reader = res.body?.getReader();
    let head = '';
    if (reader) {
      const decoder = new TextDecoder();
      let bytes = 0;
      while (bytes < 20000) {
        const { done, value } = await reader.read();
        if (done) break;
        head += decoder.decode(value, { stream: true });
        bytes += value?.length || 0;
      }
      reader.cancel().catch(() => {});
    } else {
      head = (await res.text()).slice(0, 20000);
    }
    return { reachable: true, httpStatus: res.status, head };
  } catch {
    return { reachable: false, httpStatus: null, head: '' };
  } finally {
    clearTimeout(timer);
  }
}

function analyze(head) {
  const lower = String(head || '').toLowerCase();
  const title = lower.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim() || '';
  const ogSiteName = lower.match(/<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']+)["']/i)?.[1]?.trim() || '';

  return {
    title,
    ogSiteName,
    hasTitle: title.length > 0,
    isParked: PARKING_SIGNALS.some(s => lower.includes(s)),
    articleScore: ARTICLE_SIGNALS.filter(s => lower.includes(s)).length,
    listScore: LIST_SIGNALS.filter(s => lower.includes(s)).length,
    navScore: BUSINESS_NAV.filter(s => lower.includes(s)).length,
    titleIsJunk: TITLE_JUNK.some(p => p.test(title))
  };
}

// Higher = more likely a real operating company.
function companyLikelihood(candidate, a) {
  let score = 0;
  if (a.navScore >= 4) score += 40;
  else if (a.navScore >= 2) score += 25;
  else score += 5;

  if (a.ogSiteName) score += 20;
  if (a.hasTitle && !a.titleIsJunk) score += 15;

  const nameWords = String(candidate.company_name || '').trim().split(/\s+/).length;
  if (nameWords <= 3) score += 15;
  else if (nameWords <= 5) score += 5;
  else score -= 20;

  score -= a.articleScore * 8;
  score -= a.listScore * 10;
  score += Math.round((candidate.discovery_score || 0.5) * 10);

  return score;
}

async function testCandidate(candidate) {
  const domain = candidate.domain || '';
  const fail = reason => ({
    ...candidate,
    smoke_test: { passed: false, reason, http_status: null, page_title: null, likelihood: 0 }
  });

  if (!domain) return fail('missing_domain');
  if (looksLikeDirectory(domain)) return fail('directory_or_aggregator_domain');
  if (TITLE_JUNK.some(p => p.test(candidate.company_name || ''))) return fail('junk_candidate_name');

  let { reachable, httpStatus, head } = await fetchHead(candidate.website || `https://${domain}`);
  if (!reachable) {
    // Smart yield: slow sites get one more chance before we call them dead.
    await new Promise(r => setTimeout(r, 350));
    ({ reachable, httpStatus, head } = await fetchHead(candidate.website || `https://${domain}`));
  }
  if (!reachable) {
    return { ...candidate, smoke_test: { passed: false, reason: 'unreachable', http_status: httpStatus, page_title: null, likelihood: 0 } };
  }

  const a = analyze(head);
  const base = { http_status: httpStatus, page_title: a.title || null };

  if (a.isParked) return { ...candidate, smoke_test: { ...base, passed: false, reason: 'parked_domain', likelihood: 0 } };
  if (!a.hasTitle) return { ...candidate, smoke_test: { ...base, passed: false, reason: 'no_title', likelihood: 0 } };
  if (a.titleIsJunk) return { ...candidate, smoke_test: { ...base, passed: false, reason: 'junk_page_title', likelihood: 0 } };
  if (a.articleScore >= 3) return { ...candidate, smoke_test: { ...base, passed: false, reason: 'article_page', likelihood: 0 } };
  if (a.listScore >= 2) return { ...candidate, smoke_test: { ...base, passed: false, reason: 'list_or_comparison_page', likelihood: 0 } };
  if (a.navScore < 2) {
    // Smart yield: real one-page business sites (no nav menu) must survive.
    const SERVICE_EVIDENCE = /(services?|solutions|agency|studio|consult|clients?|we help|our (work|team|services)|shop|store|boutique|clinic|repair|firm|company|partners|group|works?|book|order|quote)/i;
    const nameStr = String(candidate.company_name || '').toLowerCase().slice(0, 12);
    const strongTitle = !!(a.title && nameStr.length >= 4 && a.title.toLowerCase().includes(nameStr));
    if (!(SERVICE_EVIDENCE.test(head) || strongTitle || Boolean(a.ogSiteName))) {
      return { ...candidate, smoke_test: { ...base, passed: false, reason: 'no_business_navigation', likelihood: 0 } };
    }
  }

  const likelihood = companyLikelihood(candidate, a);
  return {
    ...candidate,
    resolved_name: a.ogSiteName || candidate.company_name,
    smoke_test: { ...base, passed: true, reason: 'live_business_site', likelihood }
  };
}

async function runWithConcurrency(items, worker, limit) {
  const results = [];
  let index = 0;
  async function next() {
    while (index < items.length) {
      const i = index++;
      results[i] = await worker(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, next));
  return results;
}

class SmokeTest {
  static async run(job, dependencies = {}) {
    const { searchJobRepository } = dependencies;
    if (!searchJobRepository) throw new Error('searchJobRepository is required.');

    const candidates = job?.discoveryResult?.candidate_pool?.candidates || [];

    console.log('[SmokeTest] run()', { jobId: job?.jobId, inputCandidates: candidates.length });

    if (candidates.length === 0) {
      return { status: 'ready', code: 'NO_CANDIDATES', passedCount: 0, shortlistedCount: 0 };
    }

    const tested = await runWithConcurrency(candidates, testCandidate, CONCURRENCY_LIMIT);
    const passed = tested.filter(c => c.smoke_test?.passed);
    const failed = tested.filter(c => !c.smoke_test?.passed);

    const shortlisted = passed
      .sort((a, b) => (b.smoke_test.likelihood || 0) - (a.smoke_test.likelihood || 0))
      .slice(0, SHORTLIST_SIZE);

    const rejectionReasons = failed.reduce((acc, c) => {
      const r = c.smoke_test?.reason || 'unknown';
      acc[r] = (acc[r] || 0) + 1;
      return acc;
    }, {});

    const result = {
      jobId: job.jobId,
      status: 'smoke_test_complete',
      smoke_summary: {
        input_candidates: candidates.length,
        passed: passed.length,
        failed: failed.length,
        shortlisted: shortlisted.length,
        tavily_credits_used: 0,
        rejection_reasons: rejectionReasons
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
      creditsUsed: 0,
      rejectionReasons
    });

    await searchJobRepository.updateSmokeTestResult(job.jobId, { smokeTestResult: result });

    return {
      status: 'ready',
      code: 'SMOKE_TEST_COMPLETE',
      passedCount: passed.length,
      shortlistedCount: shortlisted.length
    };
  }
}

module.exports = SmokeTest;
