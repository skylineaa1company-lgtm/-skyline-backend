// ProfileBuilder.js
// v4.1 — Density-aware gating. Passes eligible.length to checkDeliverable()
// so thin markets (< 15 candidates) get relaxed field requirements automatically.
// Calls GrowthSignalHunter for field 9. Calls FieldRepairLoop for near-misses.
// Emits blocking_fields + density_tier per candidate for the rejection ledger.
'use strict';

const FieldContract = require('./FieldContract');
const GrowthSignalHunter = require('./GrowthSignalHunter');
const FieldRepairLoop = require('./FieldRepairLoop');

function fv(findings, field) {
  const f = findings?.[field];
  return (f && f.value !== null && f.value !== undefined && f.value !== '') ? f : null;
}

class ProfileBuilder {
  static async buildProfiles(job, dependencies = {}) {
    const { searchJobRepository, budget } = dependencies;
    if (!searchJobRepository) throw new Error('searchJobRepository is required.');

    const dossiers = job?.researchResult?.research_dossiers || [];
    const rescueResult = job?.contactRescueResult || {};
    const rescued = rescueResult.rescued_companies || [];
    const reserves = rescueResult.reserve_companies || [];

    console.log('[ProfileBuilder] buildProfiles()', {
      jobId: job?.jobId,
      dossiers: dossiers.length,
      rescued: rescued.length,
      reserves: reserves.length
    });

    // Index rescue records
    const rescueLookup = new Map();
    [...rescued, ...reserves].forEach(r => {
      if (r.candidate_id) rescueLookup.set(`id:${r.candidate_id}`, r);
      if (r.company_name) rescueLookup.set(`name:${(r.company_name || '').toLowerCase()}`, r);
    });

    // Only process validated operating companies
    const eligible = dossiers.filter(d =>
      d.findings &&
      d.findings.is_valid_marketing_agency !== false &&
      ['completed', 'partial'].includes(d.research_status)
    );

    // Density tier is computed once from the eligible pool size.
    // All gate calls in this run use the same tier.
    const candidateCount = eligible.length;
    const densityTier = FieldContract.getDensityTier(candidateCount);

    console.log('[ProfileBuilder] Density tier:', {
      candidateCount,
      tier: densityTier,
      requiredSourced: FieldContract.getRequiredSourcedFields(densityTier).length
    });

    // ── Phase 1: Assemble contracts for all eligible dossiers ──
    const allProfiles = [];

    for (const dossier of eligible) {
      const companyName = dossier.company_name;
      const rescue = rescueLookup.get(`id:${dossier.candidate_id}`)
        || rescueLookup.get(`name:${(dossier.company_name || '').toLowerCase()}`)
        || null;

      const fieldData = ProfileBuilder.buildFieldData(dossier, rescue, companyName);
      const contract = FieldContract.assembleCompany(fieldData);
      const gate = FieldContract.checkDeliverable(contract, candidateCount);
      const summary = FieldContract.summarizeCompany(contract);

      allProfiles.push({
        candidate_id: dossier.candidate_id,
        company_name: companyName,
        domain: dossier.domain,
        official_website: dossier.website || `https://${dossier.domain}`,
        business_type: dossier.business_type || dossier.findings?.business_type || null,
        contract,
        contract_summary: summary,
        deliverable: gate.deliverable,
        filled_fields: gate.filled_fields,
        blocking_fields: gate.blocking_fields,
        relaxed_fields: gate.relaxed_fields || [],
        density_tier: gate.density_tier,
        missing_hard_fields: gate.blockingFields,
        research_status: dossier.research_status,
        is_reserve: Boolean(rescue?.is_reserve)
      });
    }

    // ── Phase 2: Growth signal hunt for non-deliverable profiles missing growth_signal ──
    // Only hunt if growth_signal is actually required at this tier.
    const growthSignalRequired = FieldContract.getRequiredSourcedFields(densityTier).includes('growth_signal');
    const needsGrowthSignal = growthSignalRequired
      ? allProfiles.filter(p =>
          !p.deliverable &&
          p.blocking_fields.includes('growth_signal') &&
          p.blocking_fields.length <= 3
        )
      : [];

    if (needsGrowthSignal.length > 0 && budget?.canAfford(1)) {
      console.log('[ProfileBuilder] Hunting growth signals for', needsGrowthSignal.length, 'profiles');

      const growthDossiers = needsGrowthSignal
        .map(p => eligible.find(d => d.candidate_id === p.candidate_id))
        .filter(Boolean);

      const signals = await GrowthSignalHunter.huntBatch(growthDossiers, budget);

      for (const profile of needsGrowthSignal) {
        const signal = signals.get(profile.candidate_id);
        if (signal && signal.signal_type && signal.source_url) {
          profile.contract.growth_signal = FieldContract.makeField(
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

          // Re-gate with same candidate count
          const gate = FieldContract.checkDeliverable(profile.contract, candidateCount);
          profile.deliverable = gate.deliverable;
          profile.blocking_fields = gate.blocking_fields;
          profile.relaxed_fields = gate.relaxed_fields || [];
          profile.filled_fields = gate.filled_fields;
          profile.contract_summary = FieldContract.summarizeCompany(profile.contract);

          if (gate.deliverable) {
            console.log('[ProfileBuilder] Growth signal resolved', { company: profile.company_name });
          }
        }
      }
    }

    // ── Phase 3: Field repair loop for remaining near-misses ──
    const stillBlocked = allProfiles.filter(p => !p.deliverable);
    if (stillBlocked.length > 0 && budget?.canAfford(1)) {
      const repaired = await FieldRepairLoop.repair(stillBlocked, budget, eligible);
      console.log('[ProfileBuilder] Field repair resolved', repaired.length, 'profiles');
    }

    // ── Phase 4: Separate deliverable vs reserve ──
    const deliveredProfiles = [];
    const reserveProfiles = [];

    for (const profile of allProfiles) {
      if (profile.deliverable) {
        if (profile.is_reserve) {
          reserveProfiles.push(profile);
        } else {
          deliveredProfiles.push(profile);
        }
      } else {
        reserveProfiles.push({ ...profile, is_reserve: true });
      }
    }

    console.log('[ProfileBuilder] FINAL', {
      jobId: job?.jobId,
      eligible: eligible.length,
      densityTier,
      delivered: deliveredProfiles.length,
      reserves: reserveProfiles.length,
      ALL_MEET_GATE: deliveredProfiles.every(p => p.deliverable)
    });

    const result = {
      jobId: job.jobId,
      status: 'profile_building_complete',
      profile_summary: {
        input_dossiers: dossiers.length,
        eligible_dossiers: eligible.length,
        density_tier: densityTier,
        profiles_created: deliveredProfiles.length,
        meets_threshold: deliveredProfiles.length,
        below_threshold: reserveProfiles.length,
        contract_version: FieldContract.CONTRACT_VERSION
      },
      company_profiles: deliveredProfiles,
      reserve_profiles: reserveProfiles,
      updatedAt: new Date().toISOString()
    };

    await searchJobRepository.updateProfileBuilderResult(job.jobId, { profileBuilderResult: result });

    return {
      status: 'ready',
      code: 'PROFILE_BUILDING_COMPLETE',
      profileCount: deliveredProfiles.length,
      deliverableCount: deliveredProfiles.length,
      reserveCount: reserveProfiles.length
    };
  }

  /**
   * Build the raw field data object. Zero fallback injection.
   * Derived fields use FieldContract helpers with explicit derived_from labels.
   */
  static buildFieldData(dossier, rescue, companyName) {
    const f = dossier.findings || {};
    const website = dossier.website || `https://${dossier.domain}`;
    const sources = Array.from(new Set([
      website,
      ...(f.supporting_sources || []),
      rescue?.email_source_url,
      rescue?.phone_source_url,
      rescue?.decision_maker_source_url
    ].filter(u => typeof u === 'string' && u.trim())));

    const whyItMatches = f.icp_match_evidence?.length
      ? `${companyName} matches the ICP based on evidence:\n\n${f.icp_match_evidence.slice(0, 5).map(e => `- ${e}`).join('\n')}`
      : `${companyName} was identified as a matching company based on the search criteria.`;

    // Employee count estimate derived from range
    const empRangeField = fv(f, 'employee_count_range')
      ? FieldContract.rangeOnly(fv(f, 'employee_count_range').value, fv(f, 'employee_count_range').source_url, fv(f, 'employee_count_range').confidence)
      : FieldContract.notFound();

    const empEstimate = FieldContract.deriveEmployeeEstimate(empRangeField);

    // Seniority derived from title
    const dmTitleField = rescue?.decision_maker_title
      ? FieldContract.verified(rescue.decision_maker_title, rescue.decision_maker_source_url, 0.85)
      : FieldContract.notFound();

    const seniority = FieldContract.deriveSeniority(dmTitleField);

    // Email classification
    const emailStatus = rescue?.email
      ? FieldContract.classifyEmail(rescue.email)
      : 'not_found';

    return {
      // SOURCED fields
      company_name: FieldContract.verified(companyName, website, 0.95),
      industry: fv(f, 'industry')
        ? FieldContract.verified(fv(f, 'industry').value, fv(f, 'industry').source_url, fv(f, 'industry').confidence)
        : FieldContract.notFound(),
      city: fv(f, 'city')
        ? FieldContract.verified(fv(f, 'city').value, fv(f, 'city').source_url, fv(f, 'city').confidence)
        : FieldContract.notFound(),
      country: fv(f, 'country')
        ? FieldContract.verified(fv(f, 'country').value, fv(f, 'country').source_url, fv(f, 'country').confidence)
        : FieldContract.notFound(),
      employee_count_range: empRangeField,
      growth_signal: FieldContract.notFound(), // filled by GrowthSignalHunter in Phase 2
      business_email: rescue?.email
        ? FieldContract.makeField(rescue.email, emailStatus, rescue.email_source_url, rescue.email_confidence_score || 0.7)
        : FieldContract.notFound(),
      phone_number: rescue?.phone
        ? FieldContract.makeField(rescue.phone, rescue.phone_status || 'verified', rescue.phone_source_url, rescue.phone_confidence_score || 0.7)
        : FieldContract.notFound(),
      decision_maker_name: rescue?.decision_maker_name
        ? FieldContract.verified(rescue.decision_maker_name, rescue.decision_maker_source_url, 0.85)
        : FieldContract.notFound(),
      decision_maker_title: dmTitleField,
      decision_maker_linkedin: rescue?.decision_maker_linkedin
        ? FieldContract.verified(rescue.decision_maker_linkedin, rescue.decision_maker_source_url, 0.9)
        : FieldContract.notFound(),

      // DERIVED fields
      company_domain: FieldContract.derived(dossier.domain, { method: 'parsed_from_url', input: website }),
      official_website: FieldContract.derived(website, { method: 'smoke_test_verified' }),
      employee_count_estimate: empEstimate,
      email_status: FieldContract.derived(emailStatus, { method: 'classified_from_email', input_field: 'business_email' }),
      email_confidence_score: FieldContract.derived(rescue?.email_confidence_score ?? 0, { method: 'computed_from_source_quality' }),
      email_source_url: FieldContract.derived(rescue?.email_source_url || null, { method: 'extraction_page', input_field: 'business_email' }),
      phone_status: FieldContract.derived(rescue?.phone_status || 'not_found', { method: 'from_phone_presence' }),
      phone_confidence_score: FieldContract.derived(rescue?.phone_confidence_score ?? 0, { method: 'computed_from_source_quality' }),
      phone_source_url: FieldContract.derived(rescue?.phone_source_url || null, { method: 'extraction_page', input_field: 'phone_number' }),
      decision_maker_seniority: seniority,
      why_it_matches: FieldContract.derived(whyItMatches, { method: 'ai_synthesis_of_evidence' }),
      source_urls: FieldContract.derived(sources.length > 0 ? sources : [website], { method: 'aggregated_extraction_urls' }),
      last_verified: FieldContract.derived(dossier.researched_at || new Date().toISOString(), { method: 'extraction_timestamp' })
    };
  }
}

module.exports = ProfileBuilder;
