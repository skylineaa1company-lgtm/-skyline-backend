/**
 * DeliveryEngine.js
 * Layer 10: Saves and delivers final approved companies to the user.
 */

const Lead = require('./Lead');

const DEFAULT_COMPANIES_REQUESTED = 10;

function normalizeWebsite(value) {
  if (!value || typeof value !== 'string') {
    return null;
  }

  try {
    const url = new URL(
      value.startsWith('http')
        ? value
        : `https://${value}`
    );

    return `https://${url.hostname.replace(
      /^www\./,
      ''
    )}`;
  } catch {
    return null;
  }
}

function isMaskedEmail(value) {
  if (typeof value !== 'string') {
    return false;
  }

  return value.includes('******');
}

function normalizeEmail(value) {
  if (!value || typeof value !== 'string') {
    return null;
  }

  const email = value.trim().toLowerCase();

  if (isMaskedEmail(email)) {
    return null;
  }

  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
    email
  )
    ? email
    : null;
}

function normalizePhone(value) {
  if (!value || typeof value !== 'string') {
    return null;
  }

  return value.trim();
}

function normalizeSourceUrls(value) {
  if (!Array.isArray(value)) {
    return [];
  }

  const urls = value
    .filter(
      url => typeof url === 'string'
    )
    .map(url => url.trim())
    .filter(Boolean);

  return Array.from(new Set(urls));
}

function createSourceReference(
  label,
  url
) {
  if (!url || typeof url !== 'string') {
    return null;
  }

  const cleanUrl = url.trim();

  if (!cleanUrl) {
    return null;
  }

  return {
    label: label || 'Source',
    url: cleanUrl
  };
}

function buildSourceReferences(
  company
) {
  const references = [];
  const fieldSources =
    company.internal?.field_sources || {};

  const add = (label, url) => {
    const reference =
      createSourceReference(label, url);

    if (
      reference &&
      !references.some(
        item => item.url === reference.url
      )
    ) {
      references.push(reference);
    }
  };

  add(
    'Official website source',
    company.official_website
  );

  add(
    'Email source',
    company.email_source_url ||
      fieldSources.business_email
  );

  add(
    'Phone number source',
    company.phone_source_url ||
      fieldSources.phone
  );

  add(
    'Company size source',
    fieldSources.employee_count
  );

  add(
    'Company description source',
    fieldSources.description
  );

  const supportingUrls = Array.isArray(
    company.supporting_urls
  )
    ? company.supporting_urls
    : [];

  supportingUrls.forEach((url, index) => {
    add(
      `Supporting source ${index + 1}`,
      url
    );
  });

  return references;
}

function mapCompany(company) {
  const employeeCount =
    company.employee_count;

  const companySize =
    typeof employeeCount === 'number'
      ? String(employeeCount)
      : employeeCount ||
        'Not publicly available.';

  const companySizeStatus =
    typeof employeeCount === 'number'
      ? 'verified'
      : employeeCount &&
        /\d+\s*[-–to]+\s*\d+/i.test(
          employeeCount
        )
      ? 'range_only'
      : 'unknown';

  const email = normalizeEmail(
    company.business_email
  );

  const emailStatus = email
    ? company.email_status ||
      company.email_validation_status ===
        'valid'
      ? 'verified'
      : company.email_validation_status ===
        'risky'
      ? 'unverified'
      : 'unverified'
    : 'not_found';

  const phone = normalizePhone(
    company.phone
  );

  const phoneStatus = phone
    ? company.phone_status || 'found'
    : 'not_found';

  return {
    candidateId:
      company.candidate_id || null,

    companyName:
      company.company_name || '',

    officialWebsite: normalizeWebsite(
      company.official_website
    ),

    companyInformation:
      company.description || '',

    description:
      company.description || '',

    companyDescription:
      company.companyDescription || '',

    companySummary:
      company.companySummary || '',

    industry: company.industry || '',

    city: company.city || '',

    country: company.country || '',

    location: [
      company.city,
      company.country
    ]
      .filter(Boolean)
      .join(', '),

    email,

    emailStatus,

    emailQuality:
      company.email_quality || null,

    emailSourceUrl:
      company.email_source_url ||
      company.internal?.field_sources
        ?.business_email ||
      null,

    verificationStatus:
      company.email_validation_status ||
      company.email_status ||
      null,

    phoneNumber: phone,

    phoneStatus,

    phoneSourceUrl:
      company.phone_source_url ||
      company.internal?.field_sources
        ?.phone ||
      null,

    hasDirectContact: Boolean(
      email || phone
    ),

    contactEnrichmentStatus:
      company.internal
        ?.contact_enrichment_status ||
      'no_enrichment_needed',

    companySize,

    companySizeStatus,

    companySizeSourceUrl:
      company.internal?.field_sources
        ?.employee_count || null,

    whyMatched:
      company.why_it_matches || '',

    sourceUrls: normalizeSourceUrls(
      company.supporting_urls
    ),

    sourceReferences:
      buildSourceReferences(company),

    fieldSources:
      company.internal
        ?.field_sources || {},

    fieldEvidence:
      company.internal
        ?.field_evidence || {},

    fieldConfidence:
      company.internal
        ?.field_confidence || {},

    qualityScore:
      company.quality_score || 0,

    icpFitScore:
      company.icp_fit_score || 0,

    validationStatus:
      company.validation_status ||
      'approved',

    informationStatus:
      company.quality_score >= 0.85
        ? 'verified'
        : company.quality_score >= 0.7
        ? 'partial'
        : 'estimated',

    lastVerified:
      company.last_verified
        ? new Date(
            company.last_verified
          )
        : null
  };
}

class DeliveryEngine {
  static async deliver(
    job,
    dependencies = {}
  ) {
    const { leadRepository } =
      dependencies;

    if (!leadRepository) {
      throw new Error(
        'leadRepository is required.'
      );
    }

    const finalCompanies =
      job?.validationResult
        ?.final_companies || [];

    const companiesRequested =
      job?.requestedCompanyCount ||
      DEFAULT_COMPANIES_REQUESTED;

    const companiesDelivered =
      finalCompanies.length;

    const deliveryStatus =
      companiesDelivered === 0
        ? 'failed'
        : companiesDelivered <
          companiesRequested
        ? 'partial'
        : 'completed';

    const mappedCompanies =
      finalCompanies.map(mapCompany);

    const leadData = {
      userId: job.userId,

      jobId: job.jobId,

      query: job.query || '',

      icp: job.icp || {},

      companies: mappedCompanies,

      companiesRequested,

      companiesDelivered,

      deliveryStatus,

      completedAt:
        deliveryStatus ===
          'completed' ||
        deliveryStatus === 'partial'
          ? new Date()
          : null
    };

    const savedLead =
      await leadRepository.upsertLead(
        leadData
      );

    const result = {
      jobId: job.jobId,

      status: 'delivery_complete',

      delivery_summary: {
        companies_requested:
          companiesRequested,

        companies_delivered:
          companiesDelivered,

        delivery_status:
          deliveryStatus,

        lead_id:
          savedLead?._id || null
      },

      delivered_at:
        new Date().toISOString(),

      companies: mappedCompanies
    };

    return {
      status: 'ready',

      code: 'DELIVERY_COMPLETE',

      deliveryStatus,

      companiesDelivered,

      companiesRequested,

      leadId:
        savedLead?._id || null,

      result
    };
  }
}

module.exports = DeliveryEngine;
