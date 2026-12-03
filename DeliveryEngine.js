// DeliveryEngine.js
// v5 — Maps the v5 contract to output. Passes the full contract object,
// optional metadata, proof tier, and outreach angle for frontend rendering.
'use strict';

const crypto = require('crypto');
const FieldContract = require('./FieldContract');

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

  const mapped = {
    // Identity
    companyName: gv(c.company_name),
    companyDomain: gv(c.company_domain),
    officialWebsite: gv(c.official_website),
    industry: gv(c.industry),
    city: gv(c.city),
    country: gv(c.country),

    // New firmographic fields
    serviceLines: gv(c.service_lines),
    keyClients: gv(c.key_clients),
    growthSignal: gv(c.growth_signal),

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

    // Optional metadata — present only when found, never promised
    employeeCountRange: gv(meta.employee_count_range),
    foundedYear: gv(meta.founded_year),
    decisionMakerLinkedin: gv(meta.decision_maker_linkedin),
    optionalMetadata: meta,

    contractVersion: c.contract_version || FieldContract.CONTRACT_VERSION
  };

  // Full contract for the 25-field detail view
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

    const finalCompanies = job?.validationResult?.final_companies || [];
    const rejectionLedger = job?.validationResult?.rejection_ledger || [];
    const validationSummary = job?.validationResult?.validation_summary || {};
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
        jobId: job.jobId,
        userId,
        query: job.query,
        companies: [],
        deliveryStatus: 'no_results',
        companiesDelivered: 0,
        companiesRequested: requestedCount,
        contractVersion: FieldContract.CONTRACT_VERSION,
        densityTier: validationSummary.density_tier || null,
        rejectionLedger,
        searchCreditsUsed: job.searchCreditsUsed || 0,
        deliveredAt: new Date().toISOString()
      });

      console.log('[DeliveryEngine] Delivered', {
        jobId: job.jobId,
        companiesDelivered: 0,
        deliveryStatus: 'no_results',
        creditsUsed: job.searchCreditsUsed || 0
      });

      return {
        status: 'ready',
        code: 'NO_COMPANIES_TO_DELIVER',
        companiesDelivered: 0,
        companiesRequested: requestedCount,
        deliveryStatus: 'no_results',
        result: emptyResult
      };
    }

    const mappedCompanies = finalCompanies.map(p => mapCompany(p, userId));
    const deliveryStatus = mappedCompanies.length >= requestedCount ? 'completed' : 'partial';
    const anglesPresent = mappedCompanies.filter(c => c.outreachAngle).length;

    const result = {
      jobId: job.jobId,
      status: 'delivery_complete',
      delivery_summary: {
        companies_delivered: mappedCompanies.length,
        companies_requested: requestedCount,
        delivery_status: deliveryStatus,
        density_tier: validationSummary.density_tier || null,
        outreach_angles_present: anglesPresent,
        credits_used: job.searchCreditsUsed || 0,
        contract_version: FieldContract.CONTRACT_VERSION,
        rejection_ledger_size: rejectionLedger.length
      },
      result: { companies: mappedCompanies, rejection_ledger: rejectionLedger },
      updatedAt: new Date().toISOString()
    };

    await leadRepository.upsertLead({
      jobId: job.jobId,
      userId,
      query: job.query,
      companies: mappedCompanies,
      deliveryStatus,
      companiesDelivered: mappedCompanies.length,
      companiesRequested: requestedCount,
      contractVersion: FieldContract.CONTRACT_VERSION,
      densityTier: validationSummary.density_tier || null,
      rejectionLedger,
      searchCreditsUsed: job.searchCreditsUsed || 0,
      deliveredAt: new Date().toISOString()
    });

    console.log('[DeliveryEngine] Delivered', {
      jobId: job.jobId,
      companiesDelivered: mappedCompanies.length,
      deliveryStatus,
      anglesPresent,
      creditsUsed: job.searchCreditsUsed || 0
    });

    return {
      status: 'ready',
      code: 'DELIVERY_COMPLETE',
      companiesDelivered: mappedCompanies.length,
      companiesRequested: requestedCount,
      deliveryStatus,
      leadId: job.jobId,
      result
    };
  }
}

module.exports = DeliveryEngine;
