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

const MAX_URLS_PER_BATCH = 20;
const MAX_CONCURRENT_BATCHES = 4;
const MAX_CONTENT_PER_COMPANY = 120000;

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

    // ── Guard ──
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

    // ── Step 1: Build URL → array of companies mapping ──
    //
    // FIX 1: Multiple companies can share the same URL (e.g. two
    // companies resolving to the same domain). Previously the URL
    // was mapped to only ONE company — the second company lost its
    // content entirely. Now each URL maps to ALL companies that
    // produced it, and the extracted content is shared across them.
    const urlToCompanies = new Map();
    const allUrls = [];

    for (const company of companies) {
        if (!Array.isArray(company.contactUrls)) continue;

        for (const url of company.contactUrls) {
            if (typeof url !== 'string' || url.trim().length === 0) continue;

            const clean = url.trim();

            if (!urlToCompanies.has(clean)) {
                urlToCompanies.set(clean, []);
                allUrls.push(clean);
            }

            urlToCompanies.get(clean).push(company);
        }
    }

    if (allUrls.length === 0) {
        console.warn('[BatchExtract] No URLs to extract.');
        return { companies: [] };
    }

    console.log(
        `[BatchExtract] ${allUrls.length} unique URLs across ${companies.length} companies`
    );

    // ── Step 2: Chunk URLs into batches of 20 ──
    const batches = [];
    for (let i = 0; i < allUrls.length; i += MAX_URLS_PER_BATCH) {
        batches.push(allUrls.slice(i, i + MAX_URLS_PER_BATCH));
    }

    console.log(
        `[BatchExtract] → ${batches.length} batch(es) of up to ${MAX_URLS_PER_BATCH} URLs`
    );

    // ── Step 3: Run batches in parallel groups ──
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
                const companies_sharing = urlToCompanies.get(url) || [];

                if (companies_sharing.length === 0) continue;

                const rawContent =
                    typeof r.raw_content === 'string' ? r.raw_content : '';

                if (rawContent.trim().length === 0) continue;

                // FIX 1: append content to EVERY company that shares this URL
                for (const company of companies_sharing) {
                    if (!extractedByCompany.has(company.name)) {
                        extractedByCompany.set(company.name, {
                            name: company.name,
                            domain: company.domain,
                            snippet: company.snippet || '',
                            score: company.score || 5,
                            reason: company.reason || '',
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

                    if (!entry.sourceUrls.includes(url)) {
                        entry.sourceUrls.push(url);
                    }
                }
            }
        }
    }

    // ── Step 4: Convert map to array ──
    const extracted = Array.from(extractedByCompany.values());

    const elapsed = Date.now() - startedAt;

    console.log(
        `[BatchExtract] Finished in ${elapsed}ms — ` +
        `${extracted.length} companies with content, ` +
        `${successfulUrls} URLs extracted, ${failedUrls} failed ` +
        `(${successfulBatches} batch(es) ok, ${failedBatches} failed)`
    );

    // ── Step 5: Fallback if nothing extracted ──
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
