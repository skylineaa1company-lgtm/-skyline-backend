// FieldContract.js
// v4.1 — Market-density-aware gate.
//
// Dense markets (≥30 candidates entering profiling): all 11 sourced fields required.
// Medium markets (15-29): 9/11 — decision_maker_linkedin and employee_count_range
//   become preferred-but-not-blocking. Derived employee_count_estimate still required
//   if range exists; if neither exists, both are excused.
// Thin markets (<15): 7/11 — also relax growth_signal and decision_maker_title.
//   decision_maker_name alone satisfies the DM requirement.
//
// Nothing is ever fabricated. Relaxed fields carry an explicit 'not_available_in_market'
// status so the frontend can distinguish "we looked and couldn't find it" from
// "this field wasn't required for this market tier."
//
// 24 fields total: 11 sourced, 13 derived. Contract version bumped to v4.1.

'use strict';

const CONTRACT_VERSION = 'v4.1';

const SOURCED_FIELDS = [
  'company_name',
  'industry',
  'city',
  'country',
  'employee_count_range',
  'growth_signal',
  'business_email',
  'phone_number',
  'decision_maker_name',
  'decision_maker_title',
  'decision_maker_linkedin'
];

const DERIVED_FIELDS = [
  'company_domain',
  'official_website',
  'employee_count_estimate',
  'email_status',
  'email_confidence_score',
  'email_source_url',
  'phone_status',
  'phone_confidence_score',
  'phone_source_url',
  'decision_maker_seniority',
  'why_it_matches',
  'source_urls',
  'last_verified'
];

const CONTRACT_FIELDS = [...SOURCED_FIELDS, ...DERIVED_FIELDS];

const SOURCED_OK_STATUSES = ['verified', 'range_only', 'named_verified', 'role_based'];
const EMAIL_OK_STATUSES = ['verified', 'named_verified', 'role_based'];

const PLACEHOLDER_VALUES = new Set([
  'not publicly available', 'not_publicly_available',
  'n/a', 'na', 'none', 'null', 'unknown', 'undefined',
  'estimated', 'tbd', '-', ''
]);

const ROLE_PREFIXES = new Set([
  'info', 'support', 'contact', 'hello', 'admin', 'office', 'enquiries',
  'inquiries', 'sales', 'hi', 'hey', 'team', 'mail', 'reception', 'help',
  'service', 'services', 'billing', 'accounts', 'press', 'media',
  'marketing', 'careers', 'jobs', 'hr', 'legal', 'privacy', 'noreply',
  'no-reply', 'donotreply', 'webmaster', 'postmaster'
]);

// ── Density tiers ──
// Fields that are ALWAYS required regardless of tier.
const CORE_SOURCED_FIELDS = [
  'company_name', 'industry', 'city', 'country',
  'business_email', 'phone_number', 'decision_maker_name'
];

// Fields relaxed at medium tier (15-29 candidates).
const MEDIUM_RELAXED_FIELDS = ['decision_maker_linkedin', 'employee_count_range'];

// Fields additionally relaxed at thin tier (<15 candidates).
const THIN_RELAXED_FIELDS = ['growth_signal', 'decision_maker_title'];

function getDensityTier(candidateCount) {
  if (candidateCount >= 30) return 'dense';
  if (candidateCount >= 15) return 'medium';
  return 'thin';
}

function getRequiredSourcedFields(tier) {
  switch (tier) {
    case 'dense':
      return [...SOURCED_FIELDS];
    case 'medium':
      return SOURCED_FIELDS.filter(f => !MEDIUM_RELAXED_FIELDS.includes(f));
    case 'thin':
      return SOURCED_FIELDS.filter(f =>
        !MEDIUM_RELAXED_FIELDS.includes(f) && !THIN_RELAXED_FIELDS.includes(f)
      );
    default:
      return [...CORE_SOURCED_FIELDS];
  }
}

function isPlaceholder(value) {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return PLACEHOLDER_VALUES.has(value.trim().toLowerCase());
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value).length === 0;
  return false;
}

function hasValue(value) {
  return !isPlaceholder(value);
}

function makeField(value, status, sourceUrl = null, confidence = 0, derivedFrom = null) {
  const present = hasValue(value);
  return {
    value: present ? value : null,
    status: present ? (status || 'verified') : 'not_found',
    source_url: typeof sourceUrl === 'string' && sourceUrl.trim() ? sourceUrl.trim() : null,
    confidence: Math.min(Math.max(Number(confidence) || 0, 0), 1),
    derived_from: derivedFrom || null
  };
}

function verified(value, sourceUrl, confidence = 0.9) {
  return makeField(value, 'verified', sourceUrl, confidence);
}

function rangeOnly(value, sourceUrl, confidence = 0.8) {
  return makeField(value, 'range_only', sourceUrl, confidence);
}

function derived(value, derivedFrom, confidence = 1) {
  return makeField(value, 'derived', null, confidence, derivedFrom);
}

function notFound() {
  return makeField(null, 'not_found', null, 0);
}

/**
 * Mark a field as explicitly not available due to market density.
 * Distinct from not_found ("we looked") and verified ("we found it").
 */
function notAvailableInMarket(fieldName, tier) {
  return makeField(null, 'not_available_in_market', null, 0, {
    method: 'relaxed_by_density_tier',
    tier,
    field: fieldName
  });
}

function assembleCompany(data = {}) {
  const company = {};
  for (const name of CONTRACT_FIELDS) {
    const incoming = data[name];
    if (incoming && typeof incoming === 'object' && 'value' in incoming) {
      company[name] = makeField(
        incoming.value, incoming.status, incoming.source_url,
        incoming.confidence, incoming.derived_from
      );
    } else if (hasValue(incoming)) {
      company[name] = DERIVED_FIELDS.includes(name)
        ? derived(incoming, 'direct_input')
        : verified(incoming, null, 0.9);
    } else {
      company[name] = notFound();
    }
  }
  company.contract_version = CONTRACT_VERSION;
  return company;
}

function deriveEmployeeEstimate(rangeField) {
  if (!rangeField || !hasValue(rangeField.value)) return notFound();
  const raw = String(rangeField.value).replace(/[,\s]/g, '');

  let low = null, high = null;
  const dash = raw.match(/^(\d+)[-–—](\d+)\+?$/);
  const plus = raw.match(/^(\d+)\+$/);
  const single = raw.match(/^(\d+)$/);

  if (dash) { low = Number(dash[1]); high = Number(dash[2]); }
  else if (plus) { low = Number(plus[1]); high = low * 2; }
  else if (single) { low = high = Number(single[1]); }

  if (low === null || !Number.isFinite(low) || !Number.isFinite(high) || low <= 0) {
    return notFound();
  }

  return makeField(Math.round((low + high) / 2), 'derived', null, 0.6, {
    method: 'derived_from_range',
    input_field: 'employee_count_range',
    input_value: rangeField.value,
    source_url: rangeField.source_url || null
  });
}

function deriveSeniority(titleField) {
  if (!titleField || !hasValue(titleField.value)) return notFound();
  const t = String(titleField.value).toLowerCase();

  let band = 'unknown';
  if (/\b(ceo|chief executive|president|owner)\b/.test(t)) band = 'c_level';
  else if (/\b(founder|co-founder|cofounder)\b/.test(t)) band = 'founder';
  else if (/\b(managing director|managing partner|principal|partner)\b/.test(t)) band = 'director';
  else if (/\b(director|head of|vp|vice president)\b/.test(t)) band = 'director';
  else if (/\b(manager|lead)\b/.test(t)) band = 'manager';

  return makeField(band, 'derived', null, 0.9, {
    method: 'mapped_from_title',
    input_field: 'decision_maker_title',
    input_value: titleField.value
  });
}

function classifyEmail(email) {
  if (!hasValue(email)) return 'not_found';
  const local = String(email).split('@')[0].toLowerCase();
  return ROLE_PREFIXES.has(local) ? 'role_based' : 'named_verified';
}

/**
 * ── THE GATE ──
 * Density-aware. Pass candidateCount to calibrate.
 * When a field is relaxed by tier, it is marked not_available_in_market
 * rather than left as not_found, so downstream consumers can distinguish.
 */
function checkDeliverable(contract, candidateCount = 30) {
  const tier = getDensityTier(candidateCount);
  const requiredSourced = getRequiredSourcedFields(tier);
  const relaxedSourced = SOURCED_FIELDS.filter(f => !requiredSourced.includes(f));

  const blockingFields = [];
  const reasons = [];
  const relaxedFields = [];

  // Check required sourced fields
  for (const name of requiredSourced) {
    const f = contract[name];
    if (!f || !hasValue(f.value)) {
      blockingFields.push(name);
      reasons.push(`${name}: no real value (tier: ${tier})`);
      continue;
    }
    if (!f.source_url) {
      blockingFields.push(name);
      reasons.push(`${name}: value present but no source_url (tier: ${tier})`);
      continue;
    }
    const okStatuses = name === 'business_email' ? EMAIL_OK_STATUSES : SOURCED_OK_STATUSES;
    if (!okStatuses.includes(f.status)) {
      blockingFields.push(name);
      reasons.push(`${name}: status "${f.status}" not acceptable (tier: ${tier})`);
    }
  }

  // Mark relaxed sourced fields explicitly
  for (const name of relaxedSourced) {
    const f = contract[name];
    if (!f || !hasValue(f.value)) {
      relaxedFields.push(name);
      // Mutate in place so the contract carries the explicit label
      contract[name] = notAvailableInMarket(name, tier);
    }
  }

  // Derived fields: always required regardless of tier
  for (const name of DERIVED_FIELDS) {
    // employee_count_estimate is only required if employee_count_range exists
    if (name === 'employee_count_estimate') {
      const rangeField = contract.employee_count_range;
      if (!rangeField || !hasValue(rangeField.value)) continue; // excused when range is absent
    }
    // decision_maker_seniority is only required if decision_maker_title exists
    if (name === 'decision_maker_seniority') {
      const titleField = contract.decision_maker_title;
      if (!titleField || !hasValue(titleField.value)) continue; // excused when title is relaxed
    }

    const f = contract[name];
    if (!f || !hasValue(f.value)) {
      blockingFields.push(name);
      reasons.push(`${name}: derived value missing (tier: ${tier})`);
    }
  }

  // Email format sanity
  const email = contract.business_email?.value;
  if (hasValue(email) && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email))) {
    if (!blockingFields.includes('business_email')) blockingFields.push('business_email');
    reasons.push('business_email: invalid format');
  }

  // LinkedIn must be a personal profile (only checked if required by tier)
  if (requiredSourced.includes('decision_maker_linkedin')) {
    const li = contract.decision_maker_linkedin?.value;
    if (hasValue(li) && !/^https?:\/\/([a-z]{2,3}\.)?linkedin\.com\/in\//i.test(String(li))) {
      if (!blockingFields.includes('decision_maker_linkedin')) blockingFields.push('decision_maker_linkedin');
      reasons.push('decision_maker_linkedin: not a personal /in/ profile');
    }
  }

  // Phone digit sanity
  const phone = contract.phone_number?.value;
  if (hasValue(phone)) {
    const digits = String(phone).replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15) {
      if (!blockingFields.includes('phone_number')) blockingFields.push('phone_number');
      reasons.push('phone_number: digit count out of range');
    }
  }

  const unique = Array.from(new Set(blockingFields));

  return {
    deliverable: unique.length === 0,
    density_tier: tier,
    required_sourced_fields: requiredSourced.length,
    relaxed_fields: relaxedFields,
    blocking_fields: unique,
    blockingFields: unique,
    missingHardFields: unique,
    reasons,
    total_fields: CONTRACT_FIELDS.length,
    filled_fields: CONTRACT_FIELDS.length - unique.length,
    contract_version: CONTRACT_VERSION
  };
}

function summarizeCompany(contract) {
  let sourcedFilled = 0, derivedFilled = 0, missing = 0, relaxed = 0;

  for (const name of SOURCED_FIELDS) {
    const f = contract[name];
    if (f && f.status === 'not_available_in_market') { relaxed++; continue; }
    if (f && hasValue(f.value) && f.source_url) sourcedFilled++;
    else missing++;
  }
  for (const name of DERIVED_FIELDS) {
    const f = contract[name];
    if (f && hasValue(f.value)) derivedFilled++;
    else missing++;
  }

  const filled = sourcedFilled + derivedFilled;

  return {
    contract_version: CONTRACT_VERSION,
    total_fields: CONTRACT_FIELDS.length,
    sourced_filled: sourcedFilled,
    sourced_total: SOURCED_FIELDS.length,
    derived_filled: derivedFilled,
    derived_total: DERIVED_FIELDS.length,
    relaxed_fields: relaxed,
    filled_fields: filled,
    missing_fields: missing,
    verifiedFields: sourcedFilled,
    rangeOnlyFields: 0,
    missingFields: missing,
    completenessRatio: Number((filled / CONTRACT_FIELDS.length).toFixed(2))
  };
}

function isLegacyContract(contract) {
  if (!contract || typeof contract !== 'object') return true;
  if (contract.contract_version === CONTRACT_VERSION) return false;
  if (contract.contract_version === 'v4') return false; // v4 without density is still renderable
  return 'annual_revenue_range' in contract || 'employee_count' in contract;
}

module.exports = {
  CONTRACT_VERSION,
  CONTRACT_FIELDS,
  SOURCED_FIELDS,
  DERIVED_FIELDS,
  CORE_SOURCED_FIELDS,
  MEDIUM_RELAXED_FIELDS,
  THIN_RELAXED_FIELDS,
  SOURCED_OK_STATUSES,
  EMAIL_OK_STATUSES,
  getDensityTier,
  getRequiredSourcedFields,
  makeField,
  verified,
  rangeOnly,
  derived,
  notFound,
  notAvailableInMarket,
  hasValue,
  isPlaceholder,
  assembleCompany,
  deriveEmployeeEstimate,
  deriveSeniority,
  classifyEmail,
  checkDeliverable,
  summarizeCompany,
  isLegacyContract
};
