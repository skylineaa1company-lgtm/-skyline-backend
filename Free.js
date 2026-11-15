// ────────────────────────────────────────────────────────────────
// Free.js — Orchestrator (Layers 1–4)
// ────────────────────────────────────────────────────────────────
'use strict';

const RequestValidator = require('./RequestValidator');
const IcpBuilder = require('./IcpBuilder');
const SearchPlanner = require('./SearchPlanner');
const DiscoveryEngine = require('./DiscoveryEngine');
const SearchHistory = require('./SearchHistory');

// Mock Dependencies
const quotaService = { reserveSearch: async () => ({ success: true }) };
const jobRepository = { 
  createJob: async (job) => {
    await SearchHistory.findOneAndUpdate({ job_id: job.job_id }, job, { upsert: true });
  }
};

async function generateFreeResponse(message, history, userProfile, onProgress, options = {}, onStage = () => {}, userId = null, query = null) {
  
  // --- LAYERS 1–3 (Validation, ICP, Planning) ---
  const validation = await RequestValidator.validate(message || query, { id: userId, plan_id: 'free' }, { quotaService, jobRepository });
  if (validation.status !== 'valid') return { reply: validation.message, meta: { status: validation.status } };

  const icpResult = await IcpBuilder.build(validation.job);
  if (icpResult.status !== 'ready') return { reply: icpResult.message, meta: { status: icpResult.status } };

  const planResult = await SearchPlanner.plan({ ...validation.job, icp: icpResult.icp });
  if (planResult.status !== 'ready') return { reply: planResult.message, meta: { status: planResult.status } };

  // --- LAYER 4: DISCOVERY ---
  const discoveryResult = await DiscoveryEngine.discover({ ...validation.job, search_plan: planResult.plan });
  
  if (discoveryResult.status !== 'ready') {
    return { reply: discoveryResult.message || 'Discovery failed.', meta: { status: discoveryResult.status } };
  }

  // --- END OF LAYER 4 ---
  
  return { 
    reply: `✅ Discovery complete. Found ${discoveryResult.candidate_count} unique candidates. Ready for screening.`, 
    meta: { status: 'discovery_complete', jobId: validation.job.job_id } 
  };
}

module.exports = { generateFreeResponse };
