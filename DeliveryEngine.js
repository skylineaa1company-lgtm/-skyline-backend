// DeliveryEngine.js
// v5.4 — growth_signal read from optional_metadata (moved out of the gate).
//   Emits growthSignal plus growthSignalStatus and growthObservedTools so the
//   frontend can distinguish an inference from a published announcement.
//   Maps 25 contract fields + 20 enrichment + optional metadata.
'use strict';

const crypto = require('crypto');
const FieldContract = require('./FieldContract');
const CompanyEmailGuard = require('./CompanyEmailGuard');

const FINGERPRINT_SECRET = process.env.FINGERPRINT_SECRET || 'skyline_fp_default_change_in_prod';

function stampFingerprint(company, userId) {
  const payload = [
    'fp_v1',
    String(userId || ''),
    company.companyName || '',
    company.companyDomain || company.domain || '',
    company.email || ''
  ].join('|');
  return crypto.createHmac('sha256', FINGERPRINT_SECRET).update(payload).digest('hex').slice(0, 32);
}

function mapCompany(profile, userId) {
  const c = profile.contract || {};
  const gv = (field) => field?.value ?? null;
  const gs = (field) => field?.status ?? 'not_found';
  const gsrc = (field) => field?.source_url ?? null;

  const meta = c.optional_metadata || {};
  const enr = c.enrichment || {};

  const derivedEnr = FieldContract.deriveEnrichment(c);

  // tech_stack
  const techStackRaw = gv(meta.tech_stack);
  const techLabels = FieldContract.techStackLabels(techStackRaw);

  // growth_signal — lives in metadata as of v5.4.
  // Fall back to the contract root so older saved leads still render.
  const growthField = meta.growth_signal || c.growth_signal || null;
  const growthRaw = gv(growthField);
  const growthStatus = gs(growthField);
  const growthInferred = growthField?.derived_from?.method === 'inferred_from_tech_stack';
  const growthObservedTools = growthRaw?.observed_tools
    || growthField?.derived_from?.observed_tools
    || [];

  const mapped = {
    // Identity
    companyName: gv(c.company_name),
    companyDomain: gv(c.company_domain),
    officialWebsite: gv(c.official_website),
    industry: gv(c.industry),
    city: gv(c.city),
    country: gv(c.country),

    // Offering & proof
    serviceLines: gv(c.service_lines),
    keyClients: gv(c.key_clients),

    // Growth signal — now metadata, may be inferred
    growthSignal: growthRaw,
    growthSignalStatus: growthStatus,
    growthSignalInferred: growthInferred,
    growthObservedTools: growthObservedTools,
    growthSignalSourceUrl: gsrc(growthField),

    // Contact
    email: gv(c.business_email),
    emailStatus: gs(c.business_email),
    emailConfidenceScore: gv(c.email_confidence_score),
    emailSourceUrl: gsrc(c.business_email) || gv(c.email_source_url),
    phone: gv(c.phone_number),
    phoneNumber: gv(c.phone_number),
    phoneStatus: gs(c.phone_number),
    phoneConfidenceScore: gv(c.phone_confidence_score),
    phoneSourceUrl: gsrc(c.phone_number) || gv(c.phone_source_url),

    // Decision-maker
    decisionMakerName: gv(c.decision_maker_name),
    decisionMakerTitle: gv(c.decision_maker_title),
    decisionMakerSeniority: gv(c.decision_maker_seniority),
    decisionMakerProfileUrl: gv(c.decision_maker_profile_url),
    decisionMakerProofTier: gv(c.decision_maker_proof_tier),

    // Action
    outreachAngle: gv(c.outreach_angle),
    outreachCitedFields: c.outreach_angle?.derived_from?.cited_fields || [],

    // Evidence
    whyMatched: gv(c.why_it_matches),
    sourceUrls: gv(c.source_urls),
    lastVerified: gv(c.last_verified),

    // Optional metadata
    techStack: techStackRaw,
    techStackLabels: techLabels,
    techStackCount: techLabels.length,
    foundedYear: gv(meta.founded_year),
    decisionMakerLinkedin: gv(meta.decision_maker_linkedin),
    optionalMetadata: meta,

    // Enrichment (20) — delivered, hidden in frontend
    metaDescription: gv(enr.meta_description),
    ogTitle: gv(enr.og_title),
    ogDescription: gv(enr.og_description),
    twitterHandle: gv(enr.twitter_handle),
    faviconUrl: gv(enr.favicon_url),
    canonicalUrl: gv(enr.canonical_url),
    language: gv(enr.language),
    themeColor: gv(enr.theme_color),
    companyDescription: gv(enr.company_description),
    businessType: gv(enr.business_type) || profile.business_type || null,
    icpMatchEvidence: gv(enr.icp_match_evidence),
    supportingSources: gv(enr.supporting_sources),
    researchStatus: gv(enr.research_status),
    searchQueryMatched: gv(enr.search_query_matched),
    emailDomainType: derivedEnr.email_domain_type || null,
    hasPhone: derivedEnr.has_phone ?? false,
    hasDecisionMaker: derivedEnr.has_decision_maker ?? false,
    serviceLineCount: derivedEnr.service_line_count ?? 0,
    keyClientCount: derivedEnr.key_client_count ?? 0,
    dataCompletenessPct: derivedEnr.data_completeness_pct ?? 0,

    contractVersion: c.contract_version || FieldContract.CONTRACT_VERSION
  };

  const fieldSources = {}, fieldEvidence = {}, fieldConfidence = {}, sourceReferences = [];
  for (const [name, field] of Object.entries(c)) {
    if (!field || typeof field !== 'object' || !('value' in field)) continue;
    if (field.source_url) {
      fieldSources[name] = field.source_url;
      sourceReferences.push({ label: name.replace(/_/g, ' '), url: field.source_url });
    }
    const quote = field.evidence || field.derived_from?.evidence_quote;
    if (quote) fieldEvidence[name] = String(quote).slice(0, 450);
    if (FieldContract.hasValue(field.value)) fieldConfidence[name] = Number(field.confidence || 0);
  }
  mapped.candidateId = profile.candidate_id || null;
  mapped.qualityScore = Number(profile.contract_summary?.completenessRatio ?? FieldContract.summarizeCompany(c).completenessRatio ?? 0);
  mapped.emailQuality = mapped.emailStatus === 'named_verified' && (mapped.emailConfidenceScore || 0) >= 0.8 ? 'HIGH' : (FieldContract.hasValue(mapped.email) ? 'MEDIUM' : null);
  mapped.verificationStatus = 'verified';
  mapped.validationStatus = 'approved';
  mapped.informationStatus = (profile.contract_summary?.sourced_filled || 0) >= 9 ? 'verified' : 'partial';
  mapped.fieldSources = fieldSources;
  mapped.fieldEvidence = fieldEvidence;
  mapped.fieldConfidence = fieldConfidence;
  mapped.sourceReferences = sourceReferences.slice(0, 30);
  mapped.deliverable = true;
  mapped.contactReady = Boolean(mapped.email && mapped.phoneNumber);
  mapped.researchReady = Boolean(profile.deliverable);
  mapped.blockingFields = [];
  mapped.deliveryGateReasons = [];
  mapped.emailHygieneRejected = false;
  mapped.emailHygieneReasons = [];
  mapped.contract = c;
  mapped.contractSummary = profile.contract_summary || null;
  mapped.densityTier = profile.density_tier || null;
  mapped.relaxedFields = profile.relaxed_fields || [];
  mapped.filledFields = profile.filled_fields || 0;
  mapped.businessType = profile.business_type || null;

  mapped._fingerprint = stampFingerprint(mapped, userId);
  mapped._fpVersion = 'fp_v1';
  return mapped;
}

class DeliveryEngine {
  static async deliver(job, dependencies = {}) {
    const { leadRepository } = dependencies;
    if (!leadRepository) throw new Error('leadRepository is required.');

    const rawFinalCompanies = job?.validationResult?.final_companies || [];
    const validationSummary = job?.validationResult?.validation_summary || {};
    const candidateCount = validationSummary.candidate_count || (validationSummary.density_tier === 'thin' ? 1 : validationSummary.density_tier === 'medium' ? 15 : 30);
    const hygieneRejections = [];
    const finalCompanies = rawFinalCompanies.filter(profile => {
      const scrub = CompanyEmailGuard.sanitizeCompanyEmailInPlace(profile);
      const gate = FieldContract.checkDeliverable(profile.contract || {}, candidateCount);
      if (profile.verified_limited && (!profile.email_hygiene_rejected || gate.blocking_fields.indexOf('business_email') >= 0)) return true;
      if (gate.deliverable && !profile.email_hygiene_rejected) return true;
      if (scrub.changed || profile.email_hygiene_rejected || gate.blocking_fields.includes('business_email')) {
        hygieneRejections.push({
          candidate_id: profile.candidate_id,
          company_name: profile.company_name,
          domain: profile.domain || profile.contract?.company_domain?.value || null,
          blocking_fields: gate.blocking_fields,
          reasons: scrub.reasons.length ? scrub.reasons.map(r => `email_hygiene:${r}`) : gate.reasons,
          backfill_attempted: Boolean(profile.email_recovery_attempted)
        });
        return false;
      }
      return true;
    });
    const seenRejections = new Set((job?.validationResult?.rejection_ledger || []).map(r => r.candidate_id).filter(Boolean));
    const rejectionLedger = [...(job?.validationResult?.rejection_ledger || []), ...hygieneRejections.filter(r => !seenRejections.has(r.candidate_id))].slice(0, 50);
    if (hygieneRejections.length) {
      validationSummary.top_blocking_fields = { ...(validationSummary.top_blocking_fields || {}), email_hygiene: hygieneRejections.length };
    }
    const userId = job.userId;
    const requestedCount = job.requestedCompanyCount || 10;

    console.log('[DeliveryEngine] deliver()', {
      jobId: job?.jobId,
      finalCompanies: finalCompanies.length,
      rejections: rejectionLedger.length,
      requested: requestedCount
    });

    if (finalCompanies.length === 0) {
      const emptyResult = {
        jobId: job.jobId,
        status: 'delivery_complete',
        delivery_summary: {
          companies_delivered: 0,
          companies_requested: requestedCount,
          delivery_status: 'no_results',
          density_tier: validationSummary.density_tier || null,
          top_blocking_fields: validationSummary.top_blocking_fields || {},
          credits_used: job.searchCreditsUsed || 0,
          contract_version: FieldContract.CONTRACT_VERSION
        },
        result: { companies: [], rejection_ledger: rejectionLedger },
        updatedAt: new Date().toISOString()
      };

      await leadRepository.upsertLead({
        jobId: job.jobId, userId, query: job.query,
        templateId: job.templateId || null,
        templateVersion: job.templateVersion || null,
        icp: job.icp || {},
        companies: [], deliveryStatus: 'no_results',
        companiesDelivered: 0, companiesRequested: requestedCount,
        contractVersion: FieldContract.CONTRACT_VERSION,
        densityTier: validationSummary.density_tier || null,
        rejectionLedger,
        blockers: validationSummary.top_blocking_fields || {},
        searchCreditsUsed: job.searchCreditsUsed || 0,
        deliveredAt: new Date(), completedAt: new Date()
      });

      console.log('[DeliveryEngine] Delivered', {
        jobId: job.jobId, companiesDelivered: 0, deliveryStatus: 'no_results',
        creditsUsed: job.searchCreditsUsed || 0
      });

      return {
        status: 'ready', code: 'NO_COMPANIES_TO_DELIVER',
        companiesDelivered: 0, companiesRequested: requestedCount,
        deliveryStatus: 'no_results', result: emptyResult
      };
    }

    const mappedCompanies = finalCompanies.map(p => mapCompany(p, userId));
    const deliveryStatus = mappedCompanies.length >= requestedCount ? 'completed' : 'partial';
    const anglesPresent = mappedCompanies.filter(c => c.outreachAngle).length;
    const enrichmentPresent = mappedCompanies.filter(c => c.dataCompletenessPct > 0).length;
    const techStackPresent = mappedCompanies.filter(c => c.techStackCount > 0).length;
    const growthPresent = mappedCompanies.filter(c => c.growthSignal).length;
    const growthInferredCount = mappedCompanies.filter(c => c.growthSignalInferred).length;

    const techFrequency = {};
    mappedCompanies.forEach(c => {
      (c.techStackLabels || []).forEach(label => {
        techFrequency[label] = (techFrequency[label] || 0) + 1;
      });
    });
    const topTech = Object.entries(techFrequency).sort((a, b) => b[1] - a[1]).slice(0, 8);

    const growthTypes = {};
    mappedCompanies.forEach(c => {
      const t = c.growthSignal?.signal_type;
      if (t) growthTypes[t] = (growthTypes[t] || 0) + 1;
    });

    const result = {
      jobId: job.jobId,
      status: 'delivery_complete',
      delivery_summary: {
        companies_delivered: mappedCompanies.length,
        companies_requested: requestedCount,
        delivery_status: deliveryStatus,
        density_tier: validationSummary.density_tier || null,
        outreach_angles_present: anglesPresent,
        enrichment_present: enrichmentPresent,
        tech_stack_present: techStackPresent,
        tech_stack_rate_pct: mappedCompanies.length
          ? Math.round((techStackPresent / mappedCompanies.length) * 100) : 0,
        top_technologies: topTech,
        growth_signals_present: growthPresent,
        growth_signals_inferred: growthInferredCount,
        growth_signal_types: growthTypes,
        credits_used: job.searchCreditsUsed || 0,
        contract_version: FieldContract.CONTRACT_VERSION,
        rejection_ledger_size: rejectionLedger.length
      },
      result: { companies: mappedCompanies, rejection_ledger: rejectionLedger },
      updatedAt: new Date().toISOString()
    };

    await leadRepository.upsertLead({
      jobId: job.jobId, userId, query: job.query,
      templateId: job.templateId || null,
      templateVersion: job.templateVersion || null,
      icp: job.icp || {},
      companies: mappedCompanies, deliveryStatus,
      companiesDelivered: mappedCompanies.length, companiesRequested: requestedCount,
      contractVersion: FieldContract.CONTRACT_VERSION,
      densityTier: validationSummary.density_tier || null,
      rejectionLedger,
      blockers: validationSummary.top_blocking_fields || {},
      searchCreditsUsed: job.searchCreditsUsed || 0,
      deliveredAt: new Date(), completedAt: new Date()
    });

    console.log('[DeliveryEngine] Delivered', {
      jobId: job.jobId,
      companiesDelivered: mappedCompanies.length,
      deliveryStatus,
      anglesPresent,
      enrichmentPresent,
      techStackPresent: `${techStackPresent}/${mappedCompanies.length}`,
      growthPresent: `${growthPresent}/${mappedCompanies.length}`,
      growthInferred: growthInferredCount,
      growthTypes,
      topTechnologies: topTech,
      creditsUsed: job.searchCreditsUsed || 0
    });

    return {
      status: 'ready', code: 'DELIVERY_COMPLETE',
      companiesDelivered: mappedCompanies.length, companiesRequested: requestedCount,
      deliveryStatus, leadId: job.jobId, result
    };
  }
}

module.exports = DeliveryEngine;
