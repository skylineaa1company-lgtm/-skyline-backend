// ────────────────────────────────────────────────────────────────
// ContactFinder.js — Contact Page URL Discovery per Company
// ────────────────────────────────────────────────────────────────
'use strict';

// ────────────────────────────────────────────────────────────────
// CONFIGURATION
// ────────────────────────────────────────────────────────────────

// Deterministic contact-related paths that exist on the vast majority
// of company websites. Map is NO LONGER used — we only build these.
//
// Reasons for dropping Map:
//   - Each Map call costs 1 credit per 10 pages (or 2 with instructions)
//   - 23 companies × 1 Map call = 23 credits per run
//   - Map results were mostly duplicates of deterministic paths
//   - The 400/432 errors on Map were failing silently
//
// We now send exactly 4 URLs per company — no more Map exploration.
const DETERMINISTIC_PATHS = [
    '',              // homepage — footer usually has contact
    '/contact',
    '/contact-us',
    '/about',
];

// Cap on URLs per company. Tavily Extract accepts up to 20 URLs per
// batch — 4 URLs × 23 companies = 92 URLs → ~5 Extract batches.
const MAX_URLS_PER_COMPANY = 4;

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
        `[ContactFinder] Processing ${companies.length} companies (deterministic URLs only, no Map)`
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
