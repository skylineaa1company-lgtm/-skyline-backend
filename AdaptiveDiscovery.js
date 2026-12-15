// AdaptiveDiscovery.js
// Deterministic adaptive refill. Uses unused ICP vocabulary and stops at the
// target-aware viable pool instead of generating eight LLM queries for a 60-
// company pool when the user requested ten results.
'use strict';

const DiscoveryEngine = require('./DiscoveryEngine');
const LeadGenPolicy = require('./LeadGenPolicy');
const { assessIcpFit } = require('./EvidenceExtractor');

function buildAdaptiveQueries(job, maxQueries) {
  const icp = job.icp || {};
  const existingQueries = new Set((job.searchPlan?.queries || []).map(q => String(q.query).toLowerCase().trim()));
  const primary = icp.firmographics?.industries?.primary || '';
  const terms = [...new Set([
    ...(icp.firmographics?.industries?.sub_industries || []),
    ...(icp.search_keywords || []),
    primary
  ].map(s => String(s || '').trim()).filter(Boolean))];
  const places = (icp.firmographics?.locations?.must_have || [])
    .map(l => [l.city, l.state, l.country].filter(Boolean).join(' ')).filter(Boolean);
  const modifiers = ['official website', 'services contact', 'about us'];
  const queries = [];
  for (const term of terms) {
    for (const place of places) {
      for (const modifier of modifiers) {
        const query = `${term} ${place} ${modifier}`.replace(/\s+/g, ' ').trim();
        if (!existingQueries.has(query.toLowerCase()) && !queries.includes(query)) queries.push(query);
      }
    }
  }
  return queries.slice(0, maxQueries);
}

class AdaptiveDiscovery {
  static async run(job, dependencies = {}) {
    const { budget, searchJobRepository, evidenceStore } = dependencies;
    if (!budget?.runSearch) throw new Error('SearchBudget instance is required.');
    if (!searchJobRepository) throw new Error('searchJobRepository is required.');
    const policy = LeadGenPolicy.planFor(dependencies.targetCount || job.requestedCompanyCount || 10);
    const targetPool = Math.min(dependencies.targetPool || policy.adaptivePool, 32);
    const discoveryResult = job?.discoveryResult;
    const existing = discoveryResult?.candidate_pool?.candidates || [];
    if (existing.length >= targetPool) return { status: 'ready', code: 'SUFFICIENT_CANDIDATES', adapted: false, totalCandidates: existing.length };
    if (!budget.canAfford(1, 'adaptive')) return { status: 'ready', code: 'INSUFFICIENT_BUDGET', adapted: false };

    const maxQueries = Math.min(policy.maxAdaptiveQueries, budget.phaseRemaining('adaptive'));
    const queries = buildAdaptiveQueries(job, maxQueries);
    if (!queries.length) return { status: 'ready', code: 'NO_ADAPTIVE_QUERIES', adapted: false };

    const byDomain = new Map(existing.map(c => [c.domain, c]));
    const byUrl = new Map(existing.map(c => [c.normalized_url, c]));
    let added = 0, rejected = 0, duplicates = 0, searchesUsed = 0;
    for (const query of queries) {
      if (byDomain.size >= targetPool || !budget.canAfford(1, 'adaptive')) break;
      const resp = await budget.runSearch({ query, phase: 'adaptive', maxResults: 8 });
      if (resp.refused || !resp.ok) { if (resp.refused) break; continue; }
      if (!resp.cached) searchesUsed++;
      evidenceStore?.rememberQuery(query, resp.results || []);
      const pseudoQuery = { expected_source_type: 'company_website', query_id: `adaptive_${searchesUsed}` };
      for (const result of resp.results || []) {
        if (byDomain.size >= targetPool) break;
        const candidate = DiscoveryEngine.extractCandidate(result, pseudoQuery, pseudoQuery.query_id);
        if (!candidate) { rejected++; continue; }
        const fit = assessIcpFit({ icp: job.icp, text: candidate.source_snippet, candidateName: candidate.company_name, domain: candidate.domain });
        if (fit.matched_exclusions.length) { rejected++; continue; }
        candidate.discovery_fit = { score: fit.score, matched_terms: fit.matched_terms, evidence_excerpt: fit.evidence_excerpt };
        const previous = byDomain.get(candidate.domain) || byUrl.get(candidate.normalized_url);
        if (previous) {
          duplicates++;
          if (candidate.source_snippet && !previous.source_snippet.includes(candidate.source_snippet)) previous.source_snippet = `${previous.source_snippet}\n${candidate.source_snippet}`.slice(0, 2400);
          evidenceStore?.addCandidate(previous);
          continue;
        }
        candidate.source_type = 'adaptive_discovery';
        byDomain.set(candidate.domain, candidate);
        byUrl.set(candidate.normalized_url, candidate);
        evidenceStore?.addCandidate(candidate);
        added++;
      }
    }

    const merged = Array.from(byDomain.values())
      .sort((a, b) => ((b.discovery_fit?.score || 0) + (b.discovery_score || 0) * 20) - ((a.discovery_fit?.score || 0) + (a.discovery_score || 0) * 20))
      .slice(0, targetPool);
    const updated = {
      ...discoveryResult,
      candidate_pool: { ...discoveryResult.candidate_pool, unique_candidates: merged.length, candidates: merged, adaptive_candidates_added: (discoveryResult.candidate_pool?.adaptive_candidates_added || 0) + added, adaptive_results_rejected: rejected },
      search_usage: { ...discoveryResult.search_usage, adaptive_searches_used: (discoveryResult.search_usage?.adaptive_searches_used || 0) + searchesUsed, credits_spent_so_far: budget.spent },
      updatedAt: new Date().toISOString()
    };
    await searchJobRepository.updateDiscoveryResult(job.jobId, { discoveryResult: updated, searchBudget: budget.toJSON() });
    return { status: 'ready', code: added ? 'ADAPTIVE_DISCOVERY_COMPLETE' : 'NO_NEW_CANDIDATES', adapted: searchesUsed > 0, newCandidatesAdded: added, totalCandidates: merged.length };
  }
}

AdaptiveDiscovery.buildAdaptiveQueries = buildAdaptiveQueries;
module.exports = AdaptiveDiscovery;
