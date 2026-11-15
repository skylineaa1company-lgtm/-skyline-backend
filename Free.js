// ────────────────────────────────────────────────────────────────
// Free.js — Orchestrator (Layers 1–5)
// ────────────────────────────────────────────────────────────────
'use strict';

const RequestValidator = require('./RequestValidator');
const IcpBuilder = require('./IcpBuilder');
const SearchPlanner = require('./SearchPlanner');
const DiscoveryEngine = require('./DiscoveryEngine');
const DeduplicationEngine = require('./DeduplicationEngine');
const SearchHistory = require('./SearchHistory');

// Mock Dependencies
const quotaService = { reserveSearch: async () => ({ success: true }) };
const jobRepository = { 
  createJob: async (job) => await SearchHistory.findOneAndUpdate({ job_id: job.job_id }, job, { upsert: true }),
  updateDiscoveryResult: async (id, data) => await SearchHistory.findOneAndUpdate({ job_id: id }, data),
  updateDeduplicationResult: async (id, data) => await SearchHistory.findOneAndUpdate({ job_id: id }, data)
};

async function generateFreeResponse(message, history, userProfile, onProgress, options = {}, onStage = () => {}, userId = null, query = null) {
  
  // --- LAYERS 1–4 (Validation through Discovery) ---
  const validation = await RequestValidator.validate(message || query, { id: userId, plan_id: 'free' }, { quotaService, jobRepository });
  if (validation.status !== 'valid') return { reply: validation.message, meta: { status: validation.status } };

  const icpResult = await IcpBuilder.build(validation.job);
  if (icpResult.status !== 'ready') return { reply: icpResult.message, meta: { status: icpResult.status } };

  const planResult = await SearchPlanner.plan({ ...validation.job, icp: icpResult.icp });
  if (planResult.status !== 'ready') return { reply: planResult.message, meta: { status: planResult.status } };

  const discoveryResult = await DiscoveryEngine.discover({ ...validation.job, search_plan: planResult.plan }, { searchHistoryRepository: jobRepository });
  if (discoveryResult.status !== 'ready') return { reply: discoveryResult.message, meta: { status: discoveryResult.status } };

  // Fetch the full job to get the candidate pool
  const fullJob = await SearchHistory.findOne({ job_id: validation.job.job_id });

  // --- LAYER 5: DEDUPLICATION ---
  const dedupResult = await DeduplicationEngine.deduplicate(fullJob, { searchHistoryRepository: jobRepository });
  
  if (dedupResult.status !== 'ready') {
    return { reply: 'Deduplication failed.', meta: { status: 'failed' } };
  }

  // --- END OF LAYER 5 ---
  
  return { 
    reply: `✅ Deduplication complete. ${dedupResult.unique_count} unique companies ready for screening.`, 
    meta: { status: 'deduplication_complete', jobId: validation.job.job_id } 
  };
}

module.exports = { generateFreeResponse };
