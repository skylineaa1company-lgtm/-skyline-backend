// ────────────────────────────────────────────────────────────────
// Seeker.js — Site-Specific High-Yield Discovery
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
const QUERY_COUNT = 6;

const TAVILY_ENDPOINT = 'https://api.tavily.com/search';
const TAVILY_PARAMS = {
    search_depth: 'basic',
    max_results: 25,
    topic: 'general',
    include_answer: false,
    include_raw_content: false,
    include_favicon: false,
};

const FALLBACK_MESSAGE = 'Our server is currently experiencing high traffic. Please try again shortly.';

// ────────────────────────────────────────────────────────────────
// AI INSTRUCTIONS — THE "SITE-SPECIFIC" ENGINE
// ────────────────────────────────────────────────────────────────

const SYSTEM_INSTRUCTIONS = `
You are a Senior Lead Generation Engineer. Your goal is to find 15-20 HIGH-QUALITY companies by searching specific, trusted directories and registers.

DO NOT perform general web searches. You MUST use the "site:" operator to target specific high-trust sources.

Generate EXACTLY ${QUERY_COUNT} queries using these templates:

1. ASSOCIATION: "site:innovatefinance.com member directory {location}"
   (Or other major industry bodies like "techuk.org")

2. ACCELERATOR: "site:ycombinator.com companies {industry} {location}"
   (Or "site:techstars.com", "site:seedcamp.com")

3. GOVERNMENT/REGULATOR: "site:fca.org.uk register {industry} firms {location}"
   (Or local government business registers)

4. AWARDS: "site:fintechawardslondon.com winners {year}"
   (Target official award ceremony archives)

5. TECH HUB: "site:level39.co members {industry}"
   (Or local innovation hubs like "site:stationf.co")

6. NICHE DIRECTORY: "site:crunchbase.com {industry} companies {location}"
   (Use Crunchbase only as a last resort for niche lists)

CRITICAL RULES:
- Every query MUST start with "site:" followed by a trusted domain.
- NEVER use general terms like "news", "blog", or "article".
- NEVER use social media sites (LinkedIn, Twitter, etc.).
- If the user's location is not specified, use "UK" or "Global" as a default for these sites.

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

    console.log('[Seeker] Using site-specific queries:', searches);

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
