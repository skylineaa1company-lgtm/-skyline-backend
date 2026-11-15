// ────────────────────────────────────────────────────────────────
// Free.js — Orchestrator (Layer 1 & 2)
// ────────────────────────────────────────────────────────────────
'use strict';

const RequestValidator = require('./RequestValidator');
const IcpBuilder = require('./IcpBuilder');
const SearchHistory = require('./SearchHistory');

// Mock Dependencies for Layer 1
const quotaService = { reserveSearch: async () => ({ success: true }) };
const jobRepository = { 
  createJob: async (job) => {
    await SearchHistory.findOneAndUpdate({ job_id: job.job_id }, job, { upsert: true });
  }
};

async function generateFreeResponse(message, history, userProfile, onProgress, options = {}, onStage = () => {}, userId = null, query = null) {
  
  // --- LAYER 1: SEARCH REQUEST LAYER ---
  const validation = await RequestValidator.validate(
    message || query, 
    { id: userId, plan_id: 'free' }, 
    { quotaService, jobRepository }
  );

  if (validation.status !== 'valid') {
    return { reply: validation.message || 'Request rejected.', meta: { status: validation.status } };
  }

  // --- LAYER 2: ICP BUILDER LAYER ---
  const icpResult = await IcpBuilder.build(validation.job);

  if (icpResult.status === 'needs_clarification') {
    const questions = icpResult.questions.join(' ');
    return { 
      reply: `I need a bit more detail to find the best matches: ${questions}`, 
      meta: { status: 'needs_clarification' } 
    };
  }

  if (icpResult.status === 'failed') {
    return { reply: 'There was an error preparing your research plan.', meta: { status: 'failed' } };
  }

  // --- END OF LAYER 2 ---
  
  return { 
    reply: `✅ Research plan created for: ${icpResult.icp.icp_summary}. Starting discovery...`, 
    meta: { status: 'ready', jobId: validation.job.job_id, icp: icpResult.icp } 
  };
}

module.exports = { generateFreeResponse };
