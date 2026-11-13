// ────────────────────────────────────────────────────────────────
// ContactFinder.js — Contact Page URL Discovery per Company
// ────────────────────────────────────────────────────────────────
'use strict';

// ────────────────────────────────────────────────────────────────
// CONFIGURATION
// ────────────────────────────────────────────────────────────────

const TAVILY_MAP_ENDPOINT = 'https://api.tavily.com/map';

// Deterministic contact-related paths that exist on the vast majority
// of company websites. These are ALWAYS tried first — Map is only
// run to discover deeper pages.
const DETERMINISTIC_PATHS = [
    '',
    '/contact',
    '/contact-us',
    '/about',
    '/about-us',
    '/team',
    '/locations',
    '/careers',
    '/privacy',
    '/terms',
];

const MAP_PARAMS = {
    max_depth: 2,
    max_breadth: 5,
    limit: 25,
    timeout: 25,
    allow_external: false,
};

// Cap on URLs sent forward per company. Tavily Extract accepts up
// to 20 URLs per batch — this matches that limit.
const MAX_URLS_PER_COMPANY = 20;

// Maximum number of parallel Map calls at any moment.
const MAX_CONCURRENT = 5;

// ────────────────────────────────────────────────────────────────
// DETERMINISTIC URL BUILDER
// ────────────────────────────────────────────────────────────────

function buildDeterministicUrls(domain) {
    if (typeof domain !== 'string' || domain.length === 0) return [];

    const base = domain.replace(/\/$/, '');
    return DETERMINISTIC_PATHS.map((p) => `${base}${p}`);
}

// ────────────────────────────────────────────────────────────────
// TAVILY MAP — SINGLE DOMAIN
// ────────────────────────────────────────────────────────────────

async function runTavilyMap(domain) {
    const apiKey = process.env.TAVILY_API_KEY;

    if (!apiKey) {
        console.error('[ContactFinder] TAVILY_API_KEY is not set');
        return null;
    }

    try {
        const response = await fetch(TAVILY_MAP_ENDPOINT, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
                url: domain,
                ...MAP_PARAMS,
            }),
        });

        if (!response.ok) {
            const errorBody = await response.text().catch(() => '');
            console.error(
                `[ContactFinder] Map failed with status ${response.status}: ${errorBody}`
            );
            return null;
        }

        return await response.json();
    } catch (error) {
        console.error('[ContactFinder] Map network error:', error.message);
        return null;
    }
}

// ────────────────────────────────────────────────────────────────
// FIND CONTACT URLS FOR A SINGLE COMPANY
// ────────────────────────────────────────────────────────────────

async function findContactUrlsForCompany(company) {
    // Guard: no domain → nothing to do.
    if (!company.domain) {
        return { ...company, contactUrls: [] };
    }

    // Step 1: deterministic URLs (always included)
    const deterministic = buildDeterministicUrls(company.domain);

    // Step 2: run Map for deeper discovery
    const mapResult = await runTavilyMap(company.domain);

    const mapUrls = Array.isArray(mapResult?.results)
        ? mapResult.results.filter((u) => typeof u === 'string')
        : [];

    // Step 3: merge — deterministic first, then Map, dedupe, cap at 20
    const seen = new Set();
    const merged = [];

    for (const url of [...deterministic, ...mapUrls]) {
        if (merged.length >= MAX_URLS_PER_COMPANY) break;

        const trimmed = typeof url === 'string' ? url.trim() : '';
        if (trimmed.length === 0) continue;

        if (!seen.has(trimmed)) {
            seen.add(trimmed);
            merged.push(trimmed);
        }
    }

    return {
        ...company,
        contactUrls: merged,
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
// CONTACT FINDER REQUEST — MAIN FUNCTION
// ────────────────────────────────────────────────────────────────

async function contactFinderRequest(resolverOutput) {
    const startedAt = Date.now();
    console.log('[ContactFinder] Started');

    // ── Guard: resolver output must exist ──
    if (
        !resolverOutput ||
        typeof resolverOutput !== 'object' ||
        typeof resolverOutput.message === 'string'
    ) {
        console.warn(
            '[ContactFinder] Resolver output is a fallback message. Returning it.'
        );

        return {
            message:
                (resolverOutput && resolverOutput.message) ||
                'Our server is currently experiencing high traffic. Please try again shortly.',
        };
    }

    const companies = Array.isArray(resolverOutput.companies)
        ? resolverOutput.companies
        : [];

    if (companies.length === 0) {
        console.warn('[ContactFinder] No resolved companies to process.');
        return { companies: [] };
    }

    console.log(
        `[ContactFinder] Processing ${companies.length} companies`
    );

    // ── Run Map calls in parallel batches ──
    const enriched = await batchParallel(companies, MAX_CONCURRENT, (c) =>
        findContactUrlsForCompany(c)
    );

    // ── Keep only companies with at least one URL ──
    const withUrls = enriched.filter(
        (c) => Array.isArray(c.contactUrls) && c.contactUrls.length > 0
    );

    const totalUrls = withUrls.reduce(
        (sum, c) => sum + c.contactUrls.length,
        0
    );

    const elapsed = Date.now() - startedAt;

    console.log(
        `[ContactFinder] Finished in ${elapsed}ms — ${withUrls.length} companies with URLs, ${totalUrls} total URLs`
    );

    return {
        companies: withUrls,
    };
}

// ────────────────────────────────────────────────────────────────
// EXPORTS
// ────────────────────────────────────────────────────────────────

module.exports = contactFinderRequest;
