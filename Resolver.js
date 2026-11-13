// ────────────────────────────────────────────────────────────────
// Resolver.js — Official Domain Resolution for Candidates
// ────────────────────────────────────────────────────────────────
'use strict';

// ────────────────────────────────────────────────────────────────
// CONFIGURATION
// ────────────────────────────────────────────────────────────────

const TAVILY_ENDPOINT = 'https://api.tavily.com/search';

const TAVILY_PARAMS = {
    search_depth: 'basic',
    max_results: 5,
    topic: 'general',
    include_answer: false,
    include_raw_content: false,
    include_favicon: false,
};

// Maximum number of parallel Tavily searches at any moment.
// Keep this at or below the Tavily plan's rate limit.
const MAX_CONCURRENT = 5;

// ────────────────────────────────────────────────────────────────
// BLOCKED DOMAINS
// ────────────────────────────────────────────────────────────────

// Domains that never belong to a company itself. If a search result
// points here, it is not a valid official-website candidate.
const BLOCKED_DOMAINS = [
    'linkedin.com',
    'lnkd.in',
    'facebook.com',
    'fb.com',
    'instagram.com',
    'x.com',
    'twitter.com',
    'youtube.com',
    'tiktok.com',
    'crunchbase.com',
    'clutch.co',
    'wikipedia.org',
    'glassdoor.com',
    'indeed.com',
    'yelp.com',
    'g2.com',
    'capterra.com',
    'trustpilot.com',
    'reddit.com',
    'medium.com',
];

// ────────────────────────────────────────────────────────────────
// HELPERS
// ────────────────────────────────────────────────────────────────

function isBlockedHostname(hostname) {
    if (typeof hostname !== 'string' || hostname.length === 0) {
        return true;
    }

    const lower = hostname.toLowerCase();

    return BLOCKED_DOMAINS.some(
        (b) => lower === b || lower.endsWith('.' + b)
    );
}

// Tries to find a likely official domain in the top search results.
// Returns a normalized domain string, or null.
function findDomainInResults(results) {
    if (!Array.isArray(results)) return null;

    for (const r of results) {
        if (!r || typeof r.url !== 'string') continue;

        try {
            const parsed = new URL(r.url);
            const hostname = parsed.hostname.replace(/^www\./i, '');

            if (isBlockedHostname(hostname)) continue;

            return `${parsed.protocol}//${hostname}`;
        } catch (_) {
            continue;
        }
    }

    return null;
}

// ────────────────────────────────────────────────────────────────
// TAVILY SEARCH — SINGLE QUERY
// ────────────────────────────────────────────────────────────────

async function runTavilySearch(query) {
    const apiKey = process.env.TAVILY_API_KEY;

    if (!apiKey) {
        console.error('[Resolver] TAVILY_API_KEY is not set');
        return null;
    }

    try {
        const response = await fetch(TAVILY_ENDPOINT, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
                query,
                ...TAVILY_PARAMS,
            }),
        });

        if (!response.ok) {
            const errorBody = await response.text().catch(() => '');
            console.error(
                `[Resolver] Tavily failed with status ${response.status}: ${errorBody}`
            );
            return null;
        }

        return await response.json();
    } catch (error) {
        console.error('[Resolver] Tavily network error:', error.message);
        return null;
    }
}

// ────────────────────────────────────────────────────────────────
// RESOLVE A SINGLE CANDIDATE
// ────────────────────────────────────────────────────────────────

async function resolveOne(company, city) {
    // If CandidateBuilder already found a domain, use it — no search.
    if (company.likelyDomain) {
        return {
            name: company.name,
            snippet: company.snippet || '',
            sourceUrl: company.sourceUrl || '',
            score: company.score || 5,
            domain: company.likelyDomain,
            resolved: true,
            resolutionMethod: 'candidate',
        };
    }

    // Otherwise, search for the official website.
    const query = `"${company.name}" ${city} official website`.trim();

    const result = await runTavilySearch(query);
    const domain = findDomainInResults(result?.results || []);

    return {
        name: company.name,
        snippet: company.snippet || '',
        sourceUrl: company.sourceUrl || '',
        score: company.score || 5,
        domain: domain || null,
        resolved: !!domain,
        resolutionMethod: domain ? 'search' : 'failed',
    };
}

// ────────────────────────────────────────────────────────────────
// PARALLEL BATCHING
// ────────────────────────────────────────────────────────────────

async function batchParallel(items, batchSize, fn) {
    const results = [];

    for (let i = 0; i < items.length; i += batchSize) {
        const batch = items.slice(i, i + batchSize);
        const batchResults = await Promise.all(batch.map(fn));
        results.push(...batchResults);
    }

    return results;
}

// ────────────────────────────────────────────────────────────────
// RESOLVER REQUEST — MAIN FUNCTION
// ────────────────────────────────────────────────────────────────

async function resolverRequest(candidateOutput, city) {
    const startedAt = Date.now();
    console.log('[Resolver] Started');

    // ── Guard: candidate output must exist ──
    if (
        !candidateOutput ||
        typeof candidateOutput !== 'object' ||
        typeof candidateOutput.message === 'string'
    ) {
        console.warn(
            '[Resolver] Candidate output is a fallback message. Returning it.'
        );

        return {
            message:
                (candidateOutput && candidateOutput.message) ||
                'Our server is currently experiencing high traffic. Please try again shortly.',
        };
    }

    const companies = Array.isArray(candidateOutput.companies)
        ? candidateOutput.companies
        : [];

    if (companies.length === 0) {
        console.warn('[Resolver] No candidates to resolve.');
        return { companies: [], unresolved: [] };
    }

    const safeCity =
        typeof city === 'string' && city.trim().length > 0
            ? city.trim()
            : '';

    console.log(
        `[Resolver] Resolving ${companies.length} candidates (city: ${safeCity || '(none)'})`
    );

    // ── Run resolutions in parallel batches ──
    const resolved = await batchParallel(companies, MAX_CONCURRENT, (c) =>
        resolveOne(c, safeCity)
    );

    // ── Split into with-domain and without-domain ──
    const withDomain = resolved.filter((c) => c.domain);
    const withoutDomain = resolved.filter((c) => !c.domain);

    // ── Log breakdown by resolution method ──
    const byCandidate = withDomain.filter(
        (c) => c.resolutionMethod === 'candidate'
    ).length;
    const bySearch = withDomain.filter(
        (c) => c.resolutionMethod === 'search'
    ).length;

    const elapsed = Date.now() - startedAt;

    console.log(
        `[Resolver] Finished in ${elapsed}ms — ${withDomain.length} resolved ` +
        `(${byCandidate} from candidate, ${bySearch} from search), ` +
        `${withoutDomain.length} unresolved`
    );

    return {
        companies: withDomain,
        unresolved: withoutDomain,
    };
}

// ────────────────────────────────────────────────────────────────
// EXPORTS
// ────────────────────────────────────────────────────────────────

module.exports = resolverRequest;
