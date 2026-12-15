// ValidationScoringEngine.js
// Final gate + explainable ICP/evidence ranking + on-demand reserves.
// Outreach runs only after the final target set has been selected.
'use strict';

const FieldContract = require('./FieldContract');
const ContactRescue = require('./ContactRescue');
const OutreachAngleBuilder = require('./OutreachAngleBuilder');
const LeadGenPolicy = require('./LeadGenPolicy');
const LeadRanker = require('./LeadRanker');
const { assessIcpFit, normalizeTerm } = require('./EvidenceExtractor');

const CONTACT_REPAIRABLE = new Set(['business_email', 'phone_number', 'decision_maker_name', 'decision_maker_title', 'decision_maker_profile_url']);

function refreshedFit(profile, dossier, icp) {
  const c = profile.contract || {};
  const f = dossier?.findings || {};
  const text = [
    f.description?.value, f.industry?.value, c.industry?.value,
    ...(c.service_lines?.value || []), dossier?.deterministic_fit?.evidence_excerpt
  ].filter(Boolean).join('\n');
  const fit = assessIcpFit({
    icp, text,
    city: c.city?.value || '', country: c.country?.value || '',
    candidateName: profile.company_name, domain: profile.domain
  });
  const priorMismatches = dossier?.deterministic_fit?.hard_mismatch_reasons || [];
  if (priorMismatches.length) {
    fit.eligible = false;
    fit.hard_mismatch_reasons = [...new Set([...priorMismatches, ...fit.hard_mismatch_reasons])];
  }
  return fit;
}

function refreshContract(profile, candidateCount) {
  const derived = FieldContract.deriveEnrichment(profile.contract);
  for (const [key, val] of Object.entries(derived)) {
    if (profile.contract.enrichment && key in profile.contract.enrichment) profile.contract.enrichment[key] = FieldContract.derived(val, { method: 'computed_from_contract' });
  }
  const gate = FieldContract.checkDeliverable(profile.contract, candidateCount);
  Object.assign(profile, {
    deliverable: gate.deliverable, blocking_fields: gate.blocking_fields,
    relaxed_fields: gate.relaxed_fields || [], filled_fields: gate.filled_fields,
    density_tier: gate.density_tier, contract_summary: FieldContract.summarizeCompany(profile.contract)
  });
  return gate;
}

function applyRescue(contract, rescue, domain) {
  if (rescue.email) {
    contract.business_email = FieldContract.makeField(rescue.email, rescue.email_status, rescue.email_source_url, rescue.email_confidence_score || 0.85);
    contract.email_status = FieldContract.derived(rescue.email_status, { method: 'classified_from_email' });
    contract.email_confidence_score = FieldContract.derived(rescue.email_confidence_score || 0.85, { method: 'computed_from_source_quality' });
    contract.email_source_url = FieldContract.derived(rescue.email_source_url, { method: 'extraction_page' });
    if (rescue.email_evidence) contract.business_email.evidence = String(rescue.email_evidence).slice(0, 450);
  }
  if (rescue.phone) {
    contract.phone_number = FieldContract.makeField(rescue.phone, 'verified', rescue.phone_source_url, rescue.phone_confidence_score || 0.85);
    contract.phone_status = FieldContract.derived('verified', { method: 'from_phone_presence' });
    contract.phone_confidence_score = FieldContract.derived(rescue.phone_confidence_score || 0.85, { method: 'computed_from_source_quality' });
    contract.phone_source_url = FieldContract.derived(rescue.phone_source_url, { method: 'extraction_page' });
    if (rescue.phone_evidence) contract.phone_number.evidence = String(rescue.phone_evidence).slice(0, 450);
  }
  if (rescue.decision_maker_name) contract.decision_maker_name = FieldContract.verified(rescue.decision_maker_name, rescue.decision_maker_source_url, 0.9);
  if (rescue.decision_maker_title) {
    contract.decision_maker_title = FieldContract.verified(rescue.decision_maker_title, rescue.decision_maker_source_url, 0.9);
    contract.decision_maker_seniority = FieldContract.deriveSeniority(contract.decision_maker_title);
  }
  if (rescue.decision_maker_profile_url) {
    contract.decision_maker_profile_url = FieldContract.profileUrl(rescue.decision_maker_profile_url, rescue.decision_maker_source_url || rescue.decision_maker_profile_url, domain, 0.9);
    contract.decision_maker_proof_tier = FieldContract.deriveProofTier(contract.decision_maker_profile_url);
  }
  if (rescue.decision_maker_linkedin) {
    contract.optional_metadata = contract.optional_metadata || {};
    contract.optional_metadata.decision_maker_linkedin = FieldContract.verified(rescue.decision_maker_linkedin, rescue.decision_maker_source_url || rescue.decision_maker_linkedin, 0.95);
  }
  if (rescue.decision_maker_evidence) {
    for (const key of ['decision_maker_name', 'decision_maker_title', 'decision_maker_profile_url']) {
      if (contract[key] && FieldContract.hasValue(contract[key].value)) contract[key].evidence = String(rescue.decision_maker_evidence).slice(0, 450);
    }
  }
  const urls = [...new Set([...(contract.source_urls?.value || []), rescue.email_source_url, rescue.phone_source_url, rescue.decision_maker_source_url, rescue.decision_maker_profile_url].filter(Boolean))];
  contract.source_urls = FieldContract.derived(urls, { method: 'aggregated_extraction_urls' });
}

class ValidationScoringEngine {
  static async validate(job, dependencies = {}) {
    const { searchJobRepository, budget } = dependencies;
    if (!searchJobRepository) throw new Error('searchJobRepository is required.');
    if (!budget?.runSearch) throw new Error('SearchBudget instance is required.');
    const target = LeadGenPolicy.targetFor(job.requestedCompanyCount || 10);
    const profiles = job?.profileBuilderResult?.company_profiles || [];
    const reserves = job?.profileBuilderResult?.reserve_profiles || [];
    const dossiers = job?.researchResult?.research_dossiers || [];
    const dossierLookup = new Map(dossiers.map(d => [d.candidate_id, d]));
    const rescueLookup = new Map((job?.contactRescueResult?.reserve_companies || []).map(r => [r.candidate_id, r]));
    const candidateCount = dossiers.filter(d => d.findings && d.findings.is_valid_marketing_agency !== false && ['completed', 'partial'].includes(d.research_status)).length;
    const densityTier = FieldContract.getDensityTier(candidateCount);
    const approved = [], rejectionLedger = [];
    const seenDomains = new Set(), seenIdentities = new Set();

    const consider = (profile, fromReserve = false) => {
      const dossier = dossierLookup.get(profile.candidate_id);
      profile.deterministic_fit = refreshedFit(profile, dossier, job.icp || {});
      profile.lead_assessment = LeadRanker.assessProfile(profile, dossier);
      const identity = normalizeTerm(profile.company_name);
      if (!profile.deliverable || !profile.lead_assessment.eligible || seenDomains.has(profile.domain) || (identity && seenIdentities.has(identity))) {
        if (!profile.deliverable || !profile.lead_assessment.eligible) {
          rejectionLedger.push({
            candidate_id: profile.candidate_id, company_name: profile.company_name, domain: profile.domain,
            blocking_fields: profile.blocking_fields || [],
            fit_reasons: profile.lead_assessment.hard_mismatch_reasons,
            location_status: profile.lead_assessment.location_status,
            backfill_attempted: fromReserve
          });
        }
        return false;
      }
      approved.push(profile);
      if (profile.domain) seenDomains.add(profile.domain);
      if (identity) seenIdentities.add(identity);
      return true;
    };

    for (const profile of profiles) consider(profile, false);
    const rankedReserves = reserves.map(reserve => {
      const dossier = dossierLookup.get(reserve.candidate_id);
      reserve.deterministic_fit = refreshedFit(reserve, dossier, job.icp || {});
      reserve.lead_assessment = LeadRanker.assessProfile(reserve, dossier);
      return reserve;
    }).sort(LeadRanker.compare);

    let promoted = 0;
    for (const reserve of rankedReserves) {
      if (approved.length >= target) break;
      if (!reserve.lead_assessment.eligible || seenDomains.has(reserve.domain)) continue;
      if (reserve.deliverable) { if (consider(reserve, true)) promoted++; continue; }
      const blocking = reserve.blocking_fields || [];
      if (!blocking.length || !blocking.every(f => CONTACT_REPAIRABLE.has(f))) continue;
      const needsContact = blocking.some(f => f === 'business_email' || f === 'phone_number');
      const needsDm = blocking.some(f => f.startsWith('decision_maker_'));
      const feasibleCredits = Number(needsContact) + Number(needsDm);
      if (!budget.canAfford(feasibleCredits)) continue;
      const dossier = dossierLookup.get(reserve.candidate_id);
      const rescueRecord = rescueLookup.get(reserve.candidate_id);
      if (!dossier || !rescueRecord || !reserve.contract) continue;
      try {
        const upgraded = await ContactRescue.promoteReserve(rescueRecord, dossier, budget, dependencies);
        applyRescue(reserve.contract, upgraded, reserve.domain);
        refreshContract(reserve, candidateCount);
        if (consider({ ...reserve, was_backfilled: true }, true)) promoted++;
      } catch (err) {
        rejectionLedger.push({ candidate_id: reserve.candidate_id, company_name: reserve.company_name, domain: reserve.domain, blocking_fields: blocking, reasons: [err.message], backfill_attempted: true });
      }
    }

    const finalCompanies = approved.sort(LeadRanker.compare).slice(0, target);
    for (const profile of finalCompanies) {
      const assessment = profile.lead_assessment;
      const reasons = assessment.match_reasons.length ? assessment.match_reasons : ['Matches the requested industry and location with source-backed company evidence.'];
      profile.contract.why_it_matches = FieldContract.derived(
        `${profile.company_name} — match score ${assessment.score}/100:\n\n${reasons.map(r => `- ${r}`).join('\n')}`,
        { method: 'deterministic_icp_evidence_ranking', score: assessment.score, icp_fit_score: assessment.icp_fit_score, evidence_quality: assessment.evidence_quality }
      );
      profile.lead_score = assessment.score;
      profile.icp_fit_score = assessment.icp_fit_score;
    }

    const userOffer = job?.icp?.user_offer || job?.icp?.seller_offer || null;
    const needingAngles = finalCompanies.filter(p => !FieldContract.hasValue(p.contract?.outreach_angle?.value));
    if (needingAngles.length) {
      try {
        const angles = await OutreachAngleBuilder.buildBatch(needingAngles, userOffer, { aiUsage: dependencies.aiUsage, aiClient: dependencies.aiClient });
        for (const profile of needingAngles) {
          const angle = angles.get(profile.candidate_id);
          if (angle?.angle) profile.contract.outreach_angle = FieldContract.validateOutreachAngle(angle.angle, angle.cited_fields, profile.contract);
          profile.contract_summary = FieldContract.summarizeCompany(profile.contract);
        }
      } catch { /* deterministic angle fallback is handled by OutreachAngleBuilder */ }
    }

    const targetMet = finalCompanies.length >= target;
    const blockingTally = rejectionLedger.flatMap(r => r.blocking_fields || []).reduce((acc, f) => { acc[f] = (acc[f] || 0) + 1; return acc; }, {});
    const result = {
      jobId: job.jobId, status: 'validation_complete',
      validation_summary: {
        input_profiles: profiles.length, approved: approved.length, reserves_promoted: promoted,
        final_delivery_candidates: finalCompanies.length, target, target_met: targetMet,
        density_tier: densityTier, candidate_count: candidateCount,
        outreach_angles_present: finalCompanies.filter(p => FieldContract.hasValue(p.contract?.outreach_angle?.value)).length,
        mean_lead_score: finalCompanies.length ? Math.round(finalCompanies.reduce((n, p) => n + p.lead_score, 0) / finalCompanies.length) : 0,
        wrong_location_rejected: rejectionLedger.filter(r => r.location_status === 'mismatch').length,
        rejection_ledger_size: rejectionLedger.length, top_blocking_fields: blockingTally,
        credits_spent_total: budget.spent, ai_usage: dependencies.aiUsage?.snapshot?.() || null,
        contract_version: FieldContract.CONTRACT_VERSION
      },
      final_companies: finalCompanies, rejection_ledger: rejectionLedger, updatedAt: new Date().toISOString()
    };
    await searchJobRepository.updateValidationResult(job.jobId, { validationResult: result, searchBudget: budget.toJSON(), leadGenUsage: dependencies.aiUsage?.snapshot?.() });
    return { status: 'ready', code: 'VALIDATION_COMPLETE', approvedCount: approved.length, finalDeliveryCount: finalCompanies.length, targetMet };
  }
}

module.exports = ValidationScoringEngine;
