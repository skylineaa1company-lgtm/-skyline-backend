// FieldContract.js
// v4 — SOURCED vs DERIVED split. 24 fields: 11 sourced, 13 derived.
'use strict';

const CONTRACT_VERSION = 'v4';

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

function checkDeliverable(contract) {
  const blockingFields = [];
  const reasons = [];

  for (const name of SOURCED_FIELDS) {
    const f = contract[name];
    if (!f || !hasValue(f.value)) {
      blockingFields.push(name);
      reasons.push(`${name}: no real value`);
      continue;
    }
    if (!f.source_url) {
      blockingFields.push(name);
      reasons.push(`${name}: value present but no source_url`);
      continue;
    }
    const okStatuses = name === 'business_email' ? EMAIL_OK_STATUSES : SOURCED_OK_STATUSES;
    if (!okStatuses.includes(f.status)) {
      blockingFields.push(name);
      reasons.push(`${name}: status "${f.status}" not acceptable`);
    }
  }

  for (const name of DERIVED_FIELDS) {
    const f = contract[name];
    if (!f || !hasValue(f.value)) {
      blockingFields.push(name);
      reasons.push(`${name}: derived value missing`);
    }
  }

  const email = contract.business_email?.value;
  if (hasValue(email) && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email))) {
    if (!blockingFields.includes('business_email')) blockingFields.push('business_email');
    reasons.push('business_email: invalid format');
  }

  const li = contract.decision_maker_linkedin?.value;
  if (hasValue(li) && !/^https?:\/\/([a-z]{2,3}\.)?linkedin\.com\/in\//i.test(String(li))) {
    if (!blockingFields.includes('decision_maker_linkedin')) blockingFields.push('decision_maker_linkedin');
    reasons.push('decision_maker_linkedin: not a personal /in/ profile');
  }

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
  let sourcedFilled = 0, derivedFilled = 0, missing = 0;

  for (const name of SOURCED_FIELDS) {
    const f = contract[name];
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
  return 'annual_revenue_range' in contract || 'employee_count' in contract;
}

module.exports = {
  CONTRACT_VERSION,
  CONTRACT_FIELDS,
  SOURCED_FIELDS,
  DERIVED_FIELDS,
  SOURCED_OK_STATUSES,
  EMAIL_OK_STATUSES,
  makeField,
  verified,
  rangeOnly,
  derived,
  notFound,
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
