// FieldContract.js
// v5.2 — Adds 20 zero-cost enrichment fields.
//   26 contract fields (12 sourced + 14 derived) unchanged.
//   20 enrichment fields live in ENRICHMENT_FIELDS, outside the gate entirely.
//   Extracted from homepage head (already fetched), existing findings, or pure derivation.
//   Never blocks delivery. If extraction fails, field is not_found and nothing breaks.

'use strict';

const CONTRACT_VERSION = 'v5.2';

// ── 12 SOURCED fields: real value + source_url required ──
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

const CONTRACT_FIELDS = [...SOURCED_FIELDS, ...DERIVED_FIELDS];

// ── 20 ENRICHMENT fields: zero-cost, never gate, always optional ──
const ENRICHMENT_FIELDS = [
  // From homepage <head> (parsed from entity check HTML we already fetch)
  'meta_description',
  'og_title',
  'og_description',
  'twitter_handle',
  'favicon_url',
  'canonical_url',
  'language',
  'theme_color',
  // From existing search data already stored in findings/dossier
  'company_description',
  'business_type',
  'icp_match_evidence',
  'supporting_sources',
  'research_status',
  'search_query_matched',
  // Pure derivation from fields we already have
  'email_domain_type',
  'has_phone',
  'has_decision_maker',
  'service_line_count',
  'key_client_count',
  'data_completeness_pct'
];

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
const PROFILE_URL_OK_STATUSES = ['verified'];

const PROFILE_PROOF_TIERS = {
  linkedin: {
    rank: 1,
    label: 'LinkedIn profile',
    test: (url) => /^https?:\/\/([a-z]{2,3}\.)?linkedin\.com\/in\//i.test(String(url || ''))
  },
  company_team_page: {
    rank: 2,
    label: 'Company team page',
    test: null
  },
  third_party: {
    rank: 3,
    label: 'Press / speaker / byline',
    test: null
  }
};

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
  'service_lines', 'business_email', 'phone_number'
];

const MEDIUM_RELAXED_FIELDS = ['key_clients', 'decision_maker_profile_url'];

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

function notAvailableInMarket(fieldName, tier) {
  return makeField(null, 'not_available_in_market', null, 0, {
    method: 'relaxed_by_density_tier',
    tier,
    field: fieldName
  });
}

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

  const badHosts = ['facebook.com', 'instagram.com', 'twitter.com', 'x.com', 'pinterest.com', 'youtube.com'];
  if (badHosts.some(h => host === h || host.endsWith(`.${h}`))) return null;

  return 'third_party';
}

function profileUrl(value, sourceUrl, companyDomain, confidence = 0.85) {
  const tier = classifyProfileProof(value, companyDomain);
  if (!tier) return notFound();
  const conf = tier === 'linkedin' ? Math.max(confidence, 0.9)
    : tier === 'company_team_page' ? Math.max(confidence, 0.85)
    : Math.max(confidence, 0.7);
  return makeField(value, 'verified', sourceUrl || value, conf, { proof_tier: tier });
}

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

/**
 * Parse enrichment fields from the homepage <head> HTML.
 * This HTML is already fetched by fetchEntitySignal — zero additional requests.
 */
function parseHeadEnrichment(headHtml, website) {
  if (!headHtml || typeof headHtml !== 'string') return {};
  const lower = headHtml.toLowerCase();
  const out = {};

  const metaContent = (name) => {
    const re = new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]+content=["']([^"']*)["']`, 'i');
    const re2 = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:name|property)=["']${name}["']`, 'i');
    const m = headHtml.match(re) || headHtml.match(re2);
    return m ? m[1].trim() : null;
  };

  const linkHref = (rel) => {
    const re = new RegExp(`<link[^>]+rel=["']${rel}["'][^>]+href=["']([^"']*)["']`, 'i');
    const re2 = new RegExp(`<link[^>]+href=["']([^"']*)["'][^>]+rel=["']${rel}["']`, 'i');
    const m = headHtml.match(re) || headHtml.match(re2);
    return m ? m[1].trim() : null;
  };

  out.meta_description = metaContent('description');
  out.og_title = metaContent('og:title');
  out.og_description = metaContent('og:description');
  out.twitter_handle = metaContent('twitter:site');
  out.theme_color = metaContent('theme-color');
  out.canonical_url = linkHref('canonical');
  out.favicon_url = linkHref('icon') || linkHref('shortcut icon');

  // Language from <html lang="...">
  const langMatch = headHtml.match(/<html[^>]+lang=["']([^"']+)["']/i);
  out.language = langMatch ? langMatch[1].trim() : null;

  // Resolve relative URLs against website
  if (out.favicon_url && !out.favicon_url.startsWith('http')) {
    try { out.favicon_url = new URL(out.favicon_url, website).href; } catch {}
  }
  if (out.canonical_url && !out.canonical_url.startsWith('http')) {
    try { out.canonical_url = new URL(out.canonical_url, website).href; } catch {}
  }

  return out;
}

/**
 * Derive computed enrichment fields from the assembled contract.
 */
function deriveEnrichment(contract) {
  const out = {};

  // email_domain_type
  const email = contract.business_email?.value;
  const domain = contract.company_domain?.value;
  if (email && domain) {
    const emailDomain = String(email).split('@')[1]?.toLowerCase();
    const companyDomain = String(domain).toLowerCase().replace(/^www\./, '');
    if (emailDomain === companyDomain) out.email_domain_type = 'on_domain';
    else if (emailDomain && emailDomain.endsWith(`.${companyDomain}`)) out.email_domain_type = 'subdomain';
    else out.email_domain_type = 'third_party';
  }

  // has_phone
  out.has_phone = hasValue(contract.phone_number?.value);

  // has_decision_maker
  out.has_decision_maker = hasValue(contract.decision_maker_name?.value);

  // service_line_count
  const sl = contract.service_lines?.value;
  out.service_line_count = Array.isArray(sl) ? sl.length : 0;

  // key_client_count
  const kc = contract.key_clients?.value;
  out.key_client_count = Array.isArray(kc) ? kc.length : 0;

  // data_completeness_pct
  let filled = 0;
  for (const name of CONTRACT_FIELDS) {
    if (name === 'outreach_angle') continue; // bonus, not counted
    const f = contract[name];
    if (f && hasValue(f.value)) filled++;
  }
  const total = CONTRACT_FIELDS.length - 1; // exclude outreach_angle
  out.data_completeness_pct = total > 0 ? Math.round((filled / total) * 100) : 0;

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

  // Optional metadata
  const meta = {};
  for (const name of OPTIONAL_METADATA_FIELDS) {
    const incoming = data[name];
    if (incoming && typeof incoming === 'object' && 'value' in incoming) {
      if (hasValue(incoming.value)) {
        meta[name] = makeField(
          incoming.value, incoming.status, incoming.source_url,
          incoming.confidence, incoming.derived_from
        );
      }
    } else if (hasValue(incoming)) {
      meta[name] = verified(incoming, null, 0.8);
    }
  }
  company.optional_metadata = meta;

  // Enrichment fields — assembled after contract so derivations can read it
  const enrichment = {};
  for (const name of ENRICHMENT_FIELDS) {
    const incoming = data[name];
    if (incoming && typeof incoming === 'object' && 'value' in incoming) {
      enrichment[name] = makeField(
        incoming.value, incoming.status, incoming.source_url,
        incoming.confidence, incoming.derived_from
      );
    } else if (hasValue(incoming)) {
      enrichment[name] = derived(incoming, { method: 'enrichment_extraction' });
    } else {
      enrichment[name] = notFound();
    }
  }
  company.enrichment = enrichment;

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
  const relaxedSourced = SOURCED_FIELDS.filter(f => !requiredSourced.includes(f));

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
    if (name === 'decision_maker_seniority') {
      const t = contract.decision_maker_title;
      if (!t || !hasValue(t.value)) continue;
    }
    if (name === 'decision_maker_proof_tier') {
      const u = contract.decision_maker_profile_url;
      if (!u || !hasValue(u.value)) continue;
    }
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

  for (const name of SOURCED_FIELDS) {
    const f = contract[name];
    if (f && f.status === 'not_available_in_market') { relaxed++; continue; }
    if (f && hasValue(f.value) && f.source_url) sourcedFilled++;
    else missing++;
  }
  for (const name of DERIVED_FIELDS) {
    if (name === 'outreach_angle') continue;
    const f = contract[name];
    if (f && hasValue(f.value)) derivedFilled++;
    else missing++;
  }

  const countedTotal = CONTRACT_FIELDS.length - 1;
  const filled = sourcedFilled + derivedFilled;
  const metaCount = Object.keys(contract.optional_metadata || {}).length;
  const enrichmentFilled = Object.values(contract.enrichment || {}).filter(f => hasValue(f?.value)).length;

  return {
    contract_version: CONTRACT_VERSION,
    total_fields: CONTRACT_FIELDS.length,
    counted_total: countedTotal,
    sourced_filled: sourcedFilled,
    sourced_total: SOURCED_FIELDS.length,
    derived_filled: derivedFilled,
    derived_total: DERIVED_FIELDS.length - 1,
    relaxed_fields: relaxed,
    filled_fields: filled,
    missing_fields: missing,
    optional_metadata_count: metaCount,
    enrichment_filled: enrichmentFilled,
    enrichment_total: ENRICHMENT_FIELDS.length,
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
  if (['v5.1', 'v5', 'v4.2', 'v4.1', 'v4'].includes(contract.contract_version)) return true;
  return 'annual_revenue_range' in contract
    || 'employee_count' in contract
    || 'employee_count_range' in contract
    || 'decision_maker_linkedin' in contract;
}

module.exports = {
  CONTRACT_VERSION,
  CONTRACT_FIELDS,
  SOURCED_FIELDS,
  DERIVED_FIELDS,
  ENRICHMENT_FIELDS,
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
  parseHeadEnrichment,
  deriveEnrichment,
  deriveSeniority,
  deriveProofTier,
  classifyEmail,
  validateOutreachAngle,
  checkDeliverable,
  summarizeCompany,
  isLegacyContract
};
