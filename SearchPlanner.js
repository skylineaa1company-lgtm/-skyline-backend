// SearchPlanner.js
// Deterministic, target-aware query planning. The ICP has already been parsed
// into industries, synonyms, locations and exclusions; a second LLM call to
// paraphrase it wasted tokens and generated source types Discovery blocks.
'use strict';

const SearchJob = require('./SearchJob');
const LeadGenPolicy = require('./LeadGenPolicy');

const PROMPT_VERSION = 'planner_v5_deterministic';

function clean(value) { return String(value || '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim(); }
function unique(values) { return [...new Set(values.map(clean).filter(Boolean))]; }

function locationsOf(icp) {
  return (icp?.firmographics?.locations?.must_have || []).filter(l => l && (l.city || l.country));
}

function buildDeterministicPlan(job) {
  const icp = job.icp;
  const policy = LeadGenPolicy.planFor(job.requestedCompanyCount || job.targetCount || 10);
  const primary = clean(icp.firmographics?.industries?.primary);
  const subs = unique(icp.firmographics?.industries?.sub_industries || []);
  const keywords = unique(icp.search_keywords || []).filter(k => k.toLowerCase() !== primary.toLowerCase());
  const locations = locationsOf(icp);
  const locationPhrases = unique(locations.map(l => [l.city, l.state, l.country].filter(Boolean).map(clean).join(' ')));
  const exclusions = unique(icp.exclusions || []);
  const intents = unique([
    primary,
    ...subs,
    ...keywords.filter(k => k.split(/\s+/).length <= 6),
    primary && `${primary} services`,
    primary && `${primary} company`
  ]);

  const candidates = [];
  for (const intent of intents) {
    for (const location of locationPhrases) {
      candidates.push({ query: `${intent} ${location}`, intent, location });
    }
  }
  const seen = new Set();
  const selected = [];
  // Interleave intents across locations instead of exhausting one city first.
  for (let round = 0; round < locationPhrases.length && selected.length < policy.discoveryQueries; round++) {
    for (const intent of intents) {
      if (selected.length >= policy.discoveryQueries) break;
      const item = candidates.find(c => c.intent === intent && c.location === locationPhrases[round]);
      if (!item) continue;
      const key = item.query.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      selected.push({
        query_id: `q_${String(selected.length + 1).padStart(2, '0')}`,
        query: item.query,
        purpose: `Find official company websites matching ${item.intent} in ${item.location}`,
        priority: selected.length < 3 ? 'high' : 'medium',
        expected_source_type: 'company_website',
        negative_keywords: exclusions,
        max_results: 8
      });
    }
  }

  return {
    strategy: 'High-yield official-site discovery with target-aware adaptive expansion',
    max_candidates: policy.discoveryPool,
    max_searches: selected.length,
    stop_condition: `Stop initial discovery at ${policy.discoveryPool} unique plausible official domains; expand only if research needs more finalists`,
    queries: selected,
    source_priority: ['company_website'],
    exclusions: exclusions.length ? exclusions : ['directory listings', 'job boards', 'social media profiles'],
    phase_budgets: {
      discovery: selected.length,
      coreProfiling: Math.round(policy.apiCreditCap * 0.45),
      contactRescue: Math.round(policy.apiCreditCap * 0.25),
      decisionMaker: Math.round(policy.apiCreditCap * 0.12),
      fieldRepairAndReserves: policy.apiCreditCap
    },
    success_criteria: {
      minimum_unique_candidates: policy.minimumDiscoveryPool,
      minimum_strong_candidates: policy.target + 2,
      required_evidence: icp.match_evidence_required || []
    },
    requested_target: policy.target,
    planner_mode: 'deterministic'
  };
}

class SearchPlanner {
  static async plan(job) {
    if (!job?.jobId || !job?.icp) {
      return { status: 'failed', code: 'INVALID_JOB', message: 'A valid ICP is required before search planning.' };
    }
    const locations = locationsOf(job.icp);
    if (!locations.length) {
      await SearchJob.updateOne({ jobId: job.jobId }, { $set: {
        status: 'needs_location', planningStatus: 'needs_location', failureReason: 'LOCATION_REQUIRED',
        promptVersion: PROMPT_VERSION, modelVersion: 'deterministic', updatedAt: new Date()
      } });
      return { status: 'needs_location', code: 'LOCATION_REQUIRED', message: 'Please add a location to your search.' };
    }

    const plan = buildDeterministicPlan(job);
    if (!plan.queries.length) {
      return { status: 'failed', code: 'SEARCH_PLAN_GENERATION_FAILED', message: 'No usable industry or search terms were found in the brief.' };
    }
    const updateResult = await SearchJob.updateOne(
      { jobId: job.jobId, status: 'ready' },
      { $set: { status: 'ready', searchPlan: plan, planningStatus: 'ready', promptVersion: PROMPT_VERSION, modelVersion: 'deterministic', updatedAt: new Date() } }
    );
    if (updateResult.matchedCount === 0) {
      return { status: 'failed', code: 'JOB_NOT_FOUND', message: 'The research job could not be updated.' };
    }
    return { status: 'ready', code: 'SEARCH_PLAN_READY', plan };
  }
}

SearchPlanner.buildDeterministicPlan = buildDeterministicPlan;
module.exports = SearchPlanner;
