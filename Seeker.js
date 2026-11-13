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

// 2 → 4 queries per request. More queries = more raw pages =
// more candidates for CandidateBuilder to extract from.
const QUERY_COUNT = 4;

const TAVILY_ENDPOINT = 'https://api.tavily.com/search';
const TAVILY_PARAMS = {
    search_depth: 'basic',
    max_results: 20,
    topic: 'general',
    include_answer: false,
    include_raw_content: false,
    include_favicon: false,
};

const FALLBACK_MESSAGE =
    'Our server is currently experiencing high traffic. Please try again shortly.';

// LinkedIn is forbidden in generated queries — no exception.
const FORBIDDEN_WORDS = ['linkedin'];

// ────────────────────────────────────────────────────────────────
// AI INSTRUCTIONS
// ────────────────────────────────────────────────────────────────

const SYSTEM_INSTRUCTIONS = `
You are given a raw user request.

Your only task is to generate EXACTLY ${QUERY_COUNT} search queries.

The ${QUERY_COUNT} search queries will be sent to a real search engine to find as
many matching companies as possible. Because only ${QUERY_COUNT} searches are
available, each search must be very wide and high-yield.

First, understand the complete request. Identify the target entity,
location, need, signal, qualification, exclusions, constraints, and
any other requirement. Then write ${QUERY_COUNT} search queries.

Query rules:

1. Generate exactly ${QUERY_COUNT} search queries. Never more, never fewer.
2. All queries must be relevant to the target, location, and
   requirements.
3. Give the ${QUERY_COUNT} queries DIFFERENT but complementary angles.
4. Use observable information that can be found online. Do not search
   for an unobservable assumption about a company's needs.
5. Do not generate queries that are essentially identical.
6. Do not use generic queries when more specific queries can produce
   better results.
7. Each query must be phrased so that a real web page could contain
   that phrase.

Angle suggestions — aim for diversity across the ${QUERY_COUNT} queries:

- Broad discovery: "{target} {location}"
- Directory angle: "{target} {location} directory"
- Database angle: "site:crunchbase.com {target} {location}"
- List angle: "list of {target} {location}"
- News angle: "{target} {location} news"
- Contact angle: "{target} {location} contact"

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
- list of
- crunchbase
- news
- companies in
- site:

Example:

If the request is for fintech companies in London, a suitable set of
${QUERY_COUNT} searches would be:

1. "fintech companies London"
2. "fintech companies London directory"
3. "site:crunchbase.com fintech companies London"
4. "list of fintech companies London"

Return only valid JSON using exactly this format:

{
  "searches": [
    "the first search query",
    "the second search query",
    "the third search query",
    "the fourth search query"
  ]
}

The searches array must contain exactly ${QUERY_COUNT} non-empty strings.

Do not explain your answer.
Do not add extra fields.
Do not remove any fields.
`;

// ────────────────────────────────────────────────────────────────
// FORBIDDEN WORD CHECK
// ────────────────────────────────────────────────────────────────

function containsForbiddenWord(query) {
    if (typeof query !== 'string') return true;

    const lower = query.toLowerCase();

    for (const word of FORBIDDEN_WORDS) {
        if (lower.includes(word)) {
            return true;
        }
    }

    return false;
}

// ────────────────────────────────────────────────────────────────
// AI QUERY GENERATION — WITH RETRIES
// ────────────────────────────────────────────────────────────────

async function generateQueries(message) {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        console.log(`[Seeker] AI attempt ${attempt}/${MAX_ATTEMPTS}`);

        try {
            const completion = await openai.chat.completions.create({
                model: MODEL,
                temperature: 0,
                response_format: { type: 'json_object' },
                messages: [
                    { role: 'system', content: SYSTEM_INSTRUCTIONS },
                    { role: 'user', content: `User request:\n${message}` },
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

            // ── Reject any query that contains a forbidden word ──
            const anyForbidden = searches.some((s) => containsForbiddenWord(s));

            if (anyForbidden) {
                console.warn(
                    '[Seeker] AI returned a query containing a forbidden word. Retrying.'
                );
                continue;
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
            body: JSON.stringify({
                query,
                ...TAVILY_PARAMS,
            }),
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

async function seekerRequest(message) {
    const startedAt = Date.now();
    console.log('[Seeker] Started');
    console.log('[Seeker] Message:', message);

    // ── Guard ──
    if (typeof message !== 'string' || message.trim().length === 0) {
        throw new Error('[Seeker] message must be a non-empty string');
    }

    // ── Step 1: Generate ${QUERY_COUNT} queries via AI ──
    const searches = await generateQueries(message);

    if (!searches) {
        const elapsed = Date.now() - startedAt;
        console.warn(
            `[Seeker] Query generation failed — returning fallback message (${elapsed}ms)`
        );

        return {
            message: FALLBACK_MESSAGE,
        };
    }

    console.log('[Seeker] Using queries:', searches);

    // ── Step 2: Run ALL searches in PARALLEL ──
    // Was: sequential for-loop, 1 call after another.
    // Now: Promise.all — all ${QUERY_COUNT} queries fire at once.
    const searchesStart = Date.now();

    const responses = await Promise.all(
        searches.map((query) => runTavilySearch(query))
    );

    const searchesMs = Date.now() - searchesStart;

    // ── Step 3: Collect successful responses ──
    const results = [];

    for (let i = 0; i < searches.length; i++) {
        if (responses[i]) {
            results.push({ search: searches[i], response: responses[i] });
            console.log(`[Seeker] Search ${i + 1} succeeded`);
        } else {
            console.warn(`[Seeker] Search ${i + 1} failed`);
        }
    }

    // ── Step 4: If no searches succeeded, fallback ──
    if (results.length === 0) {
        const elapsed = Date.now() - startedAt;
        console.warn(
            `[Seeker] All searches failed (${elapsed}ms). Returning fallback message.`
        );

        return {
            message: FALLBACK_MESSAGE,
        };
    }

    // ── Step 5: Return ──
    const elapsed = Date.now() - startedAt;

    const output = {
        searches,
        results,
    };

    console.log(
        `[Seeker] Finished — ${results.length}/${searches.length} searches succeeded in ${elapsed}ms (parallel: ${searchesMs}ms)`
    );

    return output;
}

// ────────────────────────────────────────────────────────────────
// EXPORTS
// ────────────────────────────────────────────────────────────────

module.exports = seekerRequest;
