// ValidationScoringEngine.js
// v4 — Funnel-aware backfill. Only 24/24 profiles reach delivery.
// Rejection ledger records every rejected candidate with its blocking field.
// Honest count when under 10.
'use strict';

const FieldContract = require('./FieldContract');
const ContactRescue = require('./ContactRescue');
const GrowthSignalHunter = require('./GrowthSignalHunter');

const TARGET = 10;

class ValidationScoringEngine {
  static async validate(job, dependencies = {}) {
    const { searchJobRepository, budget } = dependencies;
    if (!searchJobRepository) throw new Error('searchJobRepository is required.');
    if (!budget?.runSearch) throw new Error('SearchBudget instance is required.');

    const profiles = job?.profileBuilderResult?.company_profiles || [];
    const reserveProfiles = job?.profileBuilderResult?.reserve_profiles || [];
    const dossiers = job?.researchResult?.research_dossiers || [];

    console.log('[ValidationScoringEngine] validate()', {
      jobId: job?.jobId,
      delivered: profiles.length,
      reserves: reserveProfiles.length,
      target: TARGET,
      budgetRemaining: budget.remaining()
    });

    // All profiles from ProfileBuilder already passed the 24/24 gate.
    const approved = [...profiles];
    const seenDomains = new Set(approved.map(p => p.domain).filter(Boolean));

    // ── Rejection ledger: every non-deliverable profile with its blocking fields ──
    const rejectionLedger = reserveProfiles
      .filter(p => !p.deliverable)
      .map(p => ({
        candidate_id: p.candidate_id,
        company_name: p.company_name,
        domain: p.domain,
        filled_fields: p.filled_fields,
        blocking_fields: p.blocking_fields || [],
        reasons: p.contract ? FieldContract.checkDeliverable(p.contract).reasons : []
      }));

    // ── Backfill: promote reserves until we reach TARGET ──
    let promoted = 0;
    const dossierLookup = new Map(dossiers.map(d => [d.candidate_id, d]));

    for (const reserve of reserveProfiles) {
      if (approved.length >= TARGET) break;
      if (!budget.canAfford(3)) {
        console.warn('[Validation] Budget exhausted during backfill');
        break;
      }
      if (reserve.domain && seenDomains.has(reserve.domain)) continue;
      if (reserve.deliverable) {
        // Already passed gate in ProfileBuilder (e.g., after repair)
        approved.push({ ...reserve, was_backfilled: true });
        if (reserve.domain) seenDomains.add(reserve.domain);
        promoted++;
        continue;
      }

      const dossier = dossierLookup.get(reserve.candidate_id);
      const rescueRecord = job?.contactRescueResult?.reserve_companies?.find(
        r => r.candidate_id === reserve.candidate_id
      );

      if (!dossier) continue;

      try {
        // Promote: run DM hunt + growth signal hunt, rebuild contract, re-gate
        let upgraded = reserve;

        if (rescueRecord) {
          const promotedRescue = await ContactRescue.promoteRescue(rescueRecord, dossier, budget);
          upgraded = { ...upgraded, ...promotedRescue };
        }

        // Try growth signal if that's the blocker
        const missingGrowth = reserve.blocking_fields?.includes('growth_signal');
        if (missingGrowth && budget.canAfford(1)) {
          const signal = await GrowthSignalHunter.hunt(dossier, budget);
          if (signal && signal.signal_type && signal.source_url) {
            upgraded.contract = upgraded.contract || {};
            upgraded.contract.growth_signal = FieldContract.makeField(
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

        // Re-gate
        if (upgraded.contract) {
          const gate = FieldContract.checkDeliverable(upgraded.contract);
          if (gate.deliverable) {
            approved.push({
              ...upgraded,
              deliverable: true,
              blocking_fields: [],
              was_backfilled: true
            });
            if (reserve.domain) seenDomains.add(reserve.domain);
            promoted++;
            console.log('[Validation] Reserve promoted', {
              company: reserve.company_name,
              approvedSoFar: approved.length
            });
          } else {
            // Add to rejection ledger with updated blocking fields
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
        }
      } catch (err) {
        console.warn('[Validation] Promotion failed:', reserve.company_name, err.message);
      }
    }

    // Sort by completeness, take top TARGET
    const finalCompanies = approved
      .sort((a, b) => (b.filled_fields || 0) - (a.filled_fields || 0))
      .slice(0, TARGET);

    const targetMet = finalCompanies.length >= TARGET;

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
        rejection_ledger_size: rejectionLedger.length,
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
      rejections: rejectionLedger.length,
      credits: budget.spent
    });

    if (!targetMet) {
      console.log('[ValidationScoringEngine] HONEST COUNT: delivered', finalCompanies.length, 'of', TARGET);
      console.log('[ValidationScoringEngine] Top blocking fields:',
        rejectionLedger
          .flatMap(r => r.blocking_fields)
          .reduce((acc, f) => { acc[f] = (acc[f] || 0) + 1; return acc; }, {})
      );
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
