// ValidationScoringEngine.js
// v5 — Funnel-aware backfill on the v5 contract.
// Rejection ledger names the exact blocking field per discarded candidate.
// Honest count when under target. Never pads.
'use strict';

const FieldContract = require('./FieldContract');
const ContactRescue = require('./ContactRescue');
const GrowthSignalHunter = require('./GrowthSignalHunter');
const OutreachAngleBuilder = require('./OutreachAngleBuilder');

const TARGET = 10;

class ValidationScoringEngine {
  static async validate(job, dependencies = {}) {
    const { searchJobRepository, budget } = dependencies;
    if (!searchJobRepository) throw new Error('searchJobRepository is required.');
    if (!budget?.runSearch) throw new Error('SearchBudget instance is required.');

    const profiles = job?.profileBuilderResult?.company_profiles || [];
    const reserveProfiles = job?.profileBuilderResult?.reserve_profiles || [];
    const dossiers = job?.researchResult?.research_dossiers || [];
    const userOffer = job?.icp?.user_offer || job?.icp?.seller_offer || null;

    // Tier is computed from the full researched pool, consistent with ProfileBuilder.
    const candidateCount = dossiers.filter(d =>
      d.findings && d.findings.is_valid_marketing_agency !== false &&
      ['completed', 'partial'].includes(d.research_status)
    ).length;
    const densityTier = FieldContract.getDensityTier(candidateCount);

    console.log('[ValidationScoringEngine] validate()', {
      jobId: job?.jobId,
      delivered: profiles.length,
      reserves: reserveProfiles.length,
      candidateCount,
      densityTier,
      target: TARGET,
      budgetRemaining: budget.remaining()
    });

    const approved = [...profiles];
    const seenDomains = new Set(approved.map(p => p.domain).filter(Boolean));

    const rejectionLedger = reserveProfiles
      .filter(p => !p.deliverable)
      .map(p => ({
        candidate_id: p.candidate_id,
        company_name: p.company_name,
        domain: p.domain,
        filled_fields: p.filled_fields,
        blocking_fields: p.blocking_fields || [],
        reasons: p.contract
          ? FieldContract.checkDeliverable(p.contract, candidateCount).reasons
          : []
      }));

    let promoted = 0;
    const dossierLookup = new Map(dossiers.map(d => [d.candidate_id, d]));
    const newlyPromoted = [];

    for (const reserve of reserveProfiles) {
      if (approved.length >= TARGET) break;
      if (reserve.domain && seenDomains.has(reserve.domain)) continue;

      if (reserve.deliverable) {
        approved.push({ ...reserve, was_backfilled: true });
        if (reserve.domain) seenDomains.add(reserve.domain);
        promoted++;
        continue;
      }

      if (!budget.canAfford(3)) {
        console.warn('[Validation] Budget exhausted during backfill');
        break;
      }

      const dossier = dossierLookup.get(reserve.candidate_id);
      if (!dossier) continue;

      const rescueRecord = job?.contactRescueResult?.reserve_companies?.find(
        r => r.candidate_id === reserve.candidate_id
      );

      try {
        const contract = reserve.contract;
        if (!contract) continue;

        // Promote DM: runs the tiered profile-URL hunt.
        if (rescueRecord) {
          const upgradedRescue = await ContactRescue.promoteReserve(rescueRecord, dossier, budget);

          if (upgradedRescue.decision_maker_name) {
            contract.decision_maker_name = FieldContract.verified(
              upgradedRescue.decision_maker_name,
              upgradedRescue.decision_maker_source_url,
              0.85
            );
          }
          if (upgradedRescue.decision_maker_title) {
            contract.decision_maker_title = FieldContract.verified(
              upgradedRescue.decision_maker_title,
              upgradedRescue.decision_maker_source_url,
              0.85
            );
            contract.decision_maker_seniority = FieldContract.deriveSeniority(contract.decision_maker_title);
          }
          if (upgradedRescue.decision_maker_profile_url) {
            contract.decision_maker_profile_url = FieldContract.profileUrl(
              upgradedRescue.decision_maker_profile_url,
              upgradedRescue.decision_maker_source_url || upgradedRescue.decision_maker_profile_url,
              reserve.domain,
              0.85
            );
            contract.decision_maker_proof_tier = FieldContract.deriveProofTier(contract.decision_maker_profile_url);
          }
          if (upgradedRescue.decision_maker_linkedin) {
            contract.optional_metadata = contract.optional_metadata || {};
            contract.optional_metadata.decision_maker_linkedin = FieldContract.verified(
              upgradedRescue.decision_maker_linkedin,
              upgradedRescue.decision_maker_source_url || upgradedRescue.decision_maker_linkedin,
              0.9
            );
          }
        }

        // Growth signal if that is the blocker and the tier requires it.
        const growthRequired = FieldContract.getRequiredSourcedFields(densityTier).includes('growth_signal');
        if (growthRequired && reserve.blocking_fields?.includes('growth_signal') && budget.canAfford(1)) {
          const signal = await GrowthSignalHunter.hunt(dossier, budget);
          if (signal && signal.signal_type && signal.source_url) {
            contract.growth_signal = FieldContract.makeField(
              {
                signal_type: signal.signal_type,
                summary: signal.summary,
                evidence_quote: signal.evidence_quote,
                signal_date: signal.signal_date
              },
              'verified',
              signal.source_url,
              0.7
            );
          }
        }

        const gate = FieldContract.checkDeliverable(contract, candidateCount);

        if (gate.deliverable) {
          const promotedProfile = {
            ...reserve,
            contract,
            contract_summary: FieldContract.summarizeCompany(contract),
            deliverable: true,
            blocking_fields: [],
            relaxed_fields: gate.relaxed_fields || [],
            filled_fields: gate.filled_fields,
            density_tier: gate.density_tier,
            was_backfilled: true
          };
          approved.push(promotedProfile);
          newlyPromoted.push(promotedProfile);
          if (reserve.domain) seenDomains.add(reserve.domain);
          promoted++;
          console.log('[Validation] Reserve promoted', {
            company: reserve.company_name,
            approvedSoFar: approved.length
          });
        } else {
          rejectionLedger.push({
            candidate_id: reserve.candidate_id,
            company_name: reserve.company_name,
            domain: reserve.domain,
            filled_fields: gate.filled_fields,
            blocking_fields: gate.blocking_fields,
            reasons: gate.reasons,
            backfill_attempted: true
          });
        }
      } catch (err) {
        console.warn('[Validation] Promotion failed:', reserve.company_name, err.message);
      }
    }

    const finalCompanies = approved
      .sort((a, b) => (b.filled_fields || 0) - (a.filled_fields || 0))
      .slice(0, TARGET);

    // Attach outreach angles to any promoted profiles that lack one.
    const needingAngles = finalCompanies.filter(p =>
      !FieldContract.hasValue(p.contract?.outreach_angle?.value)
    );
    if (needingAngles.length > 0) {
      try {
        const angles = await OutreachAngleBuilder.buildBatch(needingAngles, userOffer);
        for (const profile of needingAngles) {
          const r = angles.get(profile.candidate_id);
          if (r && r.angle) {
            profile.contract.outreach_angle = FieldContract.validateOutreachAngle(
              r.angle, r.cited_fields, profile.contract
            );
            profile.contract_summary = FieldContract.summarizeCompany(profile.contract);
          }
        }
      } catch (err) {
        console.warn('[Validation] Angle attach failed, continuing:', err.message);
      }
    }

    const targetMet = finalCompanies.length >= TARGET;
    const anglesPresent = finalCompanies.filter(p =>
      FieldContract.hasValue(p.contract?.outreach_angle?.value)
    ).length;

    const blockingTally = rejectionLedger
      .flatMap(r => r.blocking_fields)
      .reduce((acc, f) => { acc[f] = (acc[f] || 0) + 1; return acc; }, {});

    const result = {
      jobId: job.jobId,
      status: 'validation_complete',
      validation_summary: {
        input_profiles: profiles.length,
        approved: approved.length,
        reserves_promoted: promoted,
        final_delivery_candidates: finalCompanies.length,
        target: TARGET,
        target_met: targetMet,
        density_tier: densityTier,
        candidate_count: candidateCount,
        outreach_angles_present: anglesPresent,
        rejection_ledger_size: rejectionLedger.length,
        top_blocking_fields: blockingTally,
        credits_spent_total: budget.spent,
        contract_version: FieldContract.CONTRACT_VERSION
      },
      final_companies: finalCompanies,
      rejection_ledger: rejectionLedger,
      updatedAt: new Date().toISOString()
    };

    console.log('[ValidationScoringEngine] Result', {
      jobId: job.jobId,
      finalDelivery: finalCompanies.length,
      targetMet,
      promoted,
      anglesPresent,
      rejections: rejectionLedger.length,
      credits: budget.spent
    });

    if (!targetMet) {
      console.log('[ValidationScoringEngine] HONEST COUNT: delivered', finalCompanies.length, 'of', TARGET);
      console.log('[ValidationScoringEngine] Top blocking fields:', blockingTally);
    }

    await searchJobRepository.updateValidationResult(job.jobId, {
      validationResult: result,
      searchBudget: budget.toJSON()
    });

    return {
      status: 'ready',
      code: 'VALIDATION_COMPLETE',
      approvedCount: approved.length,
      finalDeliveryCount: finalCompanies.length,
      targetMet
    };
  }
}

module.exports = ValidationScoringEngine;
