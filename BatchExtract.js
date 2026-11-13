// ────────────────────────────────────────────────────────────────
// BatchExtract.js — Batch Page Content Extraction Across Companies
// ────────────────────────────────────────────────────────────────
'use strict';

// ────────────────────────────────────────────────────────────────
// CONFIGURATION
// ────────────────────────────────────────────────────────────────

const TAVILY_EXTRACT_ENDPOINT = 'https://api.tavily.com/extract';

const EXTRACT_PARAMS = {
    extract_depth: 'basic',
    format: 'markdown',
    timeout: 60,
    include_usage: true,
    query: 'contact email phone address company information',
    chunks_per_source: 2,
};

// Tavily Extract accepts up to 20 URLs per request.
const MAX_URLS_PER_BATCH = 20;

// Maximum parallel Extract batches at any moment.
const MAX_CONCURRENT_BATCHES = 4;

// Maximum characters of extracted content kept per company.
const MAX_CONTENT_PER_COMPANY = 120000;

// ────────────────────────────────────────────────────────────────
// URL PRIORITIZATION
// ────────────────────────────────────────────────────────────────

// Ranks a URL by how likely it is to contain contact data.
// Lower number = higher priority. Contact pages come first.
function urlPriority(url) {
    if (typeof url !== 'string') return 100;
    const lower = url.toLowerCase();

    if (lower.includes('/contact'))   return 1;
    if (lower.includes('/about'))     return 2;

    // Empty path (homepage) — footer often has contact
    try {
        const parsed = new URL(lower);
        if (parsed.pathname === '/' || parsed.pathname === '') return 3;
    } catch (_) {
        return 50;
    }

    return 10;
}

// ────────────────────────────────────────────────────────────────
// TAVILY EXTRACT — SINGLE BATCH
// ────────────────────────────────────────────────────────────────

async function runTavilyExtract(urls) {
    const apiKey = process.env.TAVILY_API_KEY;

    if (!apiKey) {
        console.error('[BatchExtract] TAVILY_API_KEY is not set');
        return null;
    }

    if (!Array.isArray(urls) || urls.length === 0) {
        return null;
    }

    try {
        const response = await fetch(TAVILY_EXTRACT_ENDPOINT, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
                urls,
                ...EXTRACT_PARAMS,
            }),
        });

        if (!response.ok) {
            const errorBody = await response.text().catch(() => '');
            console.error(
                `[BatchExtract] Extract failed with status ${response.status}: ${errorBody}`
            );
            return null;
        }

        return await response.json();
    } catch (error) {
        console.error('[BatchExtract] Extract network error:', error.message);
        return null;
    }
}

// ────────────────────────────────────────────────────────────────
// BATCH EXTRACT REQUEST — MAIN FUNCTION
// ────────────────────────────────────────────────────────────────

async function batchExtractRequest(contactFinderOutput) {
    const startedAt = Date.now();
    console.log('[BatchExtract] Started');

    // ── Guard: contactFinder output must exist ──
    if (
        !contactFinderOutput ||
        typeof contactFinderOutput !== 'object' ||
        typeof contactFinderOutput.message === 'string'
    ) {
        console.warn(
            '[BatchExtract] ContactFinder output is a fallback message. Returning it.'
        );

        return {
            message:
                (contactFinderOutput && contactFinderOutput.message) ||
                'Our server is currently experiencing high traffic. Please try again shortly.',
        };
    }

    const companies = Array.isArray(contactFinderOutput.companies)
        ? contactFinderOutput.companies
        : [];

    if (companies.length === 0) {
        console.warn('[BatchExtract] No companies to extract.');
        return { companies: [] };
    }

    // ── Step 1: Build URL → company mapping with priority ordering ──
    const urlToCompany = new Map();
    const urlPriorityMap = new Map();

    for (const company of companies) {
        if (!Array.isArray(company.contactUrls)) continue;

        for (const url of company.contactUrls) {
            if (typeof url !== 'string' || url.trim().length === 0) continue;

            const clean = url.trim();

            if (!urlToCompany.has(clean)) {
                urlToCompany.set(clean, company);
                urlPriorityMap.set(clean, urlPriority(clean));
            }
        }
    }

    // ── Step 2: Sort URLs globally by priority ──
    // Contact URLs first, then /about, then homepages, then everything else.
    // This ensures the highest-value URLs land in the earliest batches,
    // so even if Tavily hits a limit mid-run, we already have what matters.
    const allUrls = Array.from(urlToCompany.keys()).sort((a, b) => {
        return (urlPriorityMap.get(a) || 50) - (urlPriorityMap.get(b) || 50);
    });

    if (allUrls.length === 0) {
        console.warn('[BatchExtract] No URLs to extract.');
        return { companies: [] };
    }

    // ── Step 3: Chunk into batches of 20 ──
    const batches = [];
    for (let i = 0; i < allUrls.length; i += MAX_URLS_PER_BATCH) {
        batches.push(allUrls.slice(i, i + MAX_URLS_PER_BATCH));
    }

    console.log(
        `[BatchExtract] ${allUrls.length} URLs across ${companies.length} companies → ${batches.length} batch(es)`
    );

    // ── Step 4: Run batches in parallel groups ──
    const extractedByCompany = new Map();
    let successfulBatches = 0;
    let failedBatches = 0;
    let successfulUrls = 0;
    let failedUrls = 0;

    for (let i = 0; i < batches.length; i += MAX_CONCURRENT_BATCHES) {
        const parallelGroup = batches.slice(i, i + MAX_CONCURRENT_BATCHES);

        const results = await Promise.all(
            parallelGroup.map((batch) => runTavilyExtract(batch))
        );

        for (let b = 0; b < results.length; b++) {
            const result = results[b];

            if (!result) {
                failedBatches++;
                failedUrls += parallelGroup[b].length;
                continue;
            }

            successfulBatches++;

            const successfulResults = Array.isArray(result.results)
                ? result.results
                : [];

            const failedResults = Array.isArray(result.failed_results)
                ? result.failed_results
                : [];

            successfulUrls += successfulResults.length;
            failedUrls += failedResults.length;

            for (const r of successfulResults) {
                if (!r || typeof r.url !== 'string') continue;

                const url = r.url.trim();
                const company = urlToCompany.get(url);

                if (!company) continue;

                const rawContent =
                    typeof r.raw_content === 'string' ? r.raw_content : '';

                if (rawContent.trim().length === 0) continue;

                if (!extractedByCompany.has(company.name)) {
                    extractedByCompany.set(company.name, {
                        name: company.name,
                        domain: company.domain,
                        score: company.score || 5,
                        content: '',
                        sourceUrls: [],
                    });
                }

                const entry = extractedByCompany.get(company.name);

                const remainingSpace =
                    MAX_CONTENT_PER_COMPANY - entry.content.length;

                if (remainingSpace <= 0) continue;

                const snippet =
                    rawContent.length > remainingSpace
                        ? rawContent.slice(0, remainingSpace)
                        : rawContent;

                entry.content += `\n\n----- ${url} -----\n${snippet}`;
                entry.sourceUrls.push(url);
            }
        }
    }

    // ── Step 5: Convert map to array ──
    const extracted = Array.from(extractedByCompany.values());

    const elapsed = Date.now() - startedAt;

    console.log(
        `[BatchExtract] Finished in ${elapsed}ms — ` +
        `${extracted.length} companies with content, ` +
        `${successfulUrls} URLs extracted, ${failedUrls} failed ` +
        `(${successfulBatches} batch(es) ok, ${failedBatches} failed)`
    );

    if (extracted.length === 0) {
        console.warn('[BatchExtract] No content extracted from any company.');

        return {
            message:
                'Our server is currently experiencing high traffic. Please try again shortly.',
        };
    }

    return {
        companies: extracted,
    };
}

// ────────────────────────────────────────────────────────────────
// EXPORTS
// ────────────────────────────────────────────────────────────────

module.exports = batchExtractRequest;
