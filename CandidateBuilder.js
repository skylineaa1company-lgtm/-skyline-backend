// ────────────────────────────────────────────────────────────────
// CandidateBuilder.js — List-Aware Extraction
// ────────────────────────────────────────────────────────────────
'use strict';

const OpenAI = require('openai');
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const MODEL = 'gpt-4o-mini';
const MAX_ATTEMPTS = 4;

const SYSTEM_INSTRUCTIONS = `
You are an expert Data Extraction Engineer. You are given search results from specific, trusted directories (e.g., Association members, Award winners).

Your task is to extract a list of COMPANIES from these results.

RULES:
1. IDENTIFY COMPANIES: Look for business names in titles and snippets.
2. EXTRACT DOMAINS: 
   - If a snippet contains a link to an external website (NOT the directory site), use it as 'likelyDomain'.
   - Example: If searching 'site:innovatefinance.com', and you see a link to 'revolut.com', use 'revolut.com'.
   - If no external link is found, set 'likelyDomain' to null.
3. IGNORE JUNK: Do not extract the directory itself (e.g., do not extract "Innovate Finance" as a company).
4. DEDUPLICATE: If a company appears multiple times, keep only the one with the highest score.

Return ONLY valid JSON:
{
  "companies": [
    {
      "name": "Company Name",
      "snippet": "Short description...",
      "sourceUrl": "https://...",
      "likelyDomain": "https://company.com" or null,
      "score": 9
    }
  ]
}
`;

async function candidateBuilderRequest(seekerOutput, message) {
    const startedAt = Date.now();
    console.log('[CandidateBuilder] Started');

    if (!seekerOutput || typeof seekerOutput.message === 'string') {
        return { message: seekerOutput?.message || 'No data' };
    }

    const results = seekerOutput.results || [];
    if (results.length === 0) return { companies: [] };

    // Flatten all search results into one payload for the AI
    const allSnippets = [];
    results.forEach(r => {
        if (r.response?.results) {
            r.response.results.forEach(res => {
                allSnippets.push({
                    title: res.title,
                    url: res.url,
                    content: res.content || res.snippet || ''
                });
            });
        }
    });

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
            const completion = await openai.chat.completions.create({
                model: MODEL,
                temperature: 0,
                response_format: { type: 'json_object' },
                messages: [
                    { role: 'system', content: SYSTEM_INSTRUCTIONS },
                    { role: 'user', content: `Extract companies from these directory results:\n${JSON.stringify(allSnippets)}` },
                ],
            });

            const content = completion.choices?.[0]?.message?.content;
            if (!content) continue;

            const parsed = JSON.parse(content);
            const companies = Array.isArray(parsed?.companies) ? parsed.companies : [];
            
            console.log(`[CandidateBuilder] Extracted ${companies.length} candidates`);
            return { companies, timeMs: Date.now() - startedAt };

        } catch (error) {
            console.error(`[CandidateBuilder] Attempt ${attempt} failed:`, error.message);
        }
    }

    return { companies: [], timeMs: Date.now() - startedAt };
}

module.exports = candidateBuilderRequest;
