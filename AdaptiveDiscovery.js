// AdaptiveDiscovery.js
// Layer 3.5: Intelligent re-search when initial discovery yields too few candidates.
// Ensures Rule 1 (10 companies) is met by adapting search strategy dynamically.

'use strict';

const OpenAI = require('openai');

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const MODEL = 'gpt-4o-mini';

const MIN_CANDIDATES_THRESHOLD = 15; // Below this, trigger adaptive re-search
const MAX_ADAPTIVE_SEARCHES = 5;     // Max extra searches allowed

/**
 * Generates broadened search queries based on what failed in the first round.
 */
async function generateAdaptiveQueries(originalQuery, icp, failedCandidateCount, budgetRemaining) {
  if (budgetRemaining < 3) return []; // Not enough budget for adaptive search

  const maxQueries = Math.min(MAX_ADAPTIVE_SEARCHES, Math.floor(budgetRemaining / 3));

  try {
    const completion = await openai.chat.completions.create({
      model: MODEL,
      temperature: 0.3,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: `You are a search strategist. The initial search for "${originalQuery}" found too few valid companies (${failedCandidateCount} rejected as junk).

Generate ${maxQueries} NEW search queries that will find REAL COMPANIES (not articles, lists, or freelancers).

RULES:
1. Broaden the geographic scope if the original was city-specific (e.g., Brussels → Belgium).
2. Use alternative industry terms (e.g., "marketing agency" → "digital studio", "creative firm", "brand consultancy").
3. Include directory-targeted queries (site:clutch.co, site:sortlist.com).
4. NEVER generate queries that would return articles, guides, or list pages.
5. Each query must target a specific company website, not content.
6. Return ONLY valid JSON: { "queries": ["query1", "query2"] }`
        },
        {
          role: 'user',
          content: `Original query: ${originalQuery}
ICP industry: ${icp?.firmographics?.industries?.primary || 'marketing'}
ICP locations: ${JSON.stringify(icp?.firmographics?.locations?.must_have || [])}
Failed candidates: ${failedCandidateCount}
Max new queries: ${maxQueries}`
        }
      ]
    });

    const parsed = JSON.parse(completion.choices?.[0]?.message?.content || '{}');
    return Array.isArray(parsed.queries) ? parsed.queries.slice(0, maxQueries) : [];
  } catch (err) {
    console.error('[AdaptiveDiscovery] Query generation failed:', err.message);
    return [];
  }
}

class AdaptiveDiscovery {
  /**
   * @param {object} job
   * @param {object} dependencies
   * @param {SearchBudget} dependencies.budget
   * @param {object} dependencies.searchJobRepository
   */
  static async run(job, dependencies = {}) {
    const { budget, searchJobRepository } = dependencies;

    if (!budget || !searchJobRepository) {
      throw new Error('budget and searchJobRepository are required.');
    }

    const discoveryResult = job?.discoveryResult;
    const candidateCount = discoveryResult?.candidate_pool?.unique_candidates || 0;
    const invalidRejected = discoveryResult?.candidate_pool?.invalid_results_rejected || 0;

    // Only trigger if we don't have enough candidates AND there's budget left
    if (candidateCount >= MIN_CANDIDATES_THRESHOLD) {
      console.log('[AdaptiveDiscovery] Sufficient candidates, skipping adaptive search', {
        candidateCount, threshold: MIN_CANDIDATES_THRESHOLD
      });
      return { status: 'ready', code: 'SUFFICIENT_CANDIDATES', adapted: false };
    }

    if (!budget.canAfford(3)) {
      console.warn('[AdaptiveDiscovery] Insufficient budget for adaptive search', {
        remaining: budget.remaining()
      });
      return { status: 'ready', code: 'INSUFFICIENT_BUDGET', adapted: false };
    }

    console.log('[AdaptiveDiscovery] Triggering adaptive re-search', {
      jobId: job.jobId,
      currentCandidates: candidateCount,
      invalidRejected,
      budgetRemaining: budget.remaining()
    });

    const adaptiveQueries = await generateAdaptiveQueries(
      job.query,
      job.icp,
      invalidRejected,
      budget.remaining()
    );

    if (adaptiveQueries.length === 0) {
      return { status: 'ready', code: 'NO_ADAPTIVE_QUERIES', adapted: false };
    }

    console.log('[AdaptiveDiscovery] Generated adaptive queries:', adaptiveQueries);

    // Execute adaptive queries through the budget ledger
    const newCandidates = [];
    const existingDomains = new Set(
      (discoveryResult?.candidate_pool?.candidates || []).map(c => c.domain)
    );

    for (const query of adaptiveQueries) {
      if (!budget.canAfford(1)) break;

      const response = await budget.runSearch({
        query,
        phase: 'adaptive_discovery',
        maxResults: 10
      });

      if (!response.ok || response.refused) continue;

      for (const result of response.results) {
        const url = result?.url;
        if (!url) continue;

        let domain;
        try {
          domain = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
        } catch { continue; }

        // Skip duplicates
        if (existingDomains.has(domain)) continue;
        existingDomains.add(domain);

        // Basic validity check — skip obvious non-company URLs
        const title = (result.title || '').toLowerCase();
        if (title.includes('how to') || title.includes('guide') ||
            title.includes('best ') && title.includes(' agencies') ||
            title.includes('list of') || title.includes('vs ')) {
          continue;
        }

        newCandidates.push({
          candidate_id: `adapt_${require('crypto').randomUUID()}`,
          company_name: (result.title || '').split(' - ')[0].split(' | ')[0].trim(),
          website: `https://${domain}`,
          domain,
          normalized_url: url,
          source_url: url,
          source_snippet: result.content || '',
          source_type: 'adaptive_discovery',
          discovery_score: result.score || 0.3,
          status: 'candidate',
          discovered_at: new Date().toISOString()
        });
      }
    }

    console.log('[AdaptiveDiscovery] Adaptive search complete', {
      newCandidates: newCandidates.length,
      creditsSpent: budget.spent
    });

    if (newCandidates.length === 0) {
      return { status: 'ready', code: 'NO_NEW_CANDIDATES', adapted: true };
    }

    // Merge adaptive candidates into the existing discovery result
    const mergedCandidates = [
      ...(discoveryResult?.candidate_pool?.candidates || []),
      ...newCandidates
    ];

    const updatedDiscoveryResult = {
      ...discoveryResult,
      candidate_pool: {
        ...discoveryResult.candidate_pool,
        unique_candidates: mergedCandidates.length,
        candidates: mergedCandidates,
        adaptive_candidates_added: newCandidates.length
      },
      updatedAt: new Date().toISOString()
    };

    await searchJobRepository.updateDiscoveryResult(job.jobId, {
      discoveryResult: updatedDiscoveryResult,
      searchBudget: budget.toJSON()
    });

    return {
      status: 'ready',
      code: 'ADAPTIVE_DISCOVERY_COMPLETE',
      adapted: true,
      newCandidatesAdded: newCandidates.length,
      totalCandidates: mergedCandidates.length
    };
  }
}

module.exports = AdaptiveDiscovery;
