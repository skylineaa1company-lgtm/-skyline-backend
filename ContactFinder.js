// ────────────────────────────────────────────────────────────────
// ContactFinder.js — Contact Page URL Discovery per Company
// ────────────────────────────────────────────────────────────────
'use strict';

// ────────────────────────────────────────────────────────────────
// CONFIGURATION
// ────────────────────────────────────────────────────────────────

// Deterministic contact-related paths, in PRIORITY ORDER. Map is NOT
// used — we only build these URLs directly (0 Tavily credits).
//
// Only the first MAX_URLS_PER_COMPANY paths are actually extracted,
// so the order matters. The rest of the list is a reserve pool that
// takes effect if MAX_URLS_PER_COMPANY is raised.
//
//   ''           — homepage: footer usually has contact info
//   /contact     — contact page: usually has email/phone
//   /contact-us  — common alternative to /contact
//   /about       — description, industry, size signals
//   /about-us    — common alternative to /about
//   /team        — headcount signal for companySize estimation
//   /our-team    — alternative team page
//   /people      — alternative team page
//   /locations   — office/location mentions
//   /privacy     — often lists a company email/address
//   /legal       — often lists a company email/address
//   /imprint     — legal contact details (common on EU sites)
const DETERMINISTIC_PATHS = [
    '',
    '/contact',
    '/contact-us',
    '/about',
    '/about-us',
    '/team',
    '/our-team',
    '/people',
    '/locations',
    '/privacy',
    '/legal',
    '/imprint',
];

// 5 URLs per company → 30 companies × 5 = 150 URLs → ~8 Extract calls.
const MAX_URLS_PER_COMPANY = 5;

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
        `[ContactFinder] Processing ${companies.length} companies (up to ${MAX_URLS_PER_COMPANY} deterministic URLs per company, no Map)`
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
