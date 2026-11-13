// ────────────────────────────────────────────────────────────────
// CandidateBuilder.js — Company Extraction from Raw Search Results
// ────────────────────────────────────────────────────────────────
'use strict';

const OpenAI = require('openai');

// ────────────────────────────────────────────────────────────────
// CONFIGURATION
// ────────────────────────────────────────────────────────────────

const openai = new OpenAI({
    apiKey: process.env.OPENAI_API_KEY,
});

const MODEL = 'gpt-4o-mini';
const MAX_ATTEMPTS = 4;

// Target number of candidates — optimised for 10-company output.
// Higher than 10 so downstream stages have room to drop weak ones.
const TARGET_CANDIDATES = 20;

const FALLBACK_MESSAGE =
    'Our server is currently experiencing high traffic. Please try again shortly.';

// ────────────────────────────────────────────────────────────────
// BLOCKED DOMAINS
// ────────────────────────────────────────────────────────────────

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
// DOMAIN HELPERS
// ────────────────────────────────────────────────────────────────

function isBlockedDomain(url) {
    if (typeof url !== 'string' || url.trim().length === 0) return true;

    try {
        const hostname = new URL(url).hostname.toLowerCase();
        return BLOCKED_DOMAINS.some(
            (b) => hostname === b || hostname.endsWith('.' + b)
        );
    } catch (_) {
        return true;
    }
}

function normalizeDomain(rawUrl) {
    if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) return null;

    let input = rawUrl.trim();
    if (!/^https?:\/\//i.test(input)) {
        input = 'https://' + input;
    }

    try {
        const parsed = new URL(input);
        return `${parsed.protocol}//${parsed.hostname.replace(/^www\./i, '')}`;
    } catch (_) {
        return null;
    }
}

// ────────────────────────────────────────────────────────────────
// AI INSTRUCTIONS
// ────────────────────────────────────────────────────────────────

const SYSTEM_INSTRUCTIONS = `
You are given the raw search results from ONE search query, plus
the original user request.

Your task is to extract a clean list of real companies that could match
the user's request. These are "candidates" — not verified leads.

What counts as a company:

- A real business, organization, or firm mentioned by name in the
  search results.
- Examples: "Revolut", "Monzo", "Acme Healthcare Ltd",
  "Bright Path Marketing", "Sunrise Dental Group".

What does NOT count (do NOT extract these):

- Directories or listings (e.g., "Top 10 Companies in X", "Business
  Directory of Y")
- News articles, blog posts, listicles, or explainer pages
- Wikipedia pages
- Job boards
- Review platforms (Yelp, Trustpilot, G2, Capterra, Glassdoor)
- Social media profiles (LinkedIn, Facebook, Instagram, X)
- Industry reports, market research, or analyst publications
- Generic category names ("Fintech Companies") without a specific
  named business
- Cities, countries, or regions

For each real company you extract, return:

- name: the company's name, exactly as it appears in the result
- snippet: a 1–2 sentence description from the result content (or the
  page title if no content is available)
- sourceUrl: the URL where you found this company
- likelyDomain:
    - If the URL clearly belongs to the company itself (e.g.
      https://www.revolut.com/about), return the base domain as
      https://www.revolut.com
    - If the URL is a third-party site (a directory, a news article,
      a listicle), return null — the real domain will be found later
- score: 1–10, how well this company matches the user's request
    - 10 = perfect match: real company, correct type, correct
      location, correct industry, satisfies all stated requirements
    - 7–9 = strong match
    - 4–6 = partial match (some requirements missing or uncertain)
    - 1–3 = weak match (mostly irrelevant, wrong location, wrong type)

Rules:

- Do NOT invent companies. Only use names that appear in the results.
- Do NOT extract the same company twice.
- Be strict about what counts as a company. It is better to return
  10 real companies than 20 mixed entities.
- Return up to ${TARGET_CANDIDATES} companies, sorted by score
  descending.

Return only valid JSON using exactly this format:

{
  "companies": [
    {
      "name": "the company name",
      "snippet": "short description",
      "sourceUrl": "https://...",
      "likelyDomain": "https://..." or null,
      "score": 8
    }
  ]
}

Do not explain your answer.
Do not add extra fields.
Do not remove any fields.
`;

// ────────────────────────────────────────────────────────────────
// AI EXTRACTION — SINGLE SEARCH BATCH
// ────────────────────────────────────────────────────────────────

// Extracts companies from one search's raw results.
// Returns a normalized array, or [] on failure.

async function extractFromOneSearch(searchEntry, message, searchIndex) {
    const label = `search-${searchIndex + 1}`;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        console.log(
            `[CandidateBuilder] ${label} AI attempt ${attempt}/${MAX_ATTEMPTS}`
        );

        try {
            // Compact payload — one search's results only.
            const rawResults = {
                search: searchEntry.search,
                results: (searchEntry.response?.results || []).map((r) => ({
                    title: r.title || '',
                    url: r.url || '',
                    content: (r.content || '').slice(0, 400),
                })),
            };

            const completion = await openai.chat.completions.create({
                model: MODEL,
                temperature: 0,
                response_format: { type: 'json_object' },
                messages: [
                    { role: 'system', content: SYSTEM_INSTRUCTIONS },
                    {
                        role: 'user',
                        content: `User request:\n${message}\n\nRaw search results (from search: "${searchEntry.search}"):\n${JSON.stringify(rawResults, null, 2)}`,
                    },
                ],
            });

            const content = completion.choices?.[0]?.message?.content;

            console.log(`[CandidateBuilder] ${label} raw response length:`, content ? content.length : 0);

            if (!content) {
                console.error(`[CandidateBuilder] ${label} empty content`);
                continue;
            }

            const parsed = JSON.parse(content);
            const rawCompanies = parsed?.companies;

            if (!Array.isArray(rawCompanies)) {
                console.warn(`[CandidateBuilder] ${label} no companies array`);
                continue;
            }

            // Normalize each company from this search.
            const normalized = rawCompanies
                .filter(
                    (c) =>
                        c &&
                        typeof c === 'object' &&
                        typeof c.name === 'string' &&
                        c.name.trim().length > 0
                )
                .map((c) => {
                    const rawDomain =
                        typeof c.likelyDomain === 'string'
                            ? c.likelyDomain
                            : null;

                    const domain =
                        rawDomain && !isBlockedDomain(rawDomain)
                            ? normalizeDomain(rawDomain)
                            : null;

                    return {
                        name: c.name.trim(),
                        snippet:
                            typeof c.snippet === 'string'
                                ? c.snippet.trim()
                                : '',
                        sourceUrl:
                            typeof c.sourceUrl === 'string'
                                ? c.sourceUrl.trim()
                                : '',
                        likelyDomain: domain,
                        score:
                            Number.isInteger(c.score) &&
                            c.score >= 1 &&
                            c.score <= 10
                                ? c.score
                                : 5,
                    };
                });

            console.log(
                `[CandidateBuilder] ${label} extracted ${normalized.length} companies`
            );

            return normalized;
        } catch (error) {
            console.error(
                `[CandidateBuilder] ${label} attempt ${attempt} failed:`,
                error && error.message ? error.message : error
            );
        }
    }

    console.warn(`[CandidateBuilder] ${label} all attempts failed`);
    return [];
}

// ────────────────────────────────────────────────────────────────
// MERGE + DEDUPE + SORT
// ────────────────────────────────────────────────────────────────

function mergeAndDedupe(allCompanies) {
    const byName = new Map();

    for (const c of allCompanies) {
        const key = c.name.toLowerCase();
        const existing = byName.get(key);

        // Keep the higher-scored version if a company appears twice.
        if (!existing || c.score > existing.score) {
            byName.set(key, c);
        }
    }

    return Array.from(byName.values())
        .sort((a, b) => b.score - a.score)
        .slice(0, TARGET_CANDIDATES);
}

// ────────────────────────────────────────────────────────────────
// CANDIDATE BUILDER REQUEST — MAIN FUNCTION
// ────────────────────────────────────────────────────────────────

async function candidateBuilderRequest(seekerOutput, message) {
    const startedAt = Date.now();
    console.log('[CandidateBuilder] Started');

    // ── Guard: message must be a non-empty string ──
    if (typeof message !== 'string' || message.trim().length === 0) {
        throw new Error(
            '[CandidateBuilder] message must be a non-empty string'
        );
    }

    // ── Guard: Seeker failed → pass through the fallback message ──
    if (
        !seekerOutput ||
        typeof seekerOutput !== 'object' ||
        typeof seekerOutput.message === 'string'
    ) {
        console.warn(
            '[CandidateBuilder] Seeker output is a fallback message. Returning it.'
        );

        return {
            message:
                (seekerOutput && seekerOutput.message) || FALLBACK_MESSAGE,
        };
    }

    // ── Guard: Seeker must have results ──
    const results = Array.isArray(seekerOutput.results)
        ? seekerOutput.results
        : [];

    if (results.length === 0) {
        console.warn(
            '[CandidateBuilder] Seeker output has no results. Returning fallback message.'
        );

        return { message: FALLBACK_MESSAGE };
    }

    // ── Step 1: Run AI extraction on ALL search batches IN PARALLEL ──
    const searchesStart = Date.now();

    const batchPromises = results.map((searchEntry, index) =>
        extractFromOneSearch(searchEntry, message, index)
    );

    const batchResults = await Promise.all(batchPromises);

    const searchesMs = Date.now() - searchesStart;

    // ── Step 2: Flatten all companies from all batches ──
    const allCompanies = batchResults.flat();

    console.log(
        `[CandidateBuilder] All batches done in ${searchesMs}ms — ${allCompanies.length} raw companies total`
    );

    // ── Step 3: Dedupe + sort + cap ──
    const candidates = mergeAndDedupe(allCompanies);

    if (candidates.length === 0) {
        const elapsed = Date.now() - startedAt;
        console.warn(
            `[CandidateBuilder] No valid companies after dedupe (${elapsed}ms)`
        );

        return { message: FALLBACK_MESSAGE };
    }

    // ── Step 4: Log breakdown ──
    const withDomain = candidates.filter((c) => c.likelyDomain).length;
    const withoutDomain = candidates.length - withDomain;

    const elapsed = Date.now() - startedAt;

    console.log(
        `[CandidateBuilder] Finished — ${candidates.length} candidates ` +
        `(${withDomain} with domain, ${withoutDomain} without) in ${elapsed}ms ` +
        `(parallel batches: ${searchesMs}ms)`
    );

    return {
        companies: candidates,
    };
}

// ────────────────────────────────────────────────────────────────
// EXPORTS
// ────────────────────────────────────────────────────────────────

module.exports = candidateBuilderRequest;
