// ────────────────────────────────────────────────────────────────
// Free.js — Orchestrator (Layers 1–6)
// ────────────────────────────────────────────────────────────────
'use strict';

const RequestValidator = require('./RequestValidator');
const IcpBuilder = require('./IcpBuilder');
const SearchPlanner = require('./SearchPlanner');
const DiscoveryEngine = require('./DiscoveryEngine');
const DeduplicationEngine = require('./DeduplicationEngine');
const IcpScreener = require('./IcpScreener');
const SearchHistory = require('./SearchHistory');

// Mock Dependencies
const quotaService = { reserveSearch: async () => ({ success: true }) };
const jobRepository = { 
  createJob: async (job) => await SearchHistory.findOneAndUpdate({ job_id: job.job_id }, job, { upsert: true }),
  updateDiscoveryResult: async (id, data) => await SearchHistory.findOneAndUpdate({ job_id: id }, data),
  updateDeduplicationResult: async (id, data) => await SearchHistory.findOneAndUpdate({ job_id: id }, data),
  updateScreeningResult: async (id, data) => await SearchHistory.findOneAndUpdate({ job_id: id }, data)
};

async function generateFreeResponse(message, history, userProfile, onProgress, options = {}, onStage = () => {}, userId = null, query = null) {
  
  // --- LAYERS 1–5 (Validation through Deduplication) ---
  const validation = await RequestValidator.validate(message || query, { id: userId, plan_id: 'free' }, { quotaService, jobRepository });
  if (validation.status !== 'valid') return { reply: validation.message, meta: { status: validation.status } };

  const icpResult = await IcpBuilder.build(validation.job);
  if (icpResult.status !== 'ready') return { reply: icpResult.message, meta: { status: icpResult.status } };

  const planResult = await SearchPlanner.plan({ ...validation.job, icp: icpResult.icp });
  if (planResult.status !== 'ready') return { reply: planResult.message, meta: { status: planResult.status } };

  const discoveryResult = await DiscoveryEngine.discover({ ...validation.job, search_plan: planResult.plan }, { searchHistoryRepository: jobRepository });
  if (discoveryResult.status !== 'ready') return { reply: discoveryResult.message, meta: { status: discoveryResult.status } };

  const fullJobAfterDiscovery = await SearchHistory.findOne({ job_id: validation.job.job_id });
  const dedupResult = await DeduplicationEngine.deduplicate(fullJobAfterDiscovery, { searchHistoryRepository: jobRepository });
  if (dedupResult.status !== 'ready') return { reply: 'Deduplication failed.', meta: { status: 'failed' } };

  const fullJobAfterDedup = await SearchHistory.findOne({ job_id: validation.job.job_id });

  // --- LAYER 6: ICP SCREENING ---
  const screeningResult = await IcpScreener.screen({ ...fullJobAfterDedup, icp: icpResult.icp }, { searchHistoryRepository: jobRepository });
  
  if (screeningResult.status !== 'ready') {
    return { reply: 'Screening failed.', meta: { status: 'failed' } };
  }

  // --- END OF LAYER 6 ---
  
  return { 
    reply: `✅ Screening complete. ${screeningResult.approved_count} companies approved for deep research.`, 
    meta: { status: 'screening_complete', jobId: validation.job.job_id } 
  };
}

module.exports = { generateFreeResponse };
