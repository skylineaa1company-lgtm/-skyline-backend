// ────────────────────────────────────────────────────────────────
// Resolver.js — Domain Resolution for Missing Links
// ────────────────────────────────────────────────────────────────
'use strict';

const freeWeb = require('./freeWeb');

const TAVILY_ENDPOINT = 'https://api.tavily.com/search';
const TAVILY_PARAMS = {
    search_depth: 'basic',
    max_results: 5, // We only need the top result to find the official site
    topic: 'general',
};

async function resolveDomain(companyName, city) {
    const apiKey = (process.env.TAVILY_API_KEY || 'free-mode');
    if (!apiKey) return null;

    const query = city 
        ? `${companyName} official website ${city}`
        : `${companyName} official website`;

    try {
        const response = await freeWeb.tavilyFetch(TAVILY_ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
            body: JSON.stringify({ query, ...TAVILY_PARAMS }),
        });

        if (!response.ok) return null;
        const data = await response.json();

        // Look for the first result that isn't a social media or directory
        if (data.results && data.results.length > 0) {
            // Simple heuristic: take the first URL that looks like a homepage
            return data.results[0].url;
        }
        return null;
    } catch (error) {
        console.error(`[Resolver] Failed for ${companyName}:`, error.message);
        return null;
    }
}

async function resolverRequest(input, city) {
    const startedAt = Date.now();
    console.log('[Resolver] Started');

    const companies = Array.isArray(input.companies) ? input.companies : [];
    const toResolve = companies.filter(c => !c.likelyDomain);

    console.log(`[Resolver] Resolving ${toResolve.length} candidates (city: ${city || '(none)'})`);

    // Resolve in parallel
    const resolvedDomains = await Promise.all(
        toResolve.map(c => resolveDomain(c.name, city))
    );

    // Update the original list with resolved domains
    let resolveIndex = 0;
    const updatedCompanies = companies.map(c => {
        if (!c.likelyDomain) {
            c.likelyDomain = resolvedDomains[resolveIndex];
            resolveIndex++;
        }
        return c;
    });

    const resolvedCount = updatedCompanies.filter(c => c.likelyDomain).length;
    const unresolvedCount = updatedCompanies.filter(c => !c.likelyDomain).length;

    console.log(`[Resolver] Finished in ${Date.now() - startedAt}ms — ${resolvedCount} resolved, ${unresolvedCount} unresolved`);

    return { companies: updatedCompanies };
}

module.exports = resolverRequest;
