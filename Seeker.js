// ────────────────────────────────────────────────────────────────
// Seeker.js — High-Yield List Discovery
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
const QUERY_COUNT = 6; // The "Sweet Spot" for diversity vs cost

const TAVILY_ENDPOINT = 'https://api.tavily.com/search';
const TAVILY_PARAMS = {
    search_depth: 'basic',
    max_results: 25, // Maximize results per query to find long lists
    topic: 'general',
    include_answer: false,
    include_raw_content: false,
    include_favicon: false,
};

const FALLBACK_MESSAGE = 'Our server is currently experiencing high traffic. Please try again shortly.';

// ────────────────────────────────────────────────────────────────
// AI INSTRUCTIONS — THE "POWERFUL QUERY" ENGINE
// ────────────────────────────────────────────────────────────────

const SYSTEM_INSTRUCTIONS = `
You are a Senior Lead Generation Engineer. Your goal is to find 15-20 HIGH-QUALITY, VERIFIED companies matching a user request.

DO NOT search for general information, news, or blogs. ONLY search for structured lists, directories, and registers where companies are already vetted.

You must generate EXACTLY ${QUERY_COUNT} queries using these specific patterns:

1. ASSOCIATION: "{industry} association members {location}"
   (Target: Industry bodies like "Innovate Finance" or "TechUK")

2. AWARDS: "{industry} awards {location} winners {current_year}"
   (Target: Official award ceremonies like "Fintech Awards London")

3. ACCELERATORS: "{industry} startups {location} accelerator alumni"
   (Target: Y Combinator, Techstars, or local hub alumni lists)

4. REGISTERS: "{location} {industry} regulatory register firms"
   (Target: Official government or body registers like "FCA Register")

5. NICHE DIRECTORY: "top {niche} companies {location} directory"
   (Target: Specialized B2B directories, not Yelp/YellowPages)

6. LOCAL HUB: "{location} tech hub member companies"
   (Target: Local innovation centers or co-working member lists)

CRITICAL RULES:
- Each query MUST include the location if provided.
- NEVER use "news", "blog", "article", "review", or "press release".
- NEVER use "LinkedIn", "Facebook", "Twitter", "Instagram", or "YouTube".
- AVOID "site:crunchbase.com" unless it is the only option for a niche.
- Prioritize queries that return a SINGLE PAGE containing a LIST of many companies.

Return only valid JSON using exactly this format:
{
  "searches": [
    "query 1",
    "query 2",
    "query 3",
    "query 4",
    "query 5",
    "query 6"
  ]
}
`;

// ────────────────────────────────────────────────────────────────
// HELPERS
// ────────────────────────────────────────────────────────────────

function normalizeQuery(q) {
    return typeof q === 'string' ? q.trim().toLowerCase().replace(/\s+/g, ' ') : '';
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

function buildUserContent(message, round, excludeCompanies, previousQueries) {
    let content = `User request:\n${message}`;
    if (round <= 1) return content;

    content += `\n\nThis is search round ${round}. Earlier rounds did not find enough matching companies.`;
    
    if (excludeCompanies.length > 0) {
        content += `\n\nThese companies were ALREADY found. Do not repeat them:\n` + 
                   excludeCompanies.map((n) => `- ${n}`).join('\n');
    }

    if (previousQueries.length > 0) {
        content += `\n\nThese queries were ALREADY used. Do not repeat them:\n` + 
                   previousQueries.map((q) => `- ${q}`).join('\n');
    }

    return content;
}

// ────────────────────────────────────────────────────────────────
// AI QUERY GENERATION
// ────────────────────────────────────────────────────────────────

async function generateQueries(message, options = {}) {
    const round = Number.isInteger(options.round) && options.round > 0 ? options.round : 1;
    const excludeCompanies = cleanStringList(options.excludeCompanies, 40);
    const previousQueries = cleanStringList(options.previousQueries, 24);
    
    const userContent = buildUserContent(message, round, excludeCompanies, previousQueries);

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
            const completion = await openai.chat.completions.create({
                model: MODEL,
                temperature: round > 1 ? 0.5 : 0,
                response_format: { type: 'json_object' },
                messages: [
                    { role: 'system', content: SYSTEM_INSTRUCTIONS },
                    { role: 'user', content: userContent },
                ],
            });

            const content = completion.choices?.[0]?.message?.content;
            if (!content) continue;

            const parsed = JSON.parse(content);
            const searches = Array.isArray(parsed?.searches) 
                ? parsed.searches.filter(s => typeof s === 'string' && s.trim().length > 0).map(s => s.trim())
                : [];

            if (searches.length >= QUERY_COUNT) {
                return searches.slice(0, QUERY_COUNT);
            }
        } catch (error) {
            console.error(`[Seeker] AI attempt ${attempt} failed:`, error.message);
        }
    }
    return null;
}

// ────────────────────────────────────────────────────────────────
// TAVILY SEARCH
// ────────────────────────────────────────────────────────────────

async function runTavilySearch(query) {
    const apiKey = process.env.TAVILY_API_KEY;
    if (!apiKey) return null;

    try {
        const response = await fetch(TAVILY_ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
            body: JSON.stringify({ query, ...TAVILY_PARAMS }),
        });
        if (!response.ok) return null;
        return await response.json();
    } catch (error) {
        return null;
    }
}

// ────────────────────────────────────────────────────────────────
// MAIN FUNCTION
// ────────────────────────────────────────────────────────────────

async function seekerRequest(message, options = {}) {
    const startedAt = Date.now();
    if (typeof message !== 'string' || message.trim().length === 0) {
        throw new Error('[Seeker] message must be a non-empty string');
    }

    const searches = await generateQueries(message, options);
    if (!searches) return { message: FALLBACK_MESSAGE };

    console.log('[Seeker] Using powerful queries:', searches);

    const responses = await Promise.all(searches.map(q => runTavilySearch(q)));
    const results = [];
    
    for (let i = 0; i < searches.length; i++) {
        if (responses[i]) {
            results.push({ search: searches[i], response: responses[i] });
        }
    }

    if (results.length === 0) return { message: FALLBACK_MESSAGE };

    return { 
        searches, 
        results,
        timeMs: Date.now() - startedAt 
    };
}

module.exports = seekerRequest;
