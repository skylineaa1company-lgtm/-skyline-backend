// ProfileBuilder.js
// v5.1 — Assembles the v5.1 contract (26 fields: 12 sourced, 14 derived).
//   service_lines + key_clients replace employee gates
//   decision_maker_profile_url with proof tier replaces LinkedIn-only
//   decision_maker_title restored as a gated sourced field
//   Team size / founded_year / LinkedIn ride as optional_metadata, never gate
//   Calls OutreachAngleBuilder AFTER the gate passes (bonus, never blocks)
'use strict';

const FieldContract = require('./FieldContract');
const GrowthSignalHunter = require('./GrowthSignalHunter');
const FieldRepairLoop = require('./FieldRepairLoop');
const OutreachAngleBuilder = require('./OutreachAngleBuilder');

function fv(findings, field) {
  const f = findings?.[field];
  if (!f) return null;
  const v = f.value;
  if (v === null || v === undefined || v === '') return null;
  if (Array.isArray(v) && v.length === 0) return null;
  return f;
}

class ProfileBuilder {
  static async buildProfiles(job, dependencies = {}) {
    const { searchJobRepository, budget } = dependencies;
    if (!searchJobRepository) throw new Error('searchJobRepository is required.');

    const dossiers = job?.researchResult?.research_dossiers || [];
    const rescueResult = job?.contactRescueResult || {};
    const rescued = rescueResult.rescued_companies || [];
    const reserves = rescueResult.reserve_companies || [];

    // Optional: what the user sells, if the ICP carries it. Absent is fine.
    const userOffer = job?.icp?.user_offer || job?.icp?.seller_offer || null;

    console.log('[ProfileBuilder] buildProfiles()', {
      jobId: job?.jobId,
      dossiers: dossiers.length,
      rescued: rescued.length,
      reserves: reserves.length,
      hasUserOffer: Boolean(userOffer)
    });

    const rescueLookup = new Map();
    [...rescued, ...reserves].forEach(r => {
      if (r.candidate_id) rescueLookup.set(`id:${r.candidate_id}`, r);
      if (r.company_name) rescueLookup.set(`name:${(r.company_name || '').toLowerCase()}`, r);
    });

    const eligible = dossiers.filter(d =>
      d.findings &&
      d.findings.is_valid_marketing_agency !== false &&
      ['completed', 'partial'].includes(d.research_status)
    );

    const candidateCount = eligible.length;
    const densityTier = FieldContract.getDensityTier(candidateCount);
    const requiredSourced = FieldContract.getRequiredSourcedFields(densityTier);

    console.log('[ProfileBuilder] Density tier:', {
      candidateCount,
      tier: densityTier,
      requiredSourced: requiredSourced.length
    });

    // ── Phase 1: Assemble contracts ──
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

    // ── Phase 2: Growth signal hunt (only when required at this tier) ──
    const growthRequired = requiredSourced.includes('growth_signal');
    const needsGrowth = growthRequired
      ? allProfiles.filter(p =>
          !p.deliverable &&
          p.blocking_fields.includes('growth_signal') &&
          p.blocking_fields.length <= 3
        )
      : [];

    if (needsGrowth.length > 0 && budget?.canAfford(1)) {
      console.log('[ProfileBuilder] Hunting growth signals for', needsGrowth.length, 'profiles');

      const growthDossiers = needsGrowth
        .map(p => eligible.find(d => d.candidate_id === p.candidate_id))
        .filter(Boolean);

      const signals = await GrowthSignalHunter.huntBatch(growthDossiers, budget);

      for (const profile of needsGrowth) {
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

          const gate = FieldContract.checkDeliverable(profile.contract, candidateCount);
          profile.deliverable = gate.deliverable;
          profile.blocking_fields = gate.blocking_fields;
          profile.relaxed_fields = gate.relaxed_fields || [];
          profile.filled_fields = gate.filled_fields;
          profile.density_tier = gate.density_tier;
          profile.contract_summary = FieldContract.summarizeCompany(profile.contract);

          if (gate.deliverable) {
            console.log('[ProfileBuilder] Growth signal resolved', { company: profile.company_name });
          }
        }
      }
    }

    // ── Phase 3: Field repair for near-misses ──
    // candidateCount MUST be passed so the re-gate uses the same density tier.
    const stillBlocked = allProfiles.filter(p => !p.deliverable);
    if (stillBlocked.length > 0 && budget?.canAfford(1)) {
      const repaired = await FieldRepairLoop.repair(stillBlocked, budget, eligible, candidateCount);
      console.log('[ProfileBuilder] Field repair resolved', repaired.length, 'profiles');
    }

    // ── Phase 4: Split deliverable vs reserve ──
    const deliveredProfiles = [];
    const reserveProfiles = [];

    for (const profile of allProfiles) {
      if (profile.deliverable) {
        if (profile.is_reserve) reserveProfiles.push(profile);
        else deliveredProfiles.push(profile);
      } else {
        reserveProfiles.push({ ...profile, is_reserve: true });
      }
    }

    // ── Phase 5: Outreach angles — ONLY for gate-passed profiles ──
    // Zero search credits. Suppressed rather than padded when evidence is thin.
    // Never affects deliverability.
    const angleTargets = [...deliveredProfiles, ...reserveProfiles.filter(p => p.deliverable)];
    if (angleTargets.length > 0) {
      try {
        const angles = await OutreachAngleBuilder.buildBatch(angleTargets, userOffer);
        let attached = 0;
        for (const profile of angleTargets) {
          const result = angles.get(profile.candidate_id);
          if (result && result.angle) {
            profile.contract.outreach_angle = FieldContract.validateOutreachAngle(
              result.angle,
              result.cited_fields,
              profile.contract
            );
            if (FieldContract.hasValue(profile.contract.outreach_angle.value)) attached++;
          }
          profile.contract_summary = FieldContract.summarizeCompany(profile.contract);
        }
        console.log('[ProfileBuilder] Outreach angles attached', {
          attempted: angleTargets.length,
          attached
        });
      } catch (err) {
        console.warn('[ProfileBuilder] Outreach angle batch failed, continuing:', err.message);
      }
    }

    const withServices = allProfiles.filter(p => FieldContract.hasValue(p.contract.service_lines?.value)).length;
    const withClients = allProfiles.filter(p => FieldContract.hasValue(p.contract.key_clients?.value)).length;
    const withProfileUrl = allProfiles.filter(p => FieldContract.hasValue(p.contract.decision_maker_profile_url?.value)).length;
    const withDmTitle = allProfiles.filter(p => FieldContract.hasValue(p.contract.decision_maker_title?.value)).length;
    const withAngles = allProfiles.filter(p => FieldContract.hasValue(p.contract.outreach_angle?.value)).length;
    const withMetadata = allProfiles.filter(p => Object.keys(p.contract.optional_metadata || {}).length > 0).length;

    console.log('[ProfileBuilder] FINAL', {
      jobId: job?.jobId,
      eligible: eligible.length,
      densityTier,
      delivered: deliveredProfiles.length,
      reserves: reserveProfiles.length,
      service_lines_filled: withServices,
      key_clients_filled: withClients,
      profile_urls_filled: withProfileUrl,
      dm_titles_filled: withDmTitle,
      outreach_angles: withAngles,
      optional_metadata_present: withMetadata,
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
        service_lines_filled: withServices,
        key_clients_filled: withClients,
        profile_urls_filled: withProfileUrl,
        dm_titles_filled: withDmTitle,
        outreach_angles: withAngles,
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
   * Build raw field data. Zero fallback injection.
   * Every sourced field needs a real value + source_url or it stays notFound.
   */
  static buildFieldData(dossier, rescue, companyName) {
    const f = dossier.findings || {};
    const website = dossier.website || `https://${dossier.domain}`;
    const domain = dossier.domain;

    const sources = Array.from(new Set([
      website,
      ...(f.supporting_sources || []),
      rescue?.email_source_url,
      rescue?.phone_source_url,
      rescue?.decision_maker_source_url,
      rescue?.decision_maker_profile_url
    ].filter(u => typeof u === 'string' && u.trim())));

    const whyItMatches = f.icp_match_evidence?.length
      ? `${companyName} matches the ICP based on evidence:\n\n${f.icp_match_evidence.slice(0, 5).map(e => `- ${e}`).join('\n')}`
      : `${companyName} was identified as a matching company based on the search criteria.`;

    // ── service_lines ──
    const slRaw = fv(f, 'service_lines');
    const slNormalized = slRaw ? FieldContract.normalizeServiceLines(slRaw.value) : [];
    const serviceLinesField = slNormalized.length > 0
      ? FieldContract.verified(slNormalized, slRaw.source_url, slRaw.confidence || 0.85)
      : FieldContract.notFound();

    // ── key_clients ──
    const kcRaw = fv(f, 'key_clients');
    const kcNormalized = kcRaw ? FieldContract.normalizeKeyClients(kcRaw.value) : [];
    const keyClientsField = kcNormalized.length > 0
      ? FieldContract.verified(kcNormalized, kcRaw.source_url, kcRaw.confidence || 0.8)
      : FieldContract.notFound();

    // ── decision_maker_profile_url with proof tier ──
    const profileUrlRaw = rescue?.decision_maker_profile_url || null;
    const profileUrlField = profileUrlRaw
      ? FieldContract.profileUrl(
          profileUrlRaw,
          rescue.decision_maker_source_url || profileUrlRaw,
          domain,
          0.85
        )
      : FieldContract.notFound();

    const proofTierField = FieldContract.deriveProofTier(profileUrlField);

    // ── DM title (gated sourced field in v5.1) / seniority (derived) ──
    const dmTitleField = rescue?.decision_maker_title
      ? FieldContract.verified(rescue.decision_maker_title, rescue.decision_maker_source_url, 0.85)
      : FieldContract.notFound();
    const seniorityField = FieldContract.deriveSeniority(dmTitleField);

    // ── Email classification ──
    const emailStatus = rescue?.email ? FieldContract.classifyEmail(rescue.email) : 'not_found';

    // ── Optional metadata (never gates) ──
    const empRangeRaw = fv(f, 'employee_count_range');
    const foundedRaw = fv(f, 'founded_year');
    const linkedinRaw = rescue?.decision_maker_linkedin || null;

    return {
      // SOURCED (12)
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
      service_lines: serviceLinesField,
      key_clients: keyClientsField,
      growth_signal: FieldContract.notFound(), // GrowthSignalHunter fills in Phase 2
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
      decision_maker_profile_url: profileUrlField,

      // DERIVED (14)
      company_domain: FieldContract.derived(domain, { method: 'parsed_from_url', input: website }),
      official_website: FieldContract.derived(website, { method: 'smoke_test_verified' }),
      email_status: FieldContract.derived(emailStatus, { method: 'classified_from_email', input_field: 'business_email' }),
      email_confidence_score: FieldContract.derived(rescue?.email_confidence_score ?? 0, { method: 'computed_from_source_quality' }),
      email_source_url: FieldContract.derived(rescue?.email_source_url || null, { method: 'extraction_page', input_field: 'business_email' }),
      phone_status: FieldContract.derived(rescue?.phone_status || 'not_found', { method: 'from_phone_presence' }),
      phone_confidence_score: FieldContract.derived(rescue?.phone_confidence_score ?? 0, { method: 'computed_from_source_quality' }),
      phone_source_url: FieldContract.derived(rescue?.phone_source_url || null, { method: 'extraction_page', input_field: 'phone_number' }),
      decision_maker_seniority: seniorityField,
      decision_maker_proof_tier: proofTierField,
      why_it_matches: FieldContract.derived(whyItMatches, { method: 'ai_synthesis_of_evidence' }),
      outreach_angle: FieldContract.notFound(), // OutreachAngleBuilder fills in Phase 5
      source_urls: FieldContract.derived(sources.length > 0 ? sources : [website], { method: 'aggregated_extraction_urls' }),
      last_verified: FieldContract.derived(dossier.researched_at || new Date().toISOString(), { method: 'extraction_timestamp' }),

      // OPTIONAL METADATA — outside the gate
      employee_count_range: empRangeRaw
        ? FieldContract.rangeOnly(empRangeRaw.value, empRangeRaw.source_url, empRangeRaw.confidence || 0.7)
        : null,
      founded_year: foundedRaw
        ? FieldContract.verified(foundedRaw.value, foundedRaw.source_url, foundedRaw.confidence || 0.7)
        : null,
      decision_maker_linkedin: linkedinRaw
        ? FieldContract.verified(linkedinRaw, rescue.decision_maker_source_url || linkedinRaw, 0.9)
        : null
    };
  }
}

module.exports = ProfileBuilder;
