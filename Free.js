// ────────────────────────────────────────────────────────────────
// Free.js — Orchestrator (Layer 1: Request Handling)
// ────────────────────────────────────────────────────────────────
'use strict';

const RequestValidator = require('./RequestValidator');
const SearchHistory = require('./SearchHistory');

// Mock Quota Service for demonstration
const quotaService = {
  reserveSearch: async (userId) => {
    // In production, this would atomically decrement a counter in Redis or MongoDB
    return { success: true }; 
  }
};

// Job Repository using SearchHistory Model
const jobRepository = {
  createJob: async (job) => {
    await SearchHistory.findOneAndUpdate(
      { job_id: job.job_id },
      job,
      { upsert: true, new: true }
    );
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
    return { reply: validation.message || 'Request rejected.', meta: { status: validation.status, code: validation.code } };
  }

  // --- END OF LAYER 1 ---
  
  return { 
    reply: `✅ Search job created: ${validation.job.job_id}. Starting research...`, 
    meta: { status: 'valid', jobId: validation.job.job_id, parsed: validation.job.parsed_brief } 
  };
}

module.exports = { generateFreeResponse };
