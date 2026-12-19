// AdaptiveDiscovery.js
// v6 — REPAIR: routes every result through DiscoveryEngine.extractCandidate().
// The old inline check let Wikipedia categories and "Top 10" listicles past
// every filter, and they displaced real companies in the shortlist.
'use strict';

const { mapLimit } = require('./concurrency');

const OpenAI = require('openai');
const DiscoveryEngine = require('./DiscoveryEngine');

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const MODEL = 'gpt-4o-mini';

const MIN_POOL_THRESHOLD = 40;
const MAX_ADAPTIVE_QUERIES = 8;
const TARGET_POOL = 60;

async function generateQueries(originalQuery, icp, currentCount, maxQueries) {
  const industry = icp?.firmographics?.industries?.primary || 'companies';
  const locations = icp?.firmographics?.locations?.must_have || [];
  const place = locations
    .map(l => [l.city, l.country].filter(Boolean).join(', '))
    .filter(Boolean)
    .join('; ');

  try {
    const completion = await openai.chat.completions.create({
      model: MODEL,
      temperature: 0.4,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: `You write web search queries that surface INDIVIDUAL COMPANY WEBSITES.

Hard rules:
- Never write queries whose natural results are listicles, rankings, "top N",
  "best of", directories, associations, trade shows, schools, or news articles.
- Never use site: on wikipedia, clutch, sortlist, builtin, medium, reddit, or any
  aggregator. Those return lists, not companies.
- Prefer queries a company would rank its OWN homepage for: service + place,
  product + place, brand + "official site".
- Vary the vocabulary: synonyms for the industry, adjacent specialisms,
  neighbouring cities within the same country.
- Keep the geography inside the requested country.

Return JSON only: { "queries": ["...", "..."] }`
        },
        {
          role: 'user',
          content: `Original request: ${originalQuery}
Industry: ${industry}
Location: ${place || 'not specified'}
Companies found so far: ${currentCount}
Write ${maxQueries} queries.`
        }
      ]
    });

    const parsed = JSON.parse(completion.choices?.[0]?.message?.content || '{}');
    const queries = Array.isArray(parsed.queries) ? parsed.queries : [];
    return queries
      .filter(q => typeof q === 'string' && q.trim())
      .filter(q => !/\b(top|best)\s+\d+\b/i.test(q))
      .filter(q => !/site:(wikipedia|clutch|sortlist|builtin|medium|reddit)/i.test(q))
      .slice(0, maxQueries);
  } catch (err) {
    console.error('[AdaptiveDiscovery] Query generation failed:', err.message);
    return [];
  }
}

class AdaptiveDiscovery {
  static async run(job, dependencies = {}) {
    const { budget, searchJobRepository } = dependencies;
    const targetPool = Math.max(TARGET_POOL, Number(dependencies.targetPool) || 0);
    const force = Boolean(dependencies.force);
    const widen = Boolean(dependencies.widen);
    if (!budget?.runSearch) throw new Error('SearchBudget instance is required.');
    if (!searchJobRepository) throw new Error('searchJobRepository is required.');

    const discoveryResult = job?.discoveryResult;
    const existing = discoveryResult?.candidate_pool?.candidates || [];
    const currentCount = existing.length;

    if (!force && currentCount >= MIN_POOL_THRESHOLD) {
      console.log('[AdaptiveDiscovery] Pool sufficient, skipping', { currentCount });
      return { status: 'ready', code: 'SUFFICIENT_CANDIDATES', adapted: false };
    }

    if (!budget.canAfford(3)) {
      console.warn('[AdaptiveDiscovery] Insufficient budget', { remaining: budget.remaining() });
      return { status: 'ready', code: 'INSUFFICIENT_BUDGET', adapted: false };
    }

    const affordable = Math.min(MAX_ADAPTIVE_QUERIES, budget.remaining() - 2);
    if (affordable < 1) {
      return { status: 'ready', code: 'INSUFFICIENT_BUDGET', adapted: false };
    }

    console.log('[AdaptiveDiscovery] Triggering', {
      jobId: job.jobId, currentCount, threshold: MIN_POOL_THRESHOLD, budgetRemaining: budget.remaining()
    });

    let queries = await generateQueries(job.query, job.icp, currentCount, affordable);
    if (widen) {
      const fg = job.icp?.firmographics || {};
      const ind = fg.industry || job.icp?.industry || 'companies';
      const city = fg.city || job.icp?.city || 'the city';
      const wideShapes = [
        `best ${ind} in ${city}`, `top ${ind} companies in ${city}`,
        `${ind} directory ${city}`, `${city} ${ind} list`, `award winning ${ind} in ${city}`
      ];
      queries = [...new Set([...queries, ...wideShapes])];
    }
    if (queries.length === 0) {
      return { status: 'ready', code: 'NO_ADAPTIVE_QUERIES', adapted: false };
    }

    console.log('[AdaptiveDiscovery] Queries:', queries);

    const byDomain = new Map(existing.map(c => [c.domain, c]));
    const byUrl = new Map(existing.map(c => [c.normalized_url, c]));
    let added = 0, rejected = 0, duplicates = 0, searchesUsed = 0;

    const { mapLimit } = require('./concurrency');
    let poolFull = false;
    await mapLimit(queries, 3, async (query) => {
      if (poolFull) return;
      if (byDomain.size >= targetPool) { poolFull = true; return; }
      if (!budget.canAfford(1)) { poolFull = true; return; }

      const resp = await budget.runSearch({
        query, phase: 'adaptive_discovery', maxResults: 10
      });
      if (resp.refused) { poolFull = true; return; }
      if (!resp.ok) return;
      searchesUsed++;

      const pseudoQuery = { expected_source_type: 'company_website', query_id: `adaptive_${searchesUsed}` };

      for (const result of resp.results || []) {
        if (byDomain.size >= targetPool) { poolFull = true; return; }

        // SAME filter as primary discovery. No bypass.
        const candidate = DiscoveryEngine.extractCandidate(result, pseudoQuery, pseudoQuery.query_id);
        if (!candidate) { rejected++; continue; }

        if (byDomain.has(candidate.domain) || byUrl.has(candidate.normalized_url)) {
          duplicates++;
          continue;
        }

        candidate.source_type = 'adaptive_discovery';
        byDomain.set(candidate.domain, candidate);
        byUrl.set(candidate.normalized_url, candidate);
        added++;
      }
    });

    console.log('[AdaptiveDiscovery] Complete', {
      added, rejected, duplicates, searchesUsed, poolSize: byDomain.size, creditsSpent: budget.spent
    });

    if (added === 0) {
      await searchJobRepository.updateDiscoveryResult(job.jobId, { searchBudget: budget.toJSON() });
      return { status: 'ready', code: 'NO_NEW_CANDIDATES', adapted: true, newCandidatesAdded: 0 };
    }

    const merged = Array.from(byDomain.values())
      .sort((a, b) => (b.discovery_score || 0) - (a.discovery_score || 0))
      .slice(0, targetPool);

    const updated = {
      ...discoveryResult,
      candidate_pool: {
        ...discoveryResult.candidate_pool,
        unique_candidates: merged.length,
        candidates: merged,
        adaptive_candidates_added: added,
        adaptive_results_rejected: rejected
      },
      search_usage: {
        ...discoveryResult.search_usage,
        adaptive_searches_used: searchesUsed,
        credits_spent_so_far: budget.spent
      },
      updatedAt: new Date().toISOString()
    };

    await searchJobRepository.updateDiscoveryResult(job.jobId, {
      discoveryResult: updated, searchBudget: budget.toJSON()
    });

    return {
      status: 'ready',
      code: 'ADAPTIVE_DISCOVERY_COMPLETE',
      adapted: true,
      newCandidatesAdded: added,
      totalCandidates: merged.length
    };
  }
}

module.exports = AdaptiveDiscovery;
