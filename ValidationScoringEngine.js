// ValidationScoringEngine.js
// v5 — Funnel-aware backfill on the v5 contract.
// Rejection ledger names the exact blocking field per discarded candidate.
// Honest count when under target. Never pads.
'use strict';

const FieldContract = require('./FieldContract');
const ContactRescue = require('./ContactRescue');
const GrowthSignalHunter = require('./GrowthSignalHunter');
const OutreachAngleBuilder = require('./OutreachAngleBuilder');
const CompanyEmailGuard = require('./CompanyEmailGuard');

const TARGET = 10;

// ── SMART YIELD: honest limited-contact gate ──
// A real operating business (full identity evidence) that publishes at least ONE
// usable contact channel is a deliverable lead — chipped as verified_limited.
// This never pads with junk: identity fields stay hard-required.
function limitedGate(profile) {
  const contract = profile.contract || {};
  const ok = f => contract[f] && FieldContract.hasValue(contract[f].value) && contract[f].source_url;
  // Identity proof: real name + real service evidence + at least 2 context fields.
  const nameOk = ok('company_name');
  const servicesOk = ok('service_lines');
  const contextOk = ['industry', 'city', 'country'].filter(ok).length >= 2;
  const hasEmail = ok('business_email') && !profile.email_hygiene_rejected;
  const hasPhone = ok('phone_number');
  return {
    limited: nameOk && servicesOk && contextOk && (hasEmail || hasPhone),
    hasEmail, hasPhone
  };
}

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
    const target = Math.max(TARGET, job?.requestedCompanyCount || 0);

    console.log('[ValidationScoringEngine] validate()', {
      jobId: job?.jobId,
      delivered: profiles.length,
      reserves: reserveProfiles.length,
      candidateCount,
      densityTier,
      target: TARGET,
      budgetRemaining: budget.remaining()
    });

    const approved = [];
    const rejectionLedger = [];
    for (const profile of profiles) {
      const scrub = CompanyEmailGuard.sanitizeCompanyEmailInPlace(profile);
      const gate = FieldContract.checkDeliverable(profile.contract || {}, candidateCount);
      if (gate.deliverable && !profile.email_hygiene_rejected) approved.push(profile);
      else rejectionLedger.push({
        candidate_id: profile.candidate_id, company_name: profile.company_name, domain: profile.domain,
        filled_fields: gate.filled_fields, blocking_fields: gate.blocking_fields,
        reasons: scrub.reasons.length ? scrub.reasons.map(r => `email_hygiene:${r}`) : gate.reasons
      });
    }
    const seenDomains = new Set(approved.map(p => p.domain).filter(Boolean));

    rejectionLedger.push(...reserveProfiles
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
      })));

    let promoted = 0;
    const dossierLookup = new Map(dossiers.map(d => [d.candidate_id, d]));
    const newlyPromoted = [];

    for (const reserve of reserveProfiles) {
      if (approved.length >= target) break;
      if (reserve.domain && seenDomains.has(reserve.domain)) continue;

      CompanyEmailGuard.sanitizeCompanyEmailInPlace(reserve);
      if (reserve.deliverable && FieldContract.checkDeliverable(reserve.contract || {}, candidateCount).deliverable && !reserve.email_hygiene_rejected) {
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

        // Promote contacts (including the bounded email recovery) and DM.
        {
          const upgradedRescue = await ContactRescue.promoteReserve(rescueRecord || {
            candidate_id: reserve.candidate_id, company_name: reserve.company_name, domain: reserve.domain,
            email: contract.business_email?.value || null,
            email_source_url: contract.business_email?.source_url || null,
            email_confidence_score: contract.business_email?.confidence || 0,
            email_evidence: contract.business_email?.evidence || null,
            email_recovery_attempted: Boolean(reserve.email_recovery_attempted)
          }, dossier, budget);

          if (upgradedRescue.email) {
            contract.business_email = FieldContract.makeField(
              upgradedRescue.email, upgradedRescue.email_status, upgradedRescue.email_source_url,
              upgradedRescue.email_confidence_score, null, upgradedRescue.email_evidence
            );
            reserve.email_recovery_attempted = Boolean(upgradedRescue.email_recovery_attempted);
            reserve.email_recovery_status = upgradedRescue.email_recovery_status;
            reserve.email_rejection_reasons = upgradedRescue.email_rejection_reasons || [];
          } else if (upgradedRescue.email_hygiene_rejected) {
            contract.business_email = FieldContract.notFound();
            reserve.email_hygiene_rejected = true;
            reserve.email_rejection_reasons = upgradedRescue.email_rejection_reasons || [];
          }
          if (upgradedRescue.phone && !FieldContract.hasValue(contract.phone_number?.value)) {
            contract.phone_number = FieldContract.makeField(upgradedRescue.phone, 'verified', upgradedRescue.phone_source_url, upgradedRescue.phone_confidence_score);
          }
          FieldContract.sanitizeContractEmail(contract, reserve.domain);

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

        const derivedEnrichment = FieldContract.deriveEnrichment(contract);
        for (const [key, value] of Object.entries(derivedEnrichment)) {
          if (contract.enrichment && key in contract.enrichment) contract.enrichment[key] = FieldContract.derived(value, { method: 'computed_from_promoted_contract' });
        }
        const gate = FieldContract.checkDeliverable(contract, candidateCount);

        if (contract.business_email?.value) reserve.email_hygiene_rejected = false;
        if (gate.deliverable && contract.business_email?.value && !reserve.email_hygiene_rejected) {
          const priorRejection = rejectionLedger.findIndex(item => item.candidate_id === reserve.candidate_id);
          if (priorRejection >= 0) rejectionLedger.splice(priorRejection, 1);
          const promotedProfile = {
            ...reserve,
            contract,
            contract_summary: FieldContract.summarizeCompany(contract),
            deliverable: true,
            blocking_fields: [],
            relaxed_fields: gate.relaxed_fields || [],
            filled_fields: gate.filled_fields,
            density_tier: gate.density_tier,
            was_backfilled: true,
            email_hygiene_rejected: false,
            email_rejection_reasons: []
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
          const rejection = {
            candidate_id: reserve.candidate_id,
            company_name: reserve.company_name,
            domain: reserve.domain,
            filled_fields: gate.filled_fields,
            blocking_fields: gate.blocking_fields,
            reasons: gate.reasons,
            backfill_attempted: true
          };
          const priorIndex = rejectionLedger.findIndex(item => item.candidate_id === reserve.candidate_id);
          if (priorIndex >= 0) rejectionLedger[priorIndex] = rejection;
          else rejectionLedger.push(rejection);
        }
      } catch (err) {
        console.warn('[Validation] Promotion failed:', reserve.company_name, err.message);
      }
    }

    // ── SMART YIELD: fill to target with honest limited-contact leads ──
    let limitedAdded = 0;
    if (approved.length < target) {
      const limitedPool = [];
      for (const profile of [...profiles, ...reserveProfiles]) {
        if (approved.some(a => a.candidate_id === profile.candidate_id)) continue;
        if (profile.domain && seenDomains.has(profile.domain)) continue;
        if (!limitedGate(profile).limited) continue;
        limitedPool.push(profile);
      }
      limitedPool.sort((a, b) => (b.filled_fields || 0) - (a.filled_fields || 0));
      for (const profile of limitedPool) {
        if (approved.length >= target) break;
        approved.push({ ...profile, verified_limited: true, was_backfilled: true });
        if (profile.domain) seenDomains.add(profile.domain);
        limitedAdded++;
      }
      if (limitedAdded) console.log('[Validation] SMART YIELD: promoted', limitedAdded, 'verified_limited leads (real businesses, partial contact)');
    }

    const finalCompanies = approved
      .filter(profile => {
        if (profile.verified_limited) return !profile.email_hygiene_rejected || limitedGate(profile).hasPhone;
        CompanyEmailGuard.sanitizeCompanyEmailInPlace(profile);
        return !profile.email_hygiene_rejected && FieldContract.checkDeliverable(profile.contract || {}, candidateCount).deliverable;
      })
      .sort((a, b) => ((b.verified_limited ? 0 : 100) + (b.filled_fields || 0)) - ((a.verified_limited ? 0 : 100) + (a.filled_fields || 0)))
      .slice(0, target);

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

    const targetMet = finalCompanies.length >= target;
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
