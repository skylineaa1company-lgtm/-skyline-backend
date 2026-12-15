// LeadGenPolicy.js
// One target-aware cost/recall policy shared by every pipeline stage.
// The policy bounds spend without weakening FieldContract's delivery gate.
'use strict';

const HARD_TARGET_CAP = 10;

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function targetFor(jobOrValue) {
  const raw = typeof jobOrValue === 'object' && jobOrValue !== null
    ? jobOrValue.requestedCompanyCount
    : jobOrValue;
  return clampInt(raw, HARD_TARGET_CAP, 1, HARD_TARGET_CAP);
}

function planFor(jobOrValue) {
  const target = targetFor(jobOrValue);
  return {
    target,
    // High-yield official-site queries only; adaptive discovery can add more.
    discoveryQueries: Math.min(6, Math.max(3, Math.ceil(target / 2))),
    discoveryPool: Math.min(24, Math.max(target + 4, Math.ceil(target * 1.6))),
    minimumDiscoveryPool: Math.min(18, target + 2),
    adaptivePool: Math.min(18, Math.max(target + 2, Math.ceil(target * 1.2))),
    maxAdaptiveQueries: Math.min(5, Math.max(2, Math.ceil(target / 3))),
    // Workers stop pulling new candidates once enough strong dossiers exist.
    researchMinimum: Math.min(18, target + 2),
    researchStrongStop: target + 2,
    researchMaximum: Math.min(28, Math.max(16, target * 2 + 2)),
    contactTop: Math.min(14, Math.max(target + 2, Math.ceil(target * 1.2))),
    reserveMaximum: Math.min(16, target + 4),
    // Hard Tavily ceiling scales with the requested result count (90 at 10).
    apiCreditCap: Math.min(90, Math.max(24, target * 9))
  };
}

function createAiUsageTracker() {
  const usage = { calls: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, by_stage: {} };
  return {
    record(stage, completion, fallback = null) {
      const u = completion?.usage || fallback || {};
      const prompt = Math.max(0, Number(u.prompt_tokens) || 0);
      const completionTokens = Math.max(0, Number(u.completion_tokens) || 0);
      const total = Math.max(0, Number(u.total_tokens) || (prompt + completionTokens));
      usage.calls += 1;
      usage.prompt_tokens += prompt;
      usage.completion_tokens += completionTokens;
      usage.total_tokens += total;
      const bucket = usage.by_stage[stage] || { calls: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
      bucket.calls += 1;
      bucket.prompt_tokens += prompt;
      bucket.completion_tokens += completionTokens;
      bucket.total_tokens += total;
      usage.by_stage[stage] = bucket;
      return usage;
    },
    snapshot() { return JSON.parse(JSON.stringify(usage)); }
  };
}

module.exports = { HARD_TARGET_CAP, targetFor, planFor, createAiUsageTracker };
