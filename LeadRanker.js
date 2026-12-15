// LeadRanker.js
// Deterministic, explainable finalist ranking. ICP/location/entity evidence
// dominates; field count is only a small tie-breaker.
'use strict';

const FieldContract = require('./FieldContract');

function value(contract, field) { return contract?.[field]?.value; }
function has(contract, field) { return FieldContract.hasValue(value(contract, field)); }

function assessProfile(profile, dossier = null) {
  const c = profile.contract || {};
  const fit = profile.deterministic_fit || dossier?.deterministic_fit || {};
  const sourced = FieldContract.SOURCED_FIELDS.map(name => c[name]).filter(f => FieldContract.hasValue(f?.value) && f?.source_url);
  const meanConfidence = sourced.length ? sourced.reduce((n, f) => n + Math.min(1, Math.max(0, Number(f.confidence) || 0.7)), 0) / sourced.length : 0;
  const sourcedRatio = sourced.length / FieldContract.SOURCED_FIELDS.length;
  const locationStatus = fit.location_status || 'unknown';
  const hardMismatchReasons = fit.hard_mismatch_reasons || [];
  const emailStatus = c.business_email?.status || value(c, 'email_status');
  const proofTier = value(c, 'decision_maker_proof_tier');
  const completeness = Number(profile.contract_summary?.completenessRatio ?? (profile.filled_fields || 0) / 24);

  let score = Math.min(55, Math.round((Number(fit.score) || 0) * 0.55));
  if (locationStatus === 'matched' || locationStatus === 'not_constrained') score += 12;
  score += Math.round(meanConfidence * 10);
  score += Math.round(sourcedRatio * 8);
  score += Math.round(Math.min(1, Math.max(0, completeness)) * 5);
  if (emailStatus === 'named_verified') score += 4;
  else if (FieldContract.hasValue(value(c, 'business_email'))) score += 2;
  if (has(c, 'phone_number')) score += 2;
  if (proofTier === 'linkedin') score += 2;
  else if (proofTier) score += 1;
  if (has(c, 'key_clients')) score += 1;
  if (has(c, 'service_lines')) score += 1;
  score = Math.max(0, Math.min(100, score));

  const reasons = [];
  if (fit.matched_terms?.length) reasons.push(`ICP terms evidenced: ${fit.matched_terms.slice(0, 5).join(', ')}`);
  if (locationStatus === 'matched') reasons.push(`Required location verified: ${[value(c, 'city'), value(c, 'country')].filter(FieldContract.hasValue).join(', ')}`);
  if (fit.evidence_excerpt) reasons.push(`Source evidence: “${String(fit.evidence_excerpt).slice(0, 220)}”`);
  if (has(c, 'key_clients')) reasons.push(`${(value(c, 'key_clients') || []).length} named client/partner reference(s)`);

  return {
    score,
    icp_fit_score: Math.max(0, Math.min(100, Number(fit.score) || 0)),
    eligible: hardMismatchReasons.length === 0 && (locationStatus === 'matched' || locationStatus === 'not_constrained'),
    hard_mismatch_reasons: hardMismatchReasons,
    location_status: locationStatus,
    evidence_quality: {
      sourced_fields: sourced.length,
      sourced_total: FieldContract.SOURCED_FIELDS.length,
      mean_confidence: Number(meanConfidence.toFixed(3)),
      completeness_ratio: Number(completeness.toFixed(2))
    },
    match_reasons: reasons.slice(0, 5)
  };
}

function compare(a, b) {
  return (b.lead_assessment?.score || 0) - (a.lead_assessment?.score || 0) ||
    (b.lead_assessment?.evidence_quality?.mean_confidence || 0) - (a.lead_assessment?.evidence_quality?.mean_confidence || 0) ||
    String(a.company_name || '').localeCompare(String(b.company_name || ''));
}

module.exports = { assessProfile, compare };
