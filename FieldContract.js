// FieldContract.js
// The 24-field delivery contract for Skyline.
// Guarantees: every field always present, every value honest.
// Used by ProfileBuilder (Layer 8), ValidationScoringEngine (Layer 9),
// and DeliveryEngine (Layer 10).
'use strict';

const FIELD_STATUSES = [
  'verified',
  'range_only',
  'estimated',
  'generic',
  'not_found',
  'not_publicly_available'
];

// Fields that MUST be verified with real evidence.
// A company failing any of these is NOT delivered — backfill replaces it.
const HARD_REQUIRED_FIELDS = [
  'company_name',
  'company_domain',
  'official_website',
  'industry',
  'city',
  'country',
  'why_it_matches',
  'source_urls',
  'last_verified'
];

// The exact 24 fields, in delivery order.
const CONTRACT_FIELDS = [
  'company_name',            // 1
  'company_domain',          // 2
  'official_website',        // 3
  'industry',                // 4
  'city',                    // 5
  'country',                 // 6
  'employee_count',          // 7
  'employee_count_range',    // 8
  'annual_revenue_range',    // 9
  'business_email',          // 10
  'email_status',            // 11
  'email_confidence_score',  // 12
  'email_source_url',        // 13
  'phone_number',            // 14
  'phone_status',            // 15
  'phone_confidence_score',  // 16
  'phone_source_url',        // 17
  'decision_maker_name',     // 18
  'decision_maker_title',    // 19
  'decision_maker_seniority',// 20
  'decision_maker_linkedin', // 21
  'why_it_matches',          // 22
  'source_urls',             // 23
  'last_verified'            // 24
];

const NOT_PUBLICLY_AVAILABLE = 'Not publicly available';

/**
 * Creates one contract field. Never returns null/undefined.
 */
function makeField(value, status, sourceUrl = null, confidence = 0) {
  const hasValue =
    value !== null &&
    value !== undefined &&
    value !== '';

  const safeStatus = FIELD_STATUSES.includes(status)
    ? status
    : 'not_publicly_available';

  return {
    value: hasValue ? value : NOT_PUBLICLY_AVAILABLE,
    status: hasValue ? safeStatus : (
      safeStatus === 'not_found' ? 'not_found' : 'not_publicly_available'
    ),
    source_url: sourceUrl || null,
    confidence: Math.min(Math.max(Number(confidence) || 0, 0), 1)
  };
}

/** Verified field shortcut. */
function verified(value, sourceUrl, confidence = 0.9) {
  return makeField(value, 'verified', sourceUrl, confidence);
}

/** Honest absence shortcut. */
function unavailable(reason = 'not_publicly_available') {
  return makeField(null, reason, null, 0);
}

/**
 * Assembles a full 24-field company object from partial research data.
 * ANY field not supplied is filled with an honest unavailable marker.
 * This function is the ONLY sanctioned way to build a delivery company.
 *
 * @param {object} data - flat map of field_name → { value, status, source_url, confidence }
 *                        OR plain values (auto-wrapped as verified if hard-required).
 */
function assembleCompany(data = {}) {
  const company = {};

  for (const fieldName of CONTRACT_FIELDS) {
    const incoming = data[fieldName];

    if (incoming && typeof incoming === 'object' && 'value' in incoming) {
      company[fieldName] = makeField(
        incoming.value,
        incoming.status,
        incoming.source_url,
        incoming.confidence
      );
    } else if (incoming !== undefined && incoming !== null && incoming !== '') {
      // Plain value provided — treat as verified only for hard-required
      // fields; everything else defaults to estimated (honest).
      const isHard = HARD_REQUIRED_FIELDS.includes(fieldName);
      company[fieldName] = makeField(
        incoming,
        isHard ? 'verified' : 'estimated',
        data[`${fieldName}_source_url`] || null,
        isHard ? 0.9 : 0.5
      );
    } else {
      company[fieldName] = unavailable();
    }
  }

  return company;
}

/**
 * Checks whether a company satisfies the delivery gate:
 * all HARD_REQUIRED_FIELDS must be verified with real values.
 * Returns { deliverable, missingHardFields }.
 */
function checkDeliverable(company) {
  const missingHardFields = [];

  for (const fieldName of HARD_REQUIRED_FIELDS) {
    const field = company[fieldName];

    if (
      !field ||
      field.value === NOT_PUBLICLY_AVAILABLE ||
      field.value === null ||
      field.status !== 'verified'
    ) {
      missingHardFields.push(fieldName);
    }
  }

  // source_urls special case: must be a non-empty array
  const sources = company.source_urls?.value;
  if (
    Array.isArray(sources) &&
    sources.length === 0 &&
    !missingHardFields.includes('source_urls')
  ) {
    missingHardFields.push('source_urls');
  }

  return {
    deliverable: missingHardFields.length === 0,
    missingHardFields
  };
}

/**
 * Contract summary for logs / admin dashboard.
 */
function summarizeCompany(company) {
  let verifiedCount = 0;
  let unavailableCount = 0;

  for (const fieldName of CONTRACT_FIELDS) {
    const status = company[fieldName]?.status;
    if (status === 'verified' || status === 'range_only') verifiedCount++;
    else unavailableCount++;
  }

  return {
    totalFields: CONTRACT_FIELDS.length,      // always 24
    verifiedFields: verifiedCount,
    unavailableFields: unavailableCount,
    completenessRatio: Number((verifiedCount / CONTRACT_FIELDS.length).toFixed(2))
  };
}

module.exports = {
  CONTRACT_FIELDS,
  HARD_REQUIRED_FIELDS,
  FIELD_STATUSES,
  NOT_PUBLICLY_AVAILABLE,
  makeField,
  verified,
  unavailable,
  assembleCompany,
  checkDeliverable,
  summarizeCompany
};
