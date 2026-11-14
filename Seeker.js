// ────────────────────────────────────────────────────────────────
// Seeker.js — Request Understanding, Search Generation, Execution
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

// 6 queries per request — enough to build a 15-20 candidate pool.
const QUERY_COUNT = 6;

// Restart rounds use a little randomness so the AI explores new angles.
const FIRST_ROUND_TEMPERATURE = 0;
const RESTART_TEMPERATURE = 0.5;

// Caps for the "already found" lists sent to the AI on restart rounds.
const MAX_EXCLUDED_COMPANIES_IN_PROMPT = 40;
const MAX_PREVIOUS_QUERIES_IN_PROMPT = 24;

const TAVILY_ENDPOINT = 'https://api.tavily.com/search';
const TAVILY_PARAMS = {
    search_depth: 'basic',
    max_results: 25,
    topic: 'general',
    include_answer: false,
    include_raw_content: false,
    include_favicon: false,
};

const FALLBACK_MESSAGE =
    'Our server is currently experiencing high traffic. Please try again shortly.';

const FORBIDDEN_WORDS = ['linkedin'];

// ────────────────────────────────────────────────────────────────
// AI INSTRUCTIONS
// ────────────────────────────────────────────────────────────────

const SYSTEM_INSTRUCTIONS = `
You are given a raw user request.

Your only task is to generate EXACTLY ${QUERY_COUNT} search queries.

The queries will be sent to a real search engine. The goal is a pool of
15 to 20 companies that genuinely match the request, so each query must
be DEEP and SPECIFIC, aimed at pages where several matching companies
are listed or described together. Vague queries return generic pages
and waste the budget.

First, understand the complete request. Identify the target entity,
location, industry or niche, qualifiers, exclusions, and any other
requirement. Then write ${QUERY_COUNT} queries.

Query rules:

1. Generate exactly ${QUERY_COUNT} search queries. Never more, never fewer.
2. Every query must include the target AND the location (when one is
   given) AND at least one specific qualifier from the request
   (industry, niche, service, stage, or size).
3. Give the ${QUERY_COUNT} queries DIFFERENT angles. Do not write
   near-duplicates that differ by one word.
4. Aim each query at a page type that lists many companies at once:
   directories, association member lists, "top" or "best" roundups,
   market maps, award lists, or industry reports naming firms.
5. Use only observable information found on the web. Do not search for
   assumptions about a company's needs.
6. Each query must read like a phrase a real web page could contain.
7. Prefer precise terms over generic ones. "payments startups London"
   beats "companies London".

Angle suggestions — spread the ${QUERY_COUNT} queries across these:

- Directory: "{specific niche} companies {location} directory"
- Association: "{specific niche} association members {location}"
- Roundup: "top {specific niche} companies {location}"
- Market map: "{specific niche} landscape {location} companies"
- Award or ranking: "{specific niche} awards {location} winners"
- Database: "site:crunchbase.com {specific niche} {location}"

A high-yield search hits pages where many companies are listed or
mentioned at once.

Forbidden phrasing — never use these:

- requiring
- seeking
- employing
- needing
- that need
- that require
- with websites
- with a website
- organizations requiring
- firms seeking
- companies needing
- companies requiring
- looking for
- linkedin

The word "linkedin" is strictly forbidden. Do not include it in any
query, in any form, for any reason.

Preferred phrasing — use these where they fit:

- directory
- association members
- top companies
- landscape
- awards
- crunchbase
- companies in
- site:

Example:

If the request is for early-stage fintech companies in London, a
suitable set of ${QUERY_COUNT} queries would be:

1. "early-stage fintech companies London directory"
2. "fintech association members London"
3. "top fintech companies London"
4. "London fintech landscape companies"
5. "fintech awards London winners"
6. "site:crunchbase.com early-stage fintech London"

Return only valid JSON using exactly this format:

{
  "searches": [
    "the first search query",
    "the second search query",
    "the third search query",
    "the fourth search query",
    "the fifth search query",
    "the sixth search query"
  ]
}

The searches array must contain exactly ${QUERY_COUNT} non-empty strings.

Do not explain your answer.
Do not add extra fields.
Do not remove any fields.
`;

// ────────────────────────────────────────────────────────────────
// HELPERS
// ────────────────────────────────────────────────────────────────

function normalizeQuery(q) {
    return typeof q === 'string'
        ? q.trim().toLowerCase().replace(/\s+/g, ' ')
        : '';
}

function cleanStringList(list, max) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];

    for (const item of list) {
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (trimmed.length === 0) continue;

        const key = trimmed.toLowerCase();
        if (seen.has(key)) continue;

        seen.add(key);
        out.push(trimmed);
        if (out.length >= max) break;
    }

    return out;
}

// Builds the user message. Round 1 is the plain request. Restart
// rounds add what was already found and already searched, so the AI
// writes genuinely different queries.
function buildUserContent(message, round, excludeCompanies, previousQueries) {
    let content = `User request:\n${message}`;

    if (round <= 1) return content;

    content += `\n\nThis is search round ${round}. Earlier rounds did not find enough matching companies, so this round must reach NEW companies.`;

    if (excludeCompanies.length > 0) {
        content +=
            `\n\nThese companies were ALREADY found. Do not write queries aimed at them:\n` +
            excludeCompanies.map((n) => `- ${n}`).join('\n');
    }

    if (previousQueries.length > 0) {
        content +=
            `\n\nThese queries were ALREADY used. Do not repeat them or closely rephrase them:\n` +
            previousQueries.map((q) => `- ${q}`).join('\n');
    }

    content +=
        `\n\nWrite ${QUERY_COUNT} NEW queries that are deeper and more specific than before. ` +
        `Use narrower sub-niches, neighbourhoods or nearby areas inside the requested location, ` +
        `synonyms for the niche, association and member lists, "top" or "best" roundups, ` +
        `awards, market maps, and industry reports. ` +
        `Every rule above still applies, including the forbidden phrasing.`;

    return content;
}

// ────────────────────────────────────────────────────────────────
// FORBIDDEN WORD CHECK
// ────────────────────────────────────────────────────────────────

function containsForbiddenWord(query) {
    if (typeof query !== 'string') return true;
    const lower = query.toLowerCase();
    for (const word of FORBIDDEN_WORDS) {
        if (lower.includes(word)) return true;
    }
    return false;
}

// ────────────────────────────────────────────────────────────────
// AI QUERY GENERATION — WITH RETRIES
// ────────────────────────────────────────────────────────────────

async function generateQueries(message, options = {}) {
    const round =
        Number.isInteger(options.round) && options.round > 0
            ? options.round
            : 1;

    const excludeCompanies = cleanStringList(
        options.excludeCompanies,
        MAX_EXCLUDED_COMPANIES_IN_PROMPT
    );

    const previousQueries = cleanStringList(
        options.previousQueries,
        MAX_PREVIOUS_QUERIES_IN_PROMPT
    );

    const previousSet = new Set(
        (Array.isArray(options.previousQueries) ? options.previousQueries : [])
            .map(normalizeQuery)
            .filter((q) => q.length > 0)
    );

    const userContent = buildUserContent(
        message,
        round,
        excludeCompanies,
        previousQueries
    );

    const temperature =
        round > 1 ? RESTART_TEMPERATURE : FIRST_ROUND_TEMPERATURE;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        console.log(
            `[Seeker] AI attempt ${attempt}/${MAX_ATTEMPTS} (round ${round})`
        );

        try {
            const completion = await openai.chat.completions.create({
                model: MODEL,
                temperature,
                response_format: { type: 'json_object' },
                messages: [
                    { role: 'system', content: SYSTEM_INSTRUCTIONS },
                    { role: 'user', content: userContent },
                ],
            });

            const content = completion.choices?.[0]?.message?.content;
            console.log('[Seeker] AI raw response:', content);

            if (!content) {
                console.error('[Seeker] AI returned empty content');
                continue;
            }

            const parsed = JSON.parse(content);
            const rawSearches = parsed?.searches;

            if (!Array.isArray(rawSearches)) {
                console.warn('[Seeker] AI did not return an array of searches');
                continue;
            }

            const searches = rawSearches
                .filter((s) => typeof s === 'string' && s.trim().length > 0)
                .map((s) => s.trim());

            const anyForbidden = searches.some((s) => containsForbiddenWord(s));
            if (anyForbidden) {
                console.warn(
                    '[Seeker] AI returned a query containing a forbidden word. Retrying.'
                );
                continue;
            }

            // Restart rounds must not repeat a query from an earlier round.
            if (previousSet.size > 0) {
                const repeated = searches.filter((s) =>
                    previousSet.has(normalizeQuery(s))
                );
                if (repeated.length > 0) {
                    console.warn(
                        `[Seeker] AI repeated ${repeated.length} earlier query(ies). Retrying.`
                    );
                    continue;
                }
            }

            if (searches.length >= QUERY_COUNT) {
                const finalQueries = searches.slice(0, QUERY_COUNT);
                console.log('[Seeker] AI generated queries:', finalQueries);
                return finalQueries;
            }

            console.warn(
                `[Seeker] AI returned ${searches.length} valid queries — need at least ${QUERY_COUNT}`
            );
        } catch (error) {
            console.error(
                `[Seeker] AI attempt ${attempt} failed:`,
                error && error.message ? error.message : error
            );
        }
    }

    console.warn('[Seeker] All AI attempts failed');
    return null;
}

// ────────────────────────────────────────────────────────────────
// TAVILY SEARCH — SINGLE QUERY
// ────────────────────────────────────────────────────────────────

async function runTavilySearch(query) {
    const apiKey = process.env.TAVILY_API_KEY;
    if (!apiKey) {
        console.error('[Seeker] TAVILY_API_KEY is not set');
        return null;
    }

    try {
        const response = await fetch(TAVILY_ENDPOINT, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({ query, ...TAVILY_PARAMS }),
        });

        if (!response.ok) {
            const errorBody = await response.text().catch(() => '');
            console.error(
                `[Seeker] Tavily failed with status ${response.status}: ${errorBody}`
            );
            return null;
        }

        return await response.json();
    } catch (error) {
        console.error('[Seeker] Tavily network error:', error.message);
        return null;
    }
}

// ────────────────────────────────────────────────────────────────
// SEEKER REQUEST — MAIN FUNCTION
// ────────────────────────────────────────────────────────────────
//
// options (all optional — omit for the first round):
//   round             — 1 for the first search, 2+ for restarts
//   excludeCompanies  — names already found in earlier rounds
//   previousQueries   — queries already used in earlier rounds

async function seekerRequest(message, options = {}) {
    const startedAt = Date.now();
    console.log('[Seeker] Started');
    console.log('[Seeker] Message:', message);

    if (typeof message !== 'string' || message.trim().length === 0) {
        throw new Error('[Seeker] message must be a non-empty string');
    }

    const safeOptions =
        options && typeof options === 'object' ? options : {};

    const searches = await generateQueries(message, safeOptions);

    if (!searches) {
        const elapsed = Date.now() - startedAt;
        console.warn(
            `[Seeker] Query generation failed — returning fallback message (${elapsed}ms)`
        );
        return { message: FALLBACK_MESSAGE };
    }

    console.log('[Seeker] Using queries:', searches);

    // ── Run ALL searches in PARALLEL ──
    const searchesStart = Date.now();
    const responses = await Promise.all(
        searches.map((query) => runTavilySearch(query))
    );
    const searchesMs = Date.now() - searchesStart;

    const results = [];
    for (let i = 0; i < searches.length; i++) {
        if (responses[i]) {
            results.push({ search: searches[i], response: responses[i] });
            console.log(`[Seeker] Search ${i + 1} succeeded`);
        } else {
            console.warn(`[Seeker] Search ${i + 1} failed`);
        }
    }

    if (results.length === 0) {
        const elapsed = Date.now() - startedAt;
        console.warn(
            `[Seeker] All searches failed (${elapsed}ms). Returning fallback message.`
        );
        return { message: FALLBACK_MESSAGE };
    }

    const elapsed = Date.now() - startedAt;

    const output = { searches, results };

    console.log(
        `[Seeker] Finished — ${results.length}/${searches.length} searches succeeded in ${elapsed}ms (parallel: ${searchesMs}ms)`
    );

    return output;
}

// ────────────────────────────────────────────────────────────────
// EXPORTS
// ────────────────────────────────────────────────────────────────

module.exports = seekerRequest;
