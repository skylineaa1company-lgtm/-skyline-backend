// FieldContract.js
// ✅ v3: Zero-Tolerance 24-field contract.
// No estimated. No generic. No NPA. Real data only.
'use strict';

const CONTRACT_FIELDS = [
  'company_name', 'company_domain', 'official_website',
  'industry', 'city', 'country',
  'employee_count', 'employee_count_range', 'annual_revenue_range',
  'business_email', 'email_status', 'email_confidence_score', 'email_source_url',
  'phone_number', 'phone_status', 'phone_confidence_score', 'phone_source_url',
  'decision_maker_name', 'decision_maker_title',
  'decision_maker_seniority', 'decision_maker_linkedin',
  'why_it_matches', 'source_urls', 'last_verified'
];

// Fields that MUST be verified with real evidence for delivery
const HARD_REQUIRED_FIELDS = [
  'company_name', 'company_domain', 'official_website',
  'industry', 'city', 'country',
  'business_email', 'phone_number',
  'decision_maker_name', 'decision_maker_title',
  'why_it_matches', 'source_urls', 'last_verified'
];

// Acceptable statuses for DELIVERED fields (no estimated/generic/NPA)
const DELIVERABLE_STATUSES = ['verified', 'range_only'];

function makeField(value, status, sourceUrl = null, confidence = 0) {
  const hasValue = value !== null && value !== undefined && value !== '';
  return {
    value: hasValue ? value : null,
    status: hasValue ? status : 'not_found',
    source_url: sourceUrl || null,
    confidence: Math.min(Math.max(Number(confidence) || 0, 0), 1)
  };
}

function verified(value, sourceUrl, confidence = 0.9) {
  return makeField(value, 'verified', sourceUrl, confidence);
}

function rangeOnly(value, sourceUrl, confidence = 0.8) {
  return makeField(value, 'range_only', sourceUrl, confidence);
}

function assembleCompany(data = {}) {
  const company = {};
  for (const fieldName of CONTRACT_FIELDS) {
    const incoming = data[fieldName];
    if (incoming && typeof incoming === 'object' && 'value' in incoming) {
      company[fieldName] = makeField(
        incoming.value, incoming.status,
        incoming.source_url, incoming.confidence
      );
    } else if (incoming !== undefined && incoming !== null && incoming !== '') {
      company[fieldName] = makeField(incoming, 'verified', null, 0.9);
    } else {
      company[fieldName] = makeField(null, 'not_found', null, 0);
    }
  }
  return company;
}

/**
 * ✅ v3 ZERO-TOLERANCE GATE
 * A company is deliverable ONLY if:
 * 1. All HARD_REQUIRED_FIELDS have verified values with source URLs
 * 2. Firmographic fields (7-9) have verified OR range_only values
 * 3. Contact fields have verified values (no generic emails)
 * 4. Decision-maker fields have verified values
 * Returns { deliverable, missingFields, reasons }
 */
function checkDeliverable(contract) {
  const missingFields = [];
  const reasons = [];

  for (const fieldName of CONTRACT_FIELDS) {
    const field = contract[fieldName];
    if (!field) {
      missingFields.push(fieldName);
      continue;
    }

    // Hard required fields must be verified with source
    if (HARD_REQUIRED_FIELDS.includes(fieldName)) {
      if (!field.value || field.status !== 'verified' || !field.source_url) {
        missingFields.push(fieldName);
        reasons.push(`${fieldName}: missing verified value or source`);
      }
      continue;
    }

    // Firmographics: verified or range_only accepted
    if (['employee_count', 'employee_count_range', 'annual_revenue_range'].includes(fieldName)) {
      if (!field.value || !DELIVERABLE_STATUSES.includes(field.status)) {
        missingFields.push(fieldName);
        reasons.push(`${fieldName}: must be verified or range_only`);
      }
      continue;
    }

    // Email/phone status and confidence fields: always present
    if (['email_status', 'email_confidence_score', 'phone_status', 'phone_confidence_score'].includes(fieldName)) {
      if (field.value === null || field.value === undefined) {
        missingFields.push(fieldName);
      }
      continue;
    }

    // Source URL fields for email/phone: must exist if parent field exists
    if (fieldName === 'email_source_url') {
      const emailField = contract.business_email;
      if (emailField?.value && !field.value) {
        missingFields.push(fieldName);
        reasons.push('email_source_url: email exists but no source');
      }
      continue;
    }
    if (fieldName === 'phone_source_url') {
      const phoneField = contract.phone_number;
      if (phoneField?.value && !field.value) {
        missingFields.push(fieldName);
        reasons.push('phone_source_url: phone exists but no source');
      }
      continue;
    }

    // DM seniority and LinkedIn
    if (fieldName === 'decision_maker_seniority') {
      const dmName = contract.decision_maker_name;
      if (dmName?.value && (!field.value || field.status !== 'verified')) {
        missingFields.push(fieldName);
        reasons.push('decision_maker_seniority: DM exists but seniority not verified');
      }
      continue;
    }
    if (fieldName === 'decision_maker_linkedin') {
      const dmName = contract.decision_maker_name;
      if (dmName?.value && (!field.value || field.status !== 'verified')) {
        missingFields.push(fieldName);
        reasons.push('decision_maker_linkedin: DM exists but LinkedIn not verified');
      }
      continue;
    }
  }

  // Generic email check
  const email = contract.business_email?.value;
  if (email) {
    const prefix = String(email).split('@')[0].toLowerCase();
    const genericPrefixes = ['info', 'support', 'contact', 'hello', 'admin', 'office', 'sales', 'hi', 'enquiries', 'inquiries'];
    if (genericPrefixes.includes(prefix)) {
      missingFields.push('business_email');
      reasons.push('business_email: generic email not accepted');
    }
  }

  return {
    deliverable: missingFields.length === 0,
    missingFields,
    reasons,
    totalFields: CONTRACT_FIELDS.length,
    filledFields: CONTRACT_FIELDS.length - missingFields.length
  };
}

function summarizeCompany(contract) {
  let verifiedCount = 0;
  let rangeOnlyCount = 0;
  let missingCount = 0;

  for (const fieldName of CONTRACT_FIELDS) {
    const status = contract[fieldName]?.status;
    if (status === 'verified') verifiedCount++;
    else if (status === 'range_only') rangeOnlyCount++;
    else missingCount++;
  }

  return {
    totalFields: CONTRACT_FIELDS.length,
    verifiedFields: verifiedCount,
    rangeOnlyFields: rangeOnlyCount,
    missingFields: missingCount,
    completenessRatio: Number(((verifiedCount + rangeOnlyCount) / CONTRACT_FIELDS.length).toFixed(2))
  };
}

module.exports = {
  CONTRACT_FIELDS,
  HARD_REQUIRED_FIELDS,
  DELIVERABLE_STATUSES,
  makeField,
  verified,
  rangeOnly,
  assembleCompany,
  checkDeliverable,
  summarizeCompany
};
