// ValidationScoringEngine.js
// ✅ v5: Zero-tolerance gate. Backfill with repair. 24/24 only.
'use strict';

const FieldContract = require('./FieldContract');
const ContactRescue = require('./ContactRescue');
const TARGET = 10;

class ValidationScoringEngine {
  static async validate(job, dependencies = {}) {
    const { searchJobRepository, budget } = dependencies;
    if (!searchJobRepository) throw new Error('searchJobRepository required.');
    if (!budget?.runSearch) throw new Error('SearchBudget required.');

    const profiles = job?.profileBuilderResult?.company_profiles || [];
    const reserveProfiles = job?.profileBuilderResult?.reserve_profiles || [];
    const dossiers = job?.researchResult?.research_dossiers || [];

    console.log('[ValidationScoringEngine] validate()', { jobId: job?.jobId, profiles: profiles.length, reserves: reserveProfiles.length, budgetRemaining: budget.remaining() });

    const approved = [...profiles]; // Already passed zero-tolerance gate in ProfileBuilder
    const seenDomains = new Set(approved.map(p => p.domain).filter(Boolean));

    // Backfill loop: promote reserves until we reach TARGET
    let promoted = 0;
    const dossierLookup = new Map(dossiers.map(d => [d.candidate_id, d]));

    for (const reserve of reserveProfiles) {
      if (approved.length >= TARGET) break;
      if (!budget.canAfford(3)) { console.warn('[Validation] Budget exhausted during backfill'); break; }
      if (reserve.domain && seenDomains.has(reserve.domain)) continue;

      // Promote: run exec hunt + rebuild contract
      const rescueRecord = job?.contactRescueResult?.reserve_companies?.find(r => r.candidate_id === reserve.candidate_id);
      const dossier = dossierLookup.get(reserve.candidate_id);

      if (dossier && rescueRecord) {
        try {
          const upgraded = await ContactRescue.promoteRescue(rescueRecord, dossier, budget);
          const c = reserve.contract;
          if (upgraded.decision_maker_name) {
            c.decision_maker_name = FieldContract.verified(upgraded.decision_maker_name, upgraded.decision_maker_source_url, 0.85);
            c.decision_maker_title = FieldContract.verified(upgraded.decision_maker_title, upgraded.decision_maker_source_url, 0.85);
            c.decision_maker_seniority = FieldContract.makeField(upgraded.decision_maker_seniority, 'verified', upgraded.decision_maker_source_url, 0.85);
          }
          if (upgraded.decision_maker_linkedin) c.decision_maker_linkedin = FieldContract.verified(upgraded.decision_maker_linkedin, upgraded.decision_maker_source_url, 0.9);
          reserve.contract_summary = FieldContract.summarizeCompany(c);

          // Re-check deliverability after promotion
          const gate = FieldContract.checkDeliverable(c);
          if (gate.deliverable) {
            approved.push({ ...reserve, was_backfilled: true, deliverable: true, meets_threshold: true });
            if (reserve.domain) seenDomains.add(reserve.domain);
            promoted++;
            console.log('[Validation] Reserve promoted:', { company: reserve.company_name, approvedSoFar: approved.length });
          }
        } catch (err) { console.warn('[Validation] Promotion failed:', err.message); }
      }
    }

    const finalCompanies = approved.sort((a,b) => (b.contract_summary?.completenessRatio||0) - (a.contract_summary?.completenessRatio||0)).slice(0, TARGET);

    const result = {
      jobId: job.jobId, status: 'validation_complete',
      validation_summary: { input_profiles: profiles.length, approved: approved.length, reserves_promoted: promoted, final_delivery_candidates: finalCompanies.length, target: TARGET, target_met: finalCompanies.length >= TARGET, credits_spent_total: budget.spent },
      final_companies: finalCompanies, updatedAt: new Date().toISOString()
    };

    console.log('[ValidationScoringEngine] Result:', { jobId: job.jobId, finalDelivery: finalCompanies.length, targetMet: result.validation_summary.target_met, promoted, credits: budget.spent });
    await searchJobRepository.updateValidationResult(job.jobId, { validationResult: result, searchBudget: budget.toJSON() });
    return { status: 'ready', code: 'VALIDATION_COMPLETE', approvedCount: approved.length, finalDeliveryCount: finalCompanies.length, targetMet: result.validation_summary.target_met };
  }
}
module.exports = ValidationScoringEngine;
