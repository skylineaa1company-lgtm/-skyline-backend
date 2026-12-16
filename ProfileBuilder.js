// ProfileBuilder.js
// v5.4 — growth_signal no longer gates delivery.
//   GrowthSignalHunter phase REMOVED (saves ~22 searches per run).
//   Signal inferred from detected tech stack after assembly, at zero cost.
//   Inference is templated from observed tools; absent evidence means absent field.
//   25 contract fields (11 sourced + 14 derived) + 20 enrichment + optional metadata.
'use strict';

const FieldContract = require('./FieldContract');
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

    // ── Phase 1: Assemble contracts + infer growth signal from tech stack ──
    const allProfiles = [];
    let growthInferred = 0;
    const growthRuleHits = {};

    for (const dossier of eligible) {
      const companyName = dossier.company_name;
      const rescue = rescueLookup.get(`id:${dossier.candidate_id}`)
        || rescueLookup.get(`name:${(dossier.company_name || '').toLowerCase()}`)
        || null;

      const fieldData = ProfileBuilder.buildFieldData(dossier, rescue, companyName);
      const contract = FieldContract.assembleCompany(fieldData);

      // Infer growth signal from the tech stack already detected. Zero credits.
      const techStackValue = contract.optional_metadata?.tech_stack?.value || null;
      const website = dossier.website || `https://${dossier.domain}`;
      const inferredGrowth = FieldContract.deriveGrowthFromStack(techStackValue, website);

      if (FieldContract.hasValue(inferredGrowth.value)) {
        contract.optional_metadata.growth_signal = inferredGrowth;
        growthInferred++;
        const ruleId = inferredGrowth.derived_from?.rule_id || 'unknown';
        growthRuleHits[ruleId] = (growthRuleHits[ruleId] || 0) + 1;
      }

      // Patch derived enrichment now that the contract exists
      const derivedEnr = FieldContract.deriveEnrichment(contract);
      for (const [key, val] of Object.entries(derivedEnr)) {
        if (contract.enrichment && key in contract.enrichment) {
          contract.enrichment[key] = FieldContract.derived(val, { method: 'computed_from_contract' });
        }
      }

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
        missing_hard_fields: gate.blocking_fields,
        research_status: dossier.research_status,
        email_hygiene_rejected: Boolean(rescue?.email_hygiene_rejected || dossier.email_hygiene_rejected),
        email_rejection_reasons: [...new Set([...(rescue?.email_rejection_reasons || []), ...(dossier.email_rejection_reasons || [])])].slice(0, 8),
        email_recovery_attempted: Boolean(rescue?.email_recovery_attempted),
        email_recovery_status: rescue?.email_recovery_status || 'not_needed',
        is_reserve: Boolean(rescue?.is_reserve)
      });
    }

    console.log('[ProfileBuilder] Growth signals inferred from tech stack', {
      inferred: growthInferred,
      of: allProfiles.length,
      rate: allProfiles.length ? `${Math.round(growthInferred / allProfiles.length * 100)}%` : '0%',
      byRule: growthRuleHits,
      creditsSpent: 0
    });

    // ── Phase 2: Field repair for near-misses ──
    const stillBlocked = allProfiles.filter(p => !p.deliverable);
    if (stillBlocked.length > 0 && budget?.canAfford(1)) {
      const repaired = await FieldRepairLoop.repair(stillBlocked, budget, eligible, candidateCount);
      console.log('[ProfileBuilder] Field repair resolved', repaired.length, 'profiles');
    }

    // ── Phase 3: Split deliverable vs reserve ──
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

    // ── Phase 4: Outreach angles ──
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
        }
        console.log('[ProfileBuilder] Outreach angles attached', {
          attempted: angleTargets.length,
          attached
        });
      } catch (err) {
        console.warn('[ProfileBuilder] Outreach angle batch failed, continuing:', err.message);
      }
    }

    // ── Final refresh of derived enrichment + summaries after all mutations ──
    for (const profile of allProfiles) {
      const derivedEnr = FieldContract.deriveEnrichment(profile.contract);
      for (const [key, val] of Object.entries(derivedEnr)) {
        if (profile.contract.enrichment && key in profile.contract.enrichment) {
          profile.contract.enrichment[key] = FieldContract.derived(val, { method: 'computed_from_contract' });
        }
      }
      FieldContract.sanitizeContractEmail(profile.contract, profile.domain);
      const gate = FieldContract.checkDeliverable(profile.contract, candidateCount);
      profile.contract_summary = FieldContract.summarizeCompany(profile.contract);
      profile.deliverable = gate.deliverable;
      profile.filled_fields = gate.filled_fields;
      profile.blocking_fields = gate.blocking_fields;
      profile.missing_hard_fields = gate.blocking_fields;
      profile.relaxed_fields = gate.relaxed_fields || [];
      if (profile.deliverable && profile.contract.business_email?.value) {
        profile.email_hygiene_rejected = false;
        profile.email_rejection_reasons = [];
      }
    }

    // Re-partition only after the final hygiene/gate refresh so a stale
    // pre-repair deliverable flag can never leak into delivery or charging.
    deliveredProfiles.length = 0;
    reserveProfiles.length = 0;
    for (const profile of allProfiles) {
      if (profile.deliverable && !profile.is_reserve && !profile.email_hygiene_rejected) deliveredProfiles.push(profile);
      else reserveProfiles.push({ ...profile, is_reserve: true });
    }

    const withServices = allProfiles.filter(p => FieldContract.hasValue(p.contract.service_lines?.value)).length;
    const withClients = allProfiles.filter(p => FieldContract.hasValue(p.contract.key_clients?.value)).length;
    const withProfileUrl = allProfiles.filter(p => FieldContract.hasValue(p.contract.decision_maker_profile_url?.value)).length;
    const withDmTitle = allProfiles.filter(p => FieldContract.hasValue(p.contract.decision_maker_title?.value)).length;
    const withAngles = allProfiles.filter(p => FieldContract.hasValue(p.contract.outreach_angle?.value)).length;
    const withMetadata = allProfiles.filter(p => Object.keys(p.contract.optional_metadata || {}).length > 0).length;
    const withTechStack = allProfiles.filter(p => FieldContract.hasValue(p.contract.optional_metadata?.tech_stack?.value)).length;
    const withGrowth = allProfiles.filter(p => FieldContract.hasValue(p.contract.optional_metadata?.growth_signal?.value)).length;
    const withEnrichment = allProfiles.filter(p => {
      const e = p.contract.enrichment;
      return e && Object.values(e).some(f => FieldContract.hasValue(f?.value));
    }).length;

    const deliveredTechStack = deliveredProfiles.filter(p =>
      FieldContract.hasValue(p.contract.optional_metadata?.tech_stack?.value)
    ).length;
    const deliveredGrowth = deliveredProfiles.filter(p =>
      FieldContract.hasValue(p.contract.optional_metadata?.growth_signal?.value)
    ).length;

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
      tech_stack_filled: withTechStack,
      tech_stack_on_delivered: `${deliveredTechStack}/${deliveredProfiles.length}`,
      growth_signals: withGrowth,
      growth_on_delivered: `${deliveredGrowth}/${deliveredProfiles.length}`,
      optional_metadata_present: withMetadata,
      enrichment_present: withEnrichment,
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
        tech_stack_filled: withTechStack,
        tech_stack_on_delivered: deliveredTechStack,
        growth_signals_inferred: withGrowth,
        growth_on_delivered: deliveredGrowth,
        growth_rule_hits: growthRuleHits,
        enrichment_present: withEnrichment,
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

    // ── decision_maker_profile_url ──
    const profileUrlRaw = rescue?.decision_maker_profile_url || null;
    const profileUrlField = profileUrlRaw
      ? FieldContract.profileUrl(profileUrlRaw, rescue.decision_maker_source_url || profileUrlRaw, domain, 0.85)
      : FieldContract.notFound();

    const proofTierField = FieldContract.deriveProofTier(profileUrlField);

    // ── DM title / seniority ──
    const dmTitleField = rescue?.decision_maker_title
      ? FieldContract.verified(rescue.decision_maker_title, rescue.decision_maker_source_url, 0.85)
      : FieldContract.notFound();
    const seniorityField = FieldContract.deriveSeniority(dmTitleField);

    // ── Email classification ──
    const emailStatus = rescue?.email ? FieldContract.classifyEmail(rescue.email) : 'not_found';

    // ── Optional metadata ──
    // tech_stack: parsed in DeepResearcher from HTML already fetched. Zero cost.
    const techStackRaw = dossier.tech_stack || null;
    const techStackField = (techStackRaw && Array.isArray(techStackRaw.all) && techStackRaw.all.length)
      ? FieldContract.makeField(techStackRaw, 'verified', website, 0.85, {
          method: 'signature_match_on_homepage_html',
          detected_count: techStackRaw.all.length
        })
      : null;

    const foundedRaw = fv(f, 'founded_year');
    const linkedinRaw = rescue?.decision_maker_linkedin || null;

    // ── Enrichment: head tags ──
    const headEnrichment = FieldContract.parseHeadEnrichment(dossier.homepage_head_html, website);

    // ── Enrichment: from existing findings ──
    const descRaw = fv(f, 'description');
    const firstQuery = dossier.search_logs?.[0]?.query || null;

    return {
      // SOURCED (11) — growth_signal removed from this list in v5.4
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
      business_email: rescue?.email
        ? FieldContract.makeField(rescue.email, emailStatus, rescue.email_source_url, rescue.email_confidence_score || 0.7, null, rescue.email_evidence || fv(f, 'business_email')?.evidence)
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
      outreach_angle: FieldContract.notFound(),
      source_urls: FieldContract.derived(sources.length > 0 ? sources : [website], { method: 'aggregated_extraction_urls' }),
      last_verified: FieldContract.derived(dossier.researched_at || new Date().toISOString(), { method: 'extraction_timestamp' }),

      // OPTIONAL METADATA
      tech_stack: techStackField,
      growth_signal: null, // inferred in buildProfiles after assembly
      founded_year: foundedRaw
        ? FieldContract.verified(foundedRaw.value, foundedRaw.source_url, foundedRaw.confidence || 0.7)
        : null,
      decision_maker_linkedin: linkedinRaw
        ? FieldContract.verified(linkedinRaw, rescue.decision_maker_source_url || linkedinRaw, 0.9)
        : null,

      // ENRICHMENT (20) — head tags
      meta_description: headEnrichment.meta_description || null,
      og_title: headEnrichment.og_title || null,
      og_description: headEnrichment.og_description || null,
      twitter_handle: headEnrichment.twitter_handle || null,
      favicon_url: headEnrichment.favicon_url || null,
      canonical_url: headEnrichment.canonical_url || null,
      language: headEnrichment.language || null,
      theme_color: headEnrichment.theme_color || null,

      // ENRICHMENT — existing findings
      company_description: descRaw ? descRaw.value : null,
      business_type: dossier.business_type || f.business_type || null,
      icp_match_evidence: f.icp_match_evidence || null,
      supporting_sources: f.supporting_sources || null,
      research_status: dossier.research_status || null,
      search_query_matched: firstQuery || null,

      // ENRICHMENT — derived: patched post-assembly in buildProfiles
      email_domain_type: null,
      has_phone: null,
      has_decision_maker: null,
      service_line_count: null,
      key_client_count: null,
      data_completeness_pct: null
    };
  }
}

module.exports = ProfileBuilder;
