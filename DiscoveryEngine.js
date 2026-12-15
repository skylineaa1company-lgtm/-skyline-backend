// DiscoveryEngine.js
// v6 — REPAIRS:
//   1. Blocklist now matches subdomains (en.wikipedia.org was bypassing wikipedia.org)
//   2. Path-pattern rejection removed — it discarded real companies whose
//      Tavily result landed on /contact, /careers, /press. We normalize to root.
//   3. Junk patterns extended for listicles/aggregators seen in live logs
//   4. extractCandidate exported so AdaptiveDiscovery uses the IDENTICAL filter
'use strict';

const crypto = require('crypto');
const LeadGenPolicy = require('./LeadGenPolicy');
const { assessIcpFit } = require('./EvidenceExtractor');

const CONCURRENT_LIMIT = 2;
const DEFAULT_MAX_CANDIDATES = 60;

// ── Blocked domains. Matched against the domain AND every parent suffix. ──
const BLOCKED_DOMAINS = new Set([
  // search / social
  'google.com', 'bing.com', 'yahoo.com', 'youtube.com', 'facebook.com',
  'instagram.com', 'twitter.com', 'x.com', 'tiktok.com', 'pinterest.com',
  'linkedin.com', 'threads.net', 'mastodon.social',
  // reference / user content
  'wikipedia.org', 'wikimedia.org', 'wikihow.com', 'reddit.com', 'quora.com',
  'medium.com', 'blogspot.com', 'substack.com', 'wordpress.com', 'wixsite.com',
  'tumblr.com', 'issuu.com', 'scribd.com', 'slideshare.net',
  // B2B directories / aggregators
  'clutch.co', 'goodfirms.co', 'designrush.com', 'upcity.com', 'sortlist.com',
  'themanifest.com', 'crunchbase.com', 'zoominfo.com', 'rocketreach.co',
  'apollo.io', 'lusha.com', 'signalhire.com', 'dnb.com', 'opencorporates.com',
  'glassdoor.com', 'indeed.com', 'wellfound.com', 'angel.co', 'builtin.com',
  'yelp.com', 'yellowpages.com', 'trustpilot.com', 'g2.com', 'capterra.com',
  'bbb.org', 'manta.com', 'kompass.com', 'europages.com', 'alibaba.com',
  'made-in-china.com', 'thomasnet.com', 'regionaldirectory.us',
  // press / media
  'forbes.com', 'entrepreneur.com', 'inc.com', 'businessinsider.com',
  'techcrunch.com', 'theverge.com', 'guardian.co.uk', 'bbc.com', 'bbc.co.uk',
  'nytimes.com', 'cnn.com', 'reuters.com', 'bloomberg.com', 'axios.com',
  'chicagoreader.com', 'chicagotribune.com', 'northwestern.edu',
  '10best.com', 'timeout.com', 'lonelyplanet.com', 'tripadvisor.com',
  'influencedigest.com', 'hypebeast.com', 'vogue.com', 'gq.com',
  'businessofhome.com', 'fashionista.com', 'wwd.com', 'glossy.co',
  // commerce platforms / marketplaces (not individual brands)
  'amazon.com', 'ebay.com', 'etsy.com', 'shopify.com', 'squarespace.com',
  'wix.com', 'godaddy.com', 'bigcartel.com', 'faire.com', 'accio.com',
  'janbox.com', 'qwintry.com', 'citypass.com', 'inven.ai',
  // industry portals / associations / events
  'apparelsearch.com', 'makersrow.com', 'clothingbrands.org', 'fashionabc.org',
  'nogorpolli.com', 'fashionunited.com', 'eventbrite.com', 'meetup.com',
  'tavily.com', 'hubspot.com', 'mailchimp.com', 'semrush.com', 'ahrefs.com'
]);

// Any of these anywhere in the hostname is disqualifying.
const BLOCKED_DOMAIN_FRAGMENTS = [
  'wikipedia.', 'wikimedia.', '.gov', '.edu', '.ac.uk',
  'news.', 'blog.', 'forum.', 'wiki.', 'directory.', 'directories.'
];

// TLDs that are never commercial company sites.
const BLOCKED_TLD_PATTERN = /\.(gov|edu|mil|int)(\.[a-z]{2})?$/i;

// ── Title patterns that indicate content, not a company ──
const JUNK_TITLE_PATTERNS = [
  // instructional / editorial
  /\bhow to\b/i, /\bguides?\b/i, /\btips?\b/i, /\bvs\.?\b/i, /\bversus\b/i,
  /\bwhat is\b/i, /\bwhat are\b/i, /\bwhy you should\b/i, /\byou should know\b/i,
  /\b\d+\s+ways\b/i, /\b\d+\s+reasons\b/i, /\b\d+\s+things\b/i,
  /\b(opinion|editorial|review|analysis|podcast|interview)\s*:/i,
  /\bmin read\b/i, /\breading time\b/i,

  // rankings / listicles
  /\btop\s+\d+\b/i, /\bbest\s+\d+\b/i, /\b\d+\s+(best|top)\b/i,
  /^\d+\s+[A-Z]/, /\b\d+\+\s/, /\branked by\b/i, /\bour top picks\b/i,
  /\b(list|lists)\s+of\b/i, /\broundup\b/i, /\bcomparison\b/i,

  // taxonomy / navigation
  /^(category|tag|archive|topic|section)\s*:/i,
  /^homepage$/i, /^home page$/i, /^home$/i, /^welcome$/i,
  /^about( us)?$/i, /^contact( us)?$/i, /^services$/i, /^products$/i,
  /^blog$/i, /^news$/i, /^events?$/i, /^careers?$/i, /^jobs?$/i,
  /^search results?$/i, /^page \d+/i, /^untitled$/i,
  /\bwhat.s in a name\b/i,

  // generic descriptor + place (not a brand)
  /^(marketing|digital|seo|advertising|branding|creative|design|web|social media|content|pr|media)\s+(agency|agencies|firm|firms|services?|consulting|consultants?|company|companies|studio|studios?)\s+(in|for|near)\b/i,
  /^(best|top|leading|premier)\s+(marketing|digital|seo|advertising|branding|creative|design|web|clothing|fashion|apparel)\b/i,
  /^(clothing|fashion|apparel|shoe|sportswear|workwear|outerwear)\s+(brands?|labels?|companies?|manufacturers?|retailers?|stores?|shops?|boutiques?|schools?)\s+(in|of|for|that|you|near)\b/i,
  /^(clothing|fashion|apparel)\s+(manufacturer|manufacturers|wholesale|suppliers?)\b/i,
  /\b(brands?|labels?|stores?|boutiques?|shops?)\s+(that|you|we)\s+(should|need|must|love|define)\b/i,

  // institutions / events / associations
  /\b(trade shows?|fashion weeks?|expos?|summits?|conferences?|festivals?)\b/i,
  /\b(association|coalition|federation|chamber of commerce|society|foundation|institute)\b/i,
  /\b(schools?|colleges?|universities|academies|courses?|programs?|degrees?)\b/i,
  /\b(membership|join a group|thinking of joining|become a member)\b/i,
  /\b(tax obligations?|legal requirements?|regulations?|compliance guide)\b/i,
  /\b(collegiate|licensing)\s+(companies|brands)\b/i,
  /\b(information|info)\s*(about|on)?\b/i,

  // shopping / travel content
  /\b(places?|where)\s+to\s+(shop|buy|visit|eat)\b/i,
  /\bshopping\s+(guide|tips?|expert|district|places?)\b/i,
  /\b(things to do|itinerary|city pass|attractions?)\b/i,
  /\b(affordable|cheap|trendy|stylish|chic|sustainable|eco)\s+(clothing|fashion|boutiques?|stores?|shops?|brands?)\b/i,
  /\b(most popular|best sell(er|ing))\b/i,
  /\b(casual|classic|timeless|iconic)\s+(clothing|style|fashion|american)\b/i,
  /\bmade in (usa|america|china|portugal|italy|india|bangladesh)\b/i,
  /\b(your go-to|starts here|you.ll love|worth knowing)\b/i
];

// Titles that are pure sentence fragments — strong article signal.
const SENTENCE_MARKERS = /[?!]|\b(your|you'll|you'll|we've|here's|let's)\b/i;

function normalizeUrl(url) {
  try {
    const p = new URL(url);
    p.protocol = 'https:';
    p.hostname = p.hostname.toLowerCase().replace(/^www\./, '');
    p.search = '';
    p.hash = '';
    return `${p.origin}${p.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

function normalizeDomain(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

/**
 * ✅ v6: checks the domain AND every parent suffix.
 * en.wikipedia.org -> wikipedia.org -> blocked.
 * news.medill.northwestern.edu -> northwestern.edu -> blocked.
 */
function isBlockedDomain(domain) {
  if (!domain) return true;
  if (BLOCKED_TLD_PATTERN.test(domain)) return true;
  if (BLOCKED_DOMAIN_FRAGMENTS.some(f => domain.includes(f))) return true;

  const parts = domain.split('.');
  for (let i = 0; i <= parts.length - 2; i++) {
    const suffix = parts.slice(i).join('.');
    if (BLOCKED_DOMAINS.has(suffix)) return true;
  }
  return false;
}

function isJunkTitle(text) {
  const t = String(text || '').trim();
  if (!t || t.length < 3) return true;
  if (t.length > 80) return true;
  if (SENTENCE_MARKERS.test(t)) return true;
  return JUNK_TITLE_PATTERNS.some(p => p.test(t));
}

/**
 * Strip site-name suffixes from a page title to recover the brand.
 * "Mutant™ | Creative Agency" -> "Mutant™"
 * "Fimy Apparel - Custom Clothing" -> "Fimy Apparel"
 */
function cleanCompanyName(title, domain) {
  let name = String(title || '').trim();

  for (const sep of [' | ', ' – ', ' — ', ' - ', '|', '–', '—']) {
    if (name.includes(sep)) {
      const parts = name.split(sep).map(s => s.trim()).filter(Boolean);
      if (parts.length > 1) {
        // Prefer the shortest segment that still looks like a brand.
        const brandish = parts.filter(p => p.split(/\s+/).length <= 4 && !isJunkTitle(p));
        name = brandish.length ? brandish[0] : parts[0];
      }
      break;
    }
  }

  name = name.replace(/\s+/g, ' ').trim();

  if (!name || name.length < 2) {
    const root = domain.split('.')[0] || '';
    name = root.replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase()).trim();
  }

  return name;
}

/**
 * Shared candidate extractor. DiscoveryEngine AND AdaptiveDiscovery call this.
 * One filter, one code path, no bypass.
 */
function extractCandidate(result, query, queryId) {
  const url = result?.url;
  if (!url || typeof url !== 'string') return null;

  const domain = normalizeDomain(url);
  if (!domain || !domain.includes('.')) return null;
  if (isBlockedDomain(domain)) return null;

  const rawTitle = String(result?.title || '').trim();
  if (isJunkTitle(rawTitle)) return null;

  const companyName = cleanCompanyName(rawTitle, domain);
  if (!companyName || companyName.length < 2) return null;
  if (isJunkTitle(companyName)) return null;

  const wordCount = companyName.split(/\s+/).length;
  if (wordCount > 5) return null;

  const normalizedUrl = normalizeUrl(url);
  if (!normalizedUrl) return null;

  return {
    candidate_id: `cand_${crypto.randomUUID()}`,
    company_name: companyName,
    website: `https://${domain}`,
    domain,
    normalized_url: normalizedUrl,
    source_url: url,
    source_snippet: String(result?.content || '').slice(0, 1200),
    source_type: query?.expected_source_type || 'company_website',
    search_query_id: queryId || null,
    discovery_score: typeof result?.score === 'number' ? result.score : 0.5,
    status: 'candidate',
    discovered_at: new Date().toISOString()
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

    const policy = LeadGenPolicy.planFor(dependencies.targetCount || job.requestedCompanyCount || 10);
    const maxCandidates = Math.min(plan.max_candidates || policy.discoveryPool, policy.discoveryPool, DEFAULT_MAX_CANDIDATES);
    const earlyStop = Math.min(maxCandidates, policy.minimumDiscoveryPool);
    const evidenceStore = dependencies.evidenceStore;
    const candidatesByDomain = new Map();
    const candidatesByUrl = new Map();
    const queryEvents = [];

    let searchesUsed = 0;
    let failedSearches = 0;
    let totalRaw = 0;
    let duplicates = 0;
    let rejected = 0;

    for (let i = 0; i < plan.queries.length; i += CONCURRENT_LIMIT) {
      if (candidatesByDomain.size >= earlyStop) break;

      const batch = plan.queries.slice(i, i + CONCURRENT_LIMIT);
      const responses = await Promise.all(
        batch.map(q => budget.runSearch({
          query: q.query,
          phase: 'discovery',
          maxResults: q.max_results || 10
        }))
      );

      for (let b = 0; b < responses.length; b++) {
        const q = batch[b];
        const resp = responses[b];

        if (resp.ok && !resp.cached) searchesUsed++;
        else failedSearches++;

        queryEvents.push({
          query_id: q.query_id,
          query: q.query,
          status: resp.ok ? 'completed' : (resp.refused ? 'refused_budget' : 'failed'),
          result_count: resp.results?.length || 0,
          created_at: new Date().toISOString()
        });

        if (!resp.ok) continue;
        totalRaw += resp.results.length;

        for (const r of resp.results) {
          if (candidatesByDomain.size >= maxCandidates) break;

          const candidate = extractCandidate(r, q, q.query_id);
          if (!candidate) { rejected++; continue; }
          const fit = assessIcpFit({ icp: job.icp, text: candidate.source_snippet, snippet: candidate.source_snippet, candidateName: candidate.company_name, domain: candidate.domain });
          if (fit.matched_exclusions.length) { rejected++; continue; }
          candidate.discovery_fit = { score: fit.score, matched_terms: fit.matched_terms, evidence_excerpt: fit.evidence_excerpt };

          const existing = candidatesByDomain.get(candidate.domain) || candidatesByUrl.get(candidate.normalized_url);
          if (existing) {
            duplicates++;
            if (candidate.source_snippet && !existing.source_snippet.includes(candidate.source_snippet)) {
              existing.source_snippet = `${existing.source_snippet}\n${candidate.source_snippet}`.slice(0, 2400);
            }
            existing.discovery_score = Math.max(existing.discovery_score || 0, candidate.discovery_score || 0);
            evidenceStore?.addCandidate(existing);
            continue;
          }

          candidatesByUrl.set(candidate.normalized_url, candidate);
          candidatesByDomain.set(candidate.domain, candidate);
          evidenceStore?.addCandidate(candidate);
        }
      }
    }

    const pool = Array.from(candidatesByDomain.values())
      .sort((a, b) => ((b.discovery_fit?.score || 0) + (b.discovery_score || 0) * 20) - ((a.discovery_fit?.score || 0) + (a.discovery_score || 0) * 20))
      .slice(0, maxCandidates);

    const discoveryResult = {
      jobId: job.jobId,
      status: pool.length > 0 ? 'discovery_complete' : 'no_candidates',
      candidate_pool: {
        total_raw_results: totalRaw,
        unique_candidates: pool.length,
        duplicate_results_removed: duplicates,
        invalid_results_rejected: rejected,
        candidates: pool
      },
      search_usage: {
        searches_used: searchesUsed,
        failed_searches: failedSearches,
        queries_planned: plan.queries.length,
        credits_spent_so_far: budget.spent
      },
      query_events: queryEvents,
      updatedAt: new Date().toISOString()
    };

    console.log('[DiscoveryEngine] Result:', {
      jobId: job.jobId,
      rawResults: totalRaw,
      candidates: pool.length,
      rejected,
      duplicates,
      credits: budget.spent
    });

    await searchJobRepository.updateDiscoveryResult(job.jobId, {
      discoveryResult,
      searchBudget: budget.toJSON()
    });

    return {
      status: discoveryResult.status,
      code: pool.length > 0 ? 'CANDIDATE_POOL_READY' : 'NO_CANDIDATES_FOUND',
      candidate_count: pool.length,
      candidateCount: pool.length,
      search_usage: discoveryResult.search_usage
    };
  }
}

// ✅ Clean export object. Both .discover and .extractCandidate resolve.
module.exports = DiscoveryEngine;
module.exports.extractCandidate = extractCandidate;
module.exports.isBlockedDomain = isBlockedDomain;
module.exports.isJunkTitle = isJunkTitle;
module.exports.normalizeDomain = normalizeDomain;
module.exports.cleanCompanyName = cleanCompanyName;
