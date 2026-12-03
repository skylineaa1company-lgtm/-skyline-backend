// FieldContract.js
// v5 — Field swap + outreach_angle.
//
// REMOVED (were the three highest-failure gates):
//   employee_count_range      -> service_lines
//   employee_count_estimate   -> key_clients
//   decision_maker_linkedin   -> decision_maker_profile_url
//
// ADDED: outreach_angle (derived, 25th field)
//
// Team size is DEMOTED to optional metadata. Captured when cheap, rendered when
// present, never gates delivery. Lives outside CONTRACT_FIELDS.
//
// Density tiers unchanged in shape:
//   dense  (>=30 candidates): all 11 sourced required
//   medium (15-29):           9/11 — key_clients + decision_maker_profile_url relaxed
//   thin   (<15):             6/11 — also growth_signal, DM name, DM title relaxed
//
// Nothing fabricated. Relaxed fields carry 'not_available_in_market'.
// 25 fields total: 11 sourced, 14 derived.

'use strict';

const CONTRACT_VERSION = 'v5';

// ── 11 SOURCED fields: real value + source_url required ──
const SOURCED_FIELDS = [
  'company_name',
  'industry',
  'city',
  'country',
  'service_lines',
  'key_clients',
  'growth_signal',
  'business_email',
  'phone_number',
  'decision_maker_name',
  'decision_maker_title',
  'decision_maker_profile_url'
].slice(0, 11); // guard: exactly 11

// Explicit list (the slice above is a safety net, this is the source of truth)
const SOURCED_FIELDS_FINAL = [
  'company_name',
  'industry',
  'city',
  'country',
  'service_lines',
  'key_clients',
  'growth_signal',
  'business_email',
  'phone_number',
  'decision_maker_name',
  'decision_maker_profile_url'
];

// ── 14 DERIVED fields: value + derivation label, no external source needed ──
const DERIVED_FIELDS = [
  'company_domain',
  'official_website',
  'email_status',
  'email_confidence_score',
  'email_source_url',
  'phone_status',
  'phone_confidence_score',
  'phone_source_url',
  'decision_maker_seniority',
  'decision_maker_proof_tier',
  'why_it_matches',
  'outreach_angle',
  'source_urls',
  'last_verified'
];

const CONTRACT_FIELDS = [...SOURCED_FIELDS_FINAL, ...DERIVED_FIELDS];

// ── Optional metadata: captured when available, NEVER gates delivery ──
const OPTIONAL_METADATA_FIELDS = [
  'employee_count_range',
  'employee_count_estimate',
  'founded_year',
  'office_count',
  'decision_maker_linkedin'
];

const SOURCED_OK_STATUSES = ['verified', 'range_only', 'named_verified', 'role_based'];
const EMAIL_OK_STATUSES = ['verified', 'named_verified', 'role_based'];

// decision_maker_profile_url accepts tiered proof.
const PROFILE_PROOF_TIERS = {
  linkedin: {
    rank: 1,
    label: 'LinkedIn profile',
    test: (url) => /^https?:\/\/([a-z]{2,3}\.)?linkedin\.com\/in\//i.test(String(url || ''))
  },
  company_team_page: {
    rank: 2,
    label: 'Company team page',
    test: null // validated by domain match against company_domain
  },
  third_party: {
    rank: 3,
    label: 'Press / speaker / byline',
    test: null // any valid http(s) URL that names the person
  }
};

const PROFILE_URL_OK_STATUSES = ['verified'];

const PLACEHOLDER_VALUES = new Set([
  'not publicly available', 'not_publicly_available',
  'n/a', 'na', 'none', 'null', 'unknown', 'undefined',
  'estimated', 'tbd', '-', '', 'no description.', 'no summary.'
]);

const ROLE_PREFIXES = new Set([
  'info', 'support', 'contact', 'hello', 'admin', 'office', 'enquiries',
  'inquiries', 'sales', 'hi', 'hey', 'team', 'mail', 'reception', 'help',
  'service', 'services', 'billing', 'accounts', 'press', 'media',
  'marketing', 'careers', 'jobs', 'hr', 'legal', 'privacy', 'noreply',
  'no-reply', 'donotreply', 'webmaster', 'postmaster'
]);

// ── Density tiers ──
const CORE_SOURCED_FIELDS = [
  'company_name', 'industry', 'city', 'country',
  'business_email', 'phone_number'
];

// Medium tier relaxes the two hardest-to-source new fields.
const MEDIUM_RELAXED_FIELDS = ['key_clients', 'decision_maker_profile_url'];

// Thin tier additionally relaxes growth signal and DM identity.
const THIN_RELAXED_FIELDS = [
  'growth_signal',
  'decision_maker_name',
  'decision_maker_title'
];

function getDensityTier(candidateCount) {
  if (candidateCount >= 30) return 'dense';
  if (candidateCount >= 15) return 'medium';
  return 'thin';
}

function getRequiredSourcedFields(tier) {
  switch (tier) {
    case 'dense':
      return [...SOURCED_FIELDS_FINAL];
    case 'medium':
      return SOURCED_FIELDS_FINAL.filter(f => !MEDIUM_RELAXED_FIELDS.includes(f));
    case 'thin':
      return SOURCED_FIELDS_FINAL.filter(f =>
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

function notAvailableInMarket(fieldName, tier) {
  return makeField(null, 'not_available_in_market', null, 0, {
    method: 'relaxed_by_density_tier',
    tier,
    field: fieldName
  });
}

/**
 * Determine which proof tier a decision-maker profile URL satisfies.
 * Returns 'linkedin' | 'company_team_page' | 'third_party' | null
 */
function classifyProfileProof(url, companyDomain) {
  if (!hasValue(url)) return null;
  const s = String(url).trim();
  if (!/^https?:\/\//i.test(s)) return null;

  if (PROFILE_PROOF_TIERS.linkedin.test(s)) return 'linkedin';

  let host = null;
  try { host = new URL(s).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; }
  if (!host) return null;

  const cd = String(companyDomain || '').toLowerCase().replace(/^www\./, '');
  if (cd && (host === cd || host.endsWith(`.${cd}`))) return 'company_team_page';

  return 'third_party';
}

/**
 * Build the decision_maker_profile_url field with its proof tier recorded.
 */
function profileUrl(value, sourceUrl, companyDomain, confidence = 0.85) {
  const tier = classifyProfileProof(value, companyDomain);
  if (!tier) return notFound();
  const conf = tier === 'linkedin' ? Math.max(confidence, 0.9)
    : tier === 'company_team_page' ? Math.max(confidence, 0.85)
    : Math.max(confidence, 0.7);
  return makeField(value, 'verified', sourceUrl || value, conf, { proof_tier: tier });
}

/**
 * Normalize service_lines into a clean array of strings.
 * Accepts array or comma/newline-delimited string.
 */
function normalizeServiceLines(input) {
  if (!hasValue(input)) return [];
  let arr = [];
  if (Array.isArray(input)) arr = input;
  else if (typeof input === 'string') arr = input.split(/[,\n;|]/);
  else return [];

  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    const s = String(raw || '').trim().replace(/\s+/g, ' ');
    if (!s || s.length < 2 || s.length > 60) continue;
    if (isPlaceholder(s)) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= 12) break;
  }
  return out;
}

/**
 * Normalize key_clients into an array of { name, kind }.
 * kind: 'client' | 'stockist' | 'retail_partner' | 'press_mention'
 * For product brands, stockists/partners/press are equivalent proof.
 */
function normalizeKeyClients(input) {
  if (!hasValue(input)) return [];
  const arr = Array.isArray(input) ? input : (typeof input === 'string' ? input.split(/[,\n;|]/) : []);
  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    let name = null, kind = 'client';
    if (raw && typeof raw === 'object') {
      name = String(raw.name || raw.client || raw.value || '').trim();
      kind = String(raw.kind || raw.type || 'client').trim();
    } else {
      name = String(raw || '').trim();
    }
    name = name.replace(/\s+/g, ' ');
    if (!name || name.length < 2 || name.length > 60) continue;
    if (isPlaceholder(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, kind });
    if (out.length >= 10) break;
  }
  return out;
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

  // Optional metadata rides alongside, outside the gate.
  const meta = {};
  for (const name of OPTIONAL_METADATA_FIELDS) {
    const incoming = data[name];
    if (incoming && typeof incoming === 'object' && 'value' in incoming) {
      if (hasValue(incoming.value)) {
        meta[name] = makeField(incoming.value, incoming.status, incoming.source_url, incoming.confidence, incoming.derived_from);
      }
    } else if (hasValue(incoming)) {
      meta[name] = verified(incoming, null, 0.8);
    }
  }
  company.optional_metadata = meta;
  company.contract_version = CONTRACT_VERSION;
  return company;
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

function deriveProofTier(profileUrlField) {
  if (!profileUrlField || !hasValue(profileUrlField.value)) return notFound();
  const tier = profileUrlField.derived_from?.proof_tier
    || classifyProfileProof(profileUrlField.value, null);
  if (!tier) return notFound();
  return makeField(tier, 'derived', null, 1, {
    method: 'classified_from_url',
    input_field: 'decision_maker_profile_url',
    input_value: profileUrlField.value,
    label: PROFILE_PROOF_TIERS[tier]?.label || tier
  });
}

function classifyEmail(email) {
  if (!hasValue(email)) return 'not_found';
  const local = String(email).split('@')[0].toLowerCase();
  return ROLE_PREFIXES.has(local) ? 'role_based' : 'named_verified';
}

/**
 * Validate an outreach_angle. Suppression rule enforced here:
 * must cite at least 2 fields that actually hold values in this contract.
 * Generic filler is rejected, not delivered.
 */
function validateOutreachAngle(angleText, citedFields, contract) {
  if (!hasValue(angleText)) return notFound();
  const text = String(angleText).trim();
  if (text.length < 30 || text.length > 400) return notFound();

  const cited = Array.isArray(citedFields) ? citedFields.filter(f => typeof f === 'string') : [];
  const validCitations = cited.filter(f => {
    const field = contract?.[f];
    return field && hasValue(field.value);
  });

  if (validCitations.length < 2) return notFound();

  return makeField(text, 'derived', null, 0.8, {
    method: 'synthesis_of_gated_evidence',
    cited_fields: validCitations
  });
}

function checkDeliverable(contract, candidateCount = 30) {
  const tier = getDensityTier(candidateCount);
  const requiredSourced = getRequiredSourcedFields(tier);
  const relaxedSourced = SOURCED_FIELDS_FINAL.filter(f => !requiredSourced.includes(f));

  const blockingFields = [];
  const reasons = [];
  const relaxedFields = [];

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
    let okStatuses = SOURCED_OK_STATUSES;
    if (name === 'business_email') okStatuses = EMAIL_OK_STATUSES;
    else if (name === 'decision_maker_profile_url') okStatuses = PROFILE_URL_OK_STATUSES;
    if (!okStatuses.includes(f.status)) {
      blockingFields.push(name);
      reasons.push(`${name}: status "${f.status}" not acceptable (tier: ${tier})`);
    }
  }

  for (const name of relaxedSourced) {
    const f = contract[name];
    if (!f || !hasValue(f.value)) {
      relaxedFields.push(name);
      contract[name] = notAvailableInMarket(name, tier);
    }
  }

  for (const name of DERIVED_FIELDS) {
    // seniority only required when a title exists
    if (name === 'decision_maker_seniority') {
      const t = contract.decision_maker_title;
      if (!t || !hasValue(t.value)) continue;
    }
    // proof tier only required when a profile URL exists
    if (name === 'decision_maker_proof_tier') {
      const u = contract.decision_maker_profile_url;
      if (!u || !hasValue(u.value)) continue;
    }
    // outreach_angle is suppressed rather than blocking when evidence is thin.
    // It never blocks delivery — it is a bonus, not a promise.
    if (name === 'outreach_angle') continue;

    const f = contract[name];
    if (!f || !hasValue(f.value)) {
      blockingFields.push(name);
      reasons.push(`${name}: derived value missing (tier: ${tier})`);
    }
  }

  const email = contract.business_email?.value;
  if (hasValue(email) && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email))) {
    if (!blockingFields.includes('business_email')) blockingFields.push('business_email');
    reasons.push('business_email: invalid format');
  }

  // Profile URL must classify into a known proof tier.
  if (requiredSourced.includes('decision_maker_profile_url')) {
    const u = contract.decision_maker_profile_url;
    if (u && hasValue(u.value)) {
      const proof = classifyProfileProof(u.value, contract.company_domain?.value);
      if (!proof) {
        if (!blockingFields.includes('decision_maker_profile_url')) blockingFields.push('decision_maker_profile_url');
        reasons.push('decision_maker_profile_url: not a valid profile/team/press URL');
      }
    }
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

  for (const name of SOURCED_FIELDS_FINAL) {
    const f = contract[name];
    if (f && f.status === 'not_available_in_market') { relaxed++; continue; }
    if (f && hasValue(f.value) && f.source_url) sourcedFilled++;
    else missing++;
  }
  for (const name of DERIVED_FIELDS) {
    if (name === 'outreach_angle') continue; // bonus field, not counted against completeness
    const f = contract[name];
    if (f && hasValue(f.value)) derivedFilled++;
    else missing++;
  }

  const countedTotal = CONTRACT_FIELDS.length - 1; // exclude outreach_angle
  const filled = sourcedFilled + derivedFilled;
  const metaCount = Object.keys(contract.optional_metadata || {}).length;

  return {
    contract_version: CONTRACT_VERSION,
    total_fields: CONTRACT_FIELDS.length,
    counted_total: countedTotal,
    sourced_filled: sourcedFilled,
    sourced_total: SOURCED_FIELDS_FINAL.length,
    derived_filled: derivedFilled,
    derived_total: DERIVED_FIELDS.length - 1,
    relaxed_fields: relaxed,
    filled_fields: filled,
    missing_fields: missing,
    optional_metadata_count: metaCount,
    has_outreach_angle: hasValue(contract.outreach_angle?.value),
    verifiedFields: sourcedFilled,
    rangeOnlyFields: 0,
    missingFields: missing,
    completenessRatio: Number((filled / countedTotal).toFixed(2))
  };
}

function isLegacyContract(contract) {
  if (!contract || typeof contract !== 'object') return true;
  if (contract.contract_version === CONTRACT_VERSION) return false;
  if (['v4.2', 'v4.1', 'v4'].includes(contract.contract_version)) return true; // render via legacy path
  return 'annual_revenue_range' in contract
    || 'employee_count' in contract
    || 'employee_count_range' in contract
    || 'decision_maker_linkedin' in contract;
}

module.exports = {
  CONTRACT_VERSION,
  CONTRACT_FIELDS,
  SOURCED_FIELDS: SOURCED_FIELDS_FINAL,
  DERIVED_FIELDS,
  OPTIONAL_METADATA_FIELDS,
  CORE_SOURCED_FIELDS,
  MEDIUM_RELAXED_FIELDS,
  THIN_RELAXED_FIELDS,
  SOURCED_OK_STATUSES,
  EMAIL_OK_STATUSES,
  PROFILE_URL_OK_STATUSES,
  PROFILE_PROOF_TIERS,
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
  classifyProfileProof,
  profileUrl,
  normalizeServiceLines,
  normalizeKeyClients,
  deriveSeniority,
  deriveProofTier,
  classifyEmail,
  validateOutreachAngle,
  checkDeliverable,
  summarizeCompany,
  isLegacyContract
};
