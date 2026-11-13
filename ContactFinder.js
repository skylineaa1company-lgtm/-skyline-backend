// ────────────────────────────────────────────────────────────────
// ContactFinder.js — Contact Page URL Discovery per Company
// ────────────────────────────────────────────────────────────────
'use strict';

// ────────────────────────────────────────────────────────────────
// CONFIGURATION
// ────────────────────────────────────────────────────────────────

// Deterministic contact-related paths. Map is NOT used — we only
// build these URLs directly.
//
// 3 paths chosen for the best trade-off between coverage and
// extraction success rate:
//   ''        — homepage: 100% success, footer has contact info
//   /contact  — contact page: ~80% success, usually has email/phone
//   /about    — about page: ~85% success, has description/industry/size
//
// /contact-us and /team were removed — they often 404 or redirect,
// wasting Extract calls on failures.
const DETERMINISTIC_PATHS = [
    '',
    '/contact',
    '/about',
];

// 3 URLs per company → 20 companies × 3 = 60 URLs → ~3 Extract batches.
const MAX_URLS_PER_COMPANY = 3;

// ────────────────────────────────────────────────────────────────
// DETERMINISTIC URL BUILDER
// ────────────────────────────────────────────────────────────────

function buildDeterministicUrls(domain) {
    if (typeof domain !== 'string' || domain.length === 0) return [];

    const base = domain.replace(/\/$/, '');
    return DETERMINISTIC_PATHS.map((p) => `${base}${p}`);
}

// ────────────────────────────────────────────────────────────────
// FIND CONTACT URLS FOR A SINGLE COMPANY
// ────────────────────────────────────────────────────────────────

function findContactUrlsForCompany(company) {
    // Guard: no domain → nothing to do.
    if (!company.domain) {
        return { ...company, contactUrls: [] };
    }

    // Only deterministic URLs — no Map, no Search.
    const urls = buildDeterministicUrls(company.domain).slice(
        0,
        MAX_URLS_PER_COMPANY
    );

    return {
        ...company,
        contactUrls: urls,
    };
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
        `[ContactFinder] Processing ${companies.length} companies (3 deterministic URLs per company, no Map)`
    );

    // ── Build URLs synchronously — no Tavily calls at all ──
    const enriched = companies.map((c) => findContactUrlsForCompany(c));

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
        `[ContactFinder] Finished in ${elapsed}ms — ${withUrls.length} companies with URLs, ${totalUrls} total URLs (0 Tavily credits used)`
    );

    return {
        companies: withUrls,
    };
}

// ────────────────────────────────────────────────────────────────
// EXPORTS
// ────────────────────────────────────────────────────────────────

module.exports = contactFinderRequest;
