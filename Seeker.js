// ────────────────────────────────────────────────────────────────
// Seeker.js — Site-Specific High-Yield Discovery
// ────────────────────────────────────────────────────────────────
'use strict';

const freeWeb = require('./freeWeb');

const OpenAI = require('openai');

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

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

const SYSTEM_INSTRUCTIONS = `
You are a Senior Lead Generation Engineer. Your goal is to find 15-20 HIGH-QUALITY companies by searching specific, trusted directories and registers.

DO NOT perform general web searches. You MUST use the "site:" operator to target specific high-trust sources.

Generate EXACTLY ${QUERY_COUNT} queries using these templates:

1. ASSOCIATION: "site:innovatefinance.com member directory {location}"
2. ACCELERATOR: "site:ycombinator.com companies {industry} {location}"
3. GOVERNMENT: "site:fca.org.uk register {industry} firms {location}"
4. AWARDS: "site:fintechawardslondon.com winners {year}"
5. TECH HUB: "site:level39.co members {industry}"
6. NICHE DIRECTORY: "site:crunchbase.com {industry} companies {location}"

CRITICAL RULES:
- Every query MUST start with "site:" followed by a trusted domain.
- NEVER use general terms like "news", "blog", or "article".
- NEVER use social media sites (LinkedIn, Twitter, etc.).

Return only valid JSON:
{
  "searches": ["query 1", "query 2", "query 3", "query 4", "query 5", "query 6"]
}
`;

async function generateQueries(message, options = {}) {
    const round = Number.isInteger(options.round) && options.round > 0 ? options.round : 1;
    const userContent = `User request:\n${message}`;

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

            if (searches.length >= QUERY_COUNT) return searches.slice(0, QUERY_COUNT);
        } catch (error) {
            console.error(`[Seeker] AI attempt ${attempt} failed:`, error.message);
        }
    }
    return null;
}

async function runTavilySearch(query) {
    const apiKey = (process.env.TAVILY_API_KEY || 'free-mode');
    if (!apiKey) return null;
    try {
        const response = await freeWeb.tavilyFetch(TAVILY_ENDPOINT, {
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

async function seekerRequest(message, options = {}) {
    if (typeof message !== 'string' || message.trim().length === 0) throw new Error('Invalid message');
    
    const searches = await generateQueries(message, options);
    if (!searches) return { message: FALLBACK_MESSAGE };

    console.log('[Seeker] Using site-specific queries:', searches);
    const responses = await Promise.all(searches.map(q => runTavilySearch(q)));
    
    const results = [];
    for (let i = 0; i < searches.length; i++) {
        if (responses[i]) results.push({ search: searches[i], response: responses[i] });
    }

    return results.length > 0 ? { searches, results } : { message: FALLBACK_MESSAGE };
}

module.exports = seekerRequest;
