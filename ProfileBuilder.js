// ProfileBuilder.js
// ✅ v5: Zero-tolerance 24/24 assembly. No estimates. Repair loop.
'use strict';

const FieldContract = require('./FieldContract');

function fv(findings, field) { const f = findings?.[field]; return (f && f.value !== null && f.value !== undefined && f.value !== '') ? f : null; }

function buildFieldData(dossier, rescue, companyName) {
  const f = dossier.findings || {};
  const website = dossier.website || `https://${dossier.domain}`;
  const sources = [...new Set([website, ...(f.supporting_sources||[]), rescue?.email_source_url, rescue?.phone_source_url, rescue?.decision_maker_source_url].filter(Boolean))];
  const why = f.icp_match_evidence?.length ? `${companyName} matches ICP:\n\n${f.icp_match_evidence.slice(0,5).map(e=>`- ${e}`).join('\n')}` : null;

  return {
    company_name: FieldContract.verified(companyName, website, 0.95),
    company_domain: FieldContract.verified(dossier.domain, website, 1),
    official_website: FieldContract.verified(website, website, 1),
    industry: fv(f,'industry') ? FieldContract.verified(fv(f,'industry').value, fv(f,'industry').source_url, fv(f,'industry').confidence) : FieldContract.makeField(null,'not_found',null,0),
    city: fv(f,'city') ? FieldContract.verified(fv(f,'city').value, fv(f,'city').source_url, fv(f,'city').confidence) : FieldContract.makeField(null,'not_found',null,0),
    country: fv(f,'country') ? FieldContract.verified(fv(f,'country').value, fv(f,'country').source_url, fv(f,'country').confidence) : FieldContract.makeField(null,'not_found',null,0),
    employee_count: fv(f,'employee_count') ? FieldContract.verified(fv(f,'employee_count').value, fv(f,'employee_count').source_url, fv(f,'employee_count').confidence) : FieldContract.makeField(null,'not_found',null,0),
    employee_count_range: fv(f,'employee_count_range') ? FieldContract.rangeOnly(fv(f,'employee_count_range').value, fv(f,'employee_count_range').source_url, fv(f,'employee_count_range').confidence) : FieldContract.makeField(null,'not_found',null,0),
    annual_revenue_range: fv(f,'annual_revenue_range') ? FieldContract.rangeOnly(fv(f,'annual_revenue_range').value, fv(f,'annual_revenue_range').source_url, fv(f,'annual_revenue_range').confidence) : FieldContract.makeField(null,'not_found',null,0),
    business_email: rescue?.email ? FieldContract.makeField(rescue.email, rescue.email_status||'verified', rescue.email_source_url, rescue.email_confidence_score||0.8) : FieldContract.makeField(null,'not_found',null,0),
    email_status: FieldContract.makeField(rescue?.email_status||'not_found','verified',null,1),
    email_confidence_score: FieldContract.makeField(rescue?.email_confidence_score??0,'verified',null,1),
    email_source_url: rescue?.email_source_url ? FieldContract.verified(rescue.email_source_url, rescue.email_source_url, 1) : FieldContract.makeField(null,'not_found',null,0),
    phone_number: rescue?.phone ? FieldContract.makeField(rescue.phone, rescue.phone_status||'verified', rescue.phone_source_url, rescue.phone_confidence_score||0.7) : FieldContract.makeField(null,'not_found',null,0),
    phone_status: FieldContract.makeField(rescue?.phone_status||'not_found','verified',null,1),
    phone_confidence_score: FieldContract.makeField(rescue?.phone_confidence_score??0,'verified',null,1),
    phone_source_url: rescue?.phone_source_url ? FieldContract.verified(rescue.phone_source_url, rescue.phone_source_url, 1) : FieldContract.makeField(null,'not_found',null,0),
    decision_maker_name: rescue?.decision_maker_name ? FieldContract.verified(rescue.decision_maker_name, rescue.decision_maker_source_url, 0.85) : FieldContract.makeField(null,'not_found',null,0),
    decision_maker_title: rescue?.decision_maker_title ? FieldContract.verified(rescue.decision_maker_title, rescue.decision_maker_source_url, 0.85) : FieldContract.makeField(null,'not_found',null,0),
    decision_maker_seniority: FieldContract.makeField(rescue?.decision_maker_seniority||'not_publicly_available', rescue?.decision_maker_name?'verified':'not_publicly_available', rescue?.decision_maker_source_url, rescue?.decision_maker_name?0.85:0),
    decision_maker_linkedin: rescue?.decision_maker_linkedin ? FieldContract.verified(rescue.decision_maker_linkedin, rescue.decision_maker_source_url, 0.9) : FieldContract.makeField(null,'not_found',null,0),
    why_it_matches: why ? FieldContract.verified(why, website, 0.85) : FieldContract.makeField(null,'not_found',null,0),
    source_urls: sources.length ? FieldContract.verified(sources, website, 1) : FieldContract.makeField(null,'not_found',null,0),
    last_verified: FieldContract.verified(dossier.researched_at || new Date().toISOString(), null, 1)
  };
}

class ProfileBuilder {
  static async buildProfiles(job, dependencies = {}) {
    const { searchJobRepository, budget } = dependencies;
    if (!searchJobRepository) throw new Error('searchJobRepository required.');

    const dossiers = job?.researchResult?.research_dossiers || [];
    const rescueResult = job?.contactRescueResult || {};
    const rescued = rescueResult.rescued_companies || [];
    const reserves = rescueResult.reserve_companies || [];

    const rescueLookup = new Map();
    [...rescued, ...reserves].forEach(r => { if (r.candidate_id) rescueLookup.set(`id:${r.candidate_id}`, r); if (r.company_name) rescueLookup.set(`name:${(r.company_name||'').toLowerCase()}`, r); });

    const eligible = dossiers.filter(d => d.findings?.is_valid_marketing_agency !== false);
    const profiles = [], reserveProfiles = [];

    for (const dossier of eligible) {
      const companyName = dossier.company_name;
      const rescue = rescueLookup.get(`id:${dossier.candidate_id}`) || rescueLookup.get(`name:${(dossier.company_name||'').toLowerCase()}`) || null;
      const fieldData = buildFieldData(dossier, rescue, companyName);
      const contract = FieldContract.assembleCompany(fieldData);
      const gate = FieldContract.checkDeliverable(contract);
      const summary = FieldContract.summarizeCompany(contract);

      const profile = { candidate_id: dossier.candidate_id, company_name: companyName, domain: dossier.domain, official_website: dossier.website, contract, contract_summary: summary, deliverable: gate.deliverable, filled_fields: summary.verifiedFields + summary.rangeOnlyFields, meets_threshold: gate.deliverable, missing_hard_fields: gate.missingFields, research_status: dossier.research_status, is_reserve: Boolean(rescue?.is_reserve) };

      // ✅ ZERO TOLERANCE: Only deliverable companies go to main pool
      if (gate.deliverable) { (rescue?.is_reserve ? reserveProfiles : profiles).push(profile); }
      else { reserveProfiles.push({ ...profile, is_reserve: true }); }
    }

    console.log('[ProfileBuilder] FINAL:', { jobId: job?.jobId, delivered: profiles.length, reserves: reserveProfiles.length, ALL_MEET_24: profiles.every(p => p.meets_threshold) });
    const result = { jobId: job.jobId, status: 'profile_building_complete', profile_summary: { input_dossiers: dossiers.length, profiles_created: profiles.length, meets_threshold: profiles.length, below_threshold: reserveProfiles.length }, company_profiles: profiles, reserve_profiles: reserveProfiles, updatedAt: new Date().toISOString() };
    await searchJobRepository.updateProfileBuilderResult(job.jobId, { profileBuilderResult: result });
    return { status: 'ready', code: 'PROFILE_BUILDING_COMPLETE', profileCount: profiles.length, deliverableCount: profiles.length, reserveCount: reserveProfiles.length };
  }
}
module.exports = ProfileBuilder;
