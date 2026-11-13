// ────────────────────────────────────────────────────────────────
// ContactFinder.js — Contact Page URL Discovery per Company
// ────────────────────────────────────────────────────────────────
'use strict';

// ────────────────────────────────────────────────────────────────
// CONFIGURATION
// ────────────────────────────────────────────────────────────────

// Deterministic contact-related paths that exist on the vast majority
// of company websites. Map is no longer called — these are the only
// URLs used. Fast and deterministic.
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

// Cap on URLs sent forward per company. Tavily Extract accepts up
// to 20 URLs per batch — this matches that limit.
const MAX_URLS_PER_COMPANY = 20;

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

// No Map call. Deterministic URLs only. Fast, cheap, and covers
// the vast majority of company websites.
function findContactUrlsForCompany(company) {
    if (!company.domain) {
        return { ...company, contactUrls: [] };
    }

    const urls = buildDeterministicUrls(company.domain);

    // Dedupe (defensive — should never have duplicates from a single domain)
    const seen = new Set();
    const merged = [];

    for (const url of urls) {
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
        `[ContactFinder] Building deterministic URLs for ${companies.length} companies (no Map calls)`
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
