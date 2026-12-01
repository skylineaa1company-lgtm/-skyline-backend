// DeliveryEngine.js
// Layer 10 of the Intelligence Pipeline.
// ✅ v2: maps FieldContract companies → Lead model (flat + contract),
// preserves all legacy fields so the existing frontend keeps working.

'use strict';

const FieldContract = require('./FieldContract');

const DEFAULT_COMPANIES_REQUESTED = 10;
const NPA = FieldContract.NOT_PUBLICLY_AVAILABLE;

function fv(contract, fieldName) {
  const f = contract?.[fieldName];
  if (!f) return null;
  const v = f.value;
  if (v === null || v === undefined || v === '' || v === NPA) return null;
  return v;
}

function fStatus(contract, fieldName) {
  return contract?.[fieldName]?.status || 'not_publicly_available';
}

function fSource(contract, fieldName) {
  return contract?.[fieldName]?.source_url || null;
}

function fConfidence(contract, fieldName) {
  return contract?.[fieldName]?.confidence ?? 0;
}

function buildSourceReferences(contract) {
  const references = [];

  const add = (label, url) => {
    if (!url || typeof url !== 'string') return;
    const clean = url.trim();
    if (!clean || references.some(r => r.url === clean)) return;
    references.push({ label, url: clean });
  };

  add('Official website source', fv(contract, 'official_website'));
  add('Email source', fv(contract, 'email_source_url'));
  add('Phone number source', fv(contract, 'phone_source_url'));
  add('Company size source', fSource(contract, 'employee_count') || fSource(contract, 'employee_count_range'));
  add('Revenue source', fSource(contract, 'annual_revenue_range'));
  add('Decision-maker source', fv(contract, 'decision_maker_source_url') || fSource(contract, 'decision_maker_name'));
  add('Company description source', fSource(contract, 'industry'));

  const supporting = fv(contract, 'source_urls');
  if (Array.isArray(supporting)) {
    supporting.forEach((url, i) => add(`Supporting source ${i + 1}`, url));
  }

  return references;
}

function mapCompany(profile) {
  const contract = profile.contract || {};

  const name = fv(contract, 'company_name') || profile.company_name || '';
  const website = fv(contract, 'official_website');
  const domain = fv(contract, 'company_domain');
  const industry = fv(contract, 'industry') || '';
  const city = fv(contract, 'city') || '';
  const country = fv(contract, 'country') || '';

  const email = fv(contract, 'business_email');
  const emailStatusRaw = fv(contract, 'email_status') || 'not_found';
  const emailStatus = ['verified', 'generic', 'unverified', 'not_found', 'invalid', 'domain_verified']
    .includes(emailStatusRaw) ? emailStatusRaw : 'unverified';

  const phone = fv(contract, 'phone_number');
  const phoneStatusRaw = fv(contract, 'phone_status') || 'not_found';
  const phoneStatus = ['verified', 'unverified', 'found', 'not_found']
    .includes(phoneStatusRaw) ? phoneStatusRaw : 'not_found';

  const employeeCount = fv(contract, 'employee_count');
  const employeeRange = fv(contract, 'employee_count_range');
  const revenueRange = fv(contract, 'annual_revenue_range');

  const companySize =
    typeof employeeCount === 'number' ? String(employeeCount)
    : employeeRange ? String(employeeRange)
    : 'Not publicly available.';

  const companySizeStatus =
    typeof employeeCount === 'number' ? 'verified'
    : employeeRange ? 'range_only'
    : 'unknown';

  const whyMatched = fv(contract, 'why_it_matches') || '';
  const sourceUrls = Array.isArray(fv(contract, 'source_urls'))
    ? fv(contract, 'source_urls') : [];

  const lastVerifiedRaw = fv(contract, 'last_verified');
  const lastVerified = lastVerifiedRaw ? new Date(lastVerifiedRaw) : new Date();

  const description = profile.description || '';
  const location = [city, country].filter(Boolean).join(', ');

  const summaryParts = [];
  if (description) summaryParts.push(description);
  else if (name) {
    summaryParts.push(
      `${name} is a company${industry ? ` in the ${industry} sector` : ''}${location ? ` based in ${location}` : ''}.`
    );
  }

  const dmSeniorityRaw = fv(contract, 'decision_maker_seniority') || 'not_publicly_available';
  const dmSeniority = ['c_level', 'founder', 'vp', 'director', 'manager', 'unknown', 'not_publicly_available']
    .includes(dmSeniorityRaw) ? dmSeniorityRaw : 'unknown';

  const qualityScore = profile.quality_score || 0;

  return {
    candidateId: profile.candidate_id || null,

    // ── Legacy flat fields (current frontend reads these) ──
    companyName: name,
    officialWebsite: website,
    companyDomain: domain,
    companyInformation: description,
    description,
    companyDescription: description,
    companySummary: summaryParts.join(' '),
    industry,
    city,
    country,
    location,

    email,
    emailStatus,
    emailConfidenceScore: Number(fv(contract, 'email_confidence_score')) || fConfidence(contract, 'business_email'),
    emailSourceUrl: fv(contract, 'email_source_url'),
    verificationStatus: emailStatus,

    phoneNumber: phone,
    phoneStatus,
    phoneConfidenceScore: Number(fv(contract, 'phone_confidence_score')) || fConfidence(contract, 'phone_number'),
    phoneSourceUrl: fv(contract, 'phone_source_url'),

    companySize,
    companySizeStatus,
    companySizeSourceUrl: fSource(contract, 'employee_count') || fSource(contract, 'employee_count_range'),

    // ── New intelligence fields ──
    employeeCount: employeeCount ?? null,
    employeeCountRange: employeeRange || null,
    annualRevenueRange: revenueRange || null,
    annualRevenueStatus: revenueRange ? fStatus(contract, 'annual_revenue_range') : 'not_publicly_available',

    decisionMakerName: fv(contract, 'decision_maker_name'),
    decisionMakerTitle: fv(contract, 'decision_maker_title'),
    decisionMakerSeniority: dmSeniority,
    decisionMakerLinkedin: fv(contract, 'decision_maker_linkedin'),
    decisionMakerStatus: fStatus(contract, 'decision_maker_name'),
    decisionMakerSourceUrl: fSource(contract, 'decision_maker_name'),

    whyMatched,
    sourceUrls,
    sourceReferences: buildSourceReferences(contract),

    fieldSources: profile.internal?.field_sources || {},
    fieldEvidence: {},
    fieldConfidence: Object.fromEntries(
      Object.entries(contract).map(([k, f]) => [k, f.confidence ?? 0])
    ),

    qualityScore,
    icpFitScore: qualityScore,
    validationStatus: 'approved',
    informationStatus:
      qualityScore >= 0.85 ? 'verified'
      : qualityScore >= 0.7 ? 'partial'
      : 'estimated',
    lastVerified,

    // ── The full 24-field contract (new modal renders this) ──
    contract,
    contractSummary: profile.contract_summary || {
      totalFields: 24, verifiedFields: 0, unavailableFields: 24, completenessRatio: 0
    }
  };
}

class DeliveryEngine {
  static async deliver(job, dependencies = {}) {
    const { leadRepository } = dependencies;

    if (!leadRepository) {
      throw new Error('leadRepository is required.');
    }

    const finalCompanies = job?.validationResult?.final_companies || [];
    const companiesRequested = job?.requestedCompanyCount || DEFAULT_COMPANIES_REQUESTED;
    const companiesDelivered = finalCompanies.length;

    const deliveryStatus =
      companiesDelivered === 0 ? 'failed'
      : companiesDelivered < companiesRequested ? 'partial'
      : 'completed';

    const mappedCompanies = finalCompanies.map(mapCompany);

    const leadData = {
      userId: job.userId,
      jobId: job.jobId,
      query: job.query || '',
      icp: job.icp || {},
      companies: mappedCompanies,
      companiesRequested,
      companiesDelivered,
      deliveryStatus,
      searchCreditsUsed: job.searchCreditsUsed || 0,
      completedAt:
        deliveryStatus === 'completed' || deliveryStatus === 'partial'
          ? new Date() : null
    };

    const savedLead = await leadRepository.upsertLead(leadData);

    const result = {
      jobId: job.jobId,
      status: 'delivery_complete',
      delivery_summary: {
        companies_requested: companiesRequested,
        companies_delivered: companiesDelivered,
        delivery_status: deliveryStatus,
        search_credits_used: job.searchCreditsUsed || 0,
        lead_id: savedLead?._id || null
      },
      delivered_at: new Date().toISOString(),
      companies: mappedCompanies
    };

    console.log('[DeliveryEngine] Delivered', {
      jobId: job.jobId,
      companiesDelivered,
      deliveryStatus,
      creditsUsed: job.searchCreditsUsed || 0
    });

    return {
      status: 'ready',
      code: 'DELIVERY_COMPLETE',
      deliveryStatus,
      companiesDelivered,
      companiesRequested,
      leadId: savedLead?._id || null,
      result
    };
  }
}

module.exports = DeliveryEngine;
