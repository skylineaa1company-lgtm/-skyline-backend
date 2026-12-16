// CompanyEmailGuard.js
// Shared write/read/export boundary for mapped, legacy and Mixed company data.
// Rejected addresses and dependent claims are removed, never echoed in evidence
// or diagnostics. Other truthful company, phone and decision-maker facts remain.
'use strict';

const EmailHygiene = require('./EmailHygiene');
const FieldContract = require('./FieldContract');

function emptyField() {
  return { value: null, status: 'not_found', source_url: null, confidence: 0, derived_from: null, evidence: null };
}

function isMap(value) {
  return value instanceof Map || (value && typeof value.get === 'function' && typeof value.set === 'function' && typeof value.delete === 'function');
}
function mapDelete(container, key) {
  if (!container || typeof container !== 'object') return;
  if (isMap(container) || typeof container.delete === 'function') container.delete(key);
  else delete container[key];
}
function mapHas(container, key) {
  if (!container || typeof container !== 'object') return false;
  return isMap(container) ? container.has(key) : key in container;
}
function mapSet(container, key, value) {
  if (!container || typeof container !== 'object') return;
  if (isMap(container)) container.set(key, value);
  else container[key] = value;
}

function clonePlain(value, seen = new WeakMap()) {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (value instanceof Date) return new Date(value.getTime());
  if (value._bsontype === 'ObjectId' || value._bsontype === 'ObjectID') return value;
  if (typeof value.toObject === 'function') {
    return clonePlain(value.toObject({ depopulate: true, flattenMaps: true, getters: false }), seen);
  }
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out = [];
    seen.set(value, out);
    for (const item of value) out.push(clonePlain(item, seen));
    return out;
  }
  if (isMap(value)) {
    const out = {};
    seen.set(value, out);
    for (const [key, item] of value.entries()) out[key] = clonePlain(item, seen);
    return out;
  }
  const out = {};
  seen.set(value, out);
  for (const [key, item] of Object.entries(value)) out[key] = clonePlain(item, seen);
  return out;
}

function companyDomainOf(company) {
  const c = company?.contract || {};
  return EmailHygiene.normalizeDomain(
    company?.companyDomain || company?.domain || c.company_domain?.value ||
    company?.officialWebsite || company?.website || c.official_website?.value || ''
  );
}

function rawEmail(holder, key) {
  const value = holder?.[key];
  if (value && typeof value === 'object' && 'value' in value) return value.value;
  return value;
}

function scrubHolder(holder, key, domain, options) {
  if (!holder || typeof holder !== 'object' || !(key in holder)) return { present: false, valid: false, reason: null };
  const current = holder[key];
  const raw = rawEmail(holder, key);
  if (raw === null || raw === undefined || String(raw).trim() === '') return { present: true, valid: false, reason: null };
  const parsed = EmailHygiene.inspectEmail(raw, {
    companyDomain: domain || undefined,
    requireDomainMatch: true,
    allowPersonal: false,
    ...options
  });
  if (parsed.ok) {
    if (current && typeof current === 'object' && 'value' in current) current.value = parsed.email;
    else holder[key] = parsed.email;
    return { present: true, valid: true, reason: null, sanitized: String(raw) !== parsed.email };
  }
  holder[key] = current && typeof current === 'object' && 'value' in current ? emptyField() : null;
  return { present: true, valid: false, reason: parsed.reason };
}

function densityCandidateCount(company) {
  const tier = company.densityTier || company.density_tier;
  return tier === 'thin' ? 1 : tier === 'medium' ? 15 : 30;
}

function recomputeAfterRejection(company, domain, options) {
  const c = company.contract;
  // If any stored representation was rejected, fail closed across all aliases
  // rather than trusting a conflicting legacy duplicate of the same claim.
  company.email = null;
  company.businessEmail = null;
  company.business_email = null;
  company.emailStatus = 'not_found';
  company.emailConfidenceScore = 0;
  company.emailQuality = null;
  company.emailSourceUrl = null;
  company.emailDomainType = null;
  if (c?.business_email) c.business_email = emptyField();
  for (const key of ['email_status', 'email_confidence_score', 'email_source_url']) {
    if (c && key in c) c[key] = emptyField();
  }

  for (const key of ['business_email', 'business email', 'email']) {
    mapDelete(company.fieldSources, key);
    mapDelete(company.fieldEvidence, key);
    mapDelete(company.fieldConfidence, key);
  }
  if (Array.isArray(company.sourceReferences)) {
    company.sourceReferences = company.sourceReferences.filter(ref => !/^(?:business[ _]?email|email)$/i.test(String(ref?.label || '').trim()));
  }

  if (c && typeof c === 'object') {
    const derived = FieldContract.deriveEnrichment(c);
    company.dataCompletenessPct = derived.data_completeness_pct;
    company.emailDomainType = null;
    company.hasPhone = Boolean(derived.has_phone);
    company.hasDecisionMaker = Boolean(derived.has_decision_maker);
    if (c.enrichment && typeof c.enrichment === 'object') {
      if (mapHas(c.enrichment, 'data_completeness_pct')) mapSet(c.enrichment, 'data_completeness_pct', FieldContract.derived(derived.data_completeness_pct, { method: 'email_hygiene_recompute' }));
      if (mapHas(c.enrichment, 'email_domain_type')) mapSet(c.enrichment, 'email_domain_type', emptyField());
      if (mapHas(c.enrichment, 'research_status') && company.researchStatus === 'completed') mapSet(c.enrichment, 'research_status', FieldContract.derived('partial', { method: 'email_hygiene_recompute' }));
    }

    const angle = c.outreach_angle;
    if (angle && FieldContract.hasValue(angle.value)) {
      const cited = angle.derived_from?.cited_fields || company.outreachCitedFields || [];
      const checked = FieldContract.validateOutreachAngle(angle.value, cited, c);
      if (!FieldContract.hasValue(checked.value)) {
        c.outreach_angle = emptyField();
        company.outreachAngle = null;
        company.outreachCitedFields = [];
      }
    }

    const summary = FieldContract.summarizeCompany(c);
    company.contractSummary = summary;
    company.contract_summary = summary;
    company.filledFields = summary.filled_fields;
    company.filled_fields = summary.filled_fields;

    const candidateCount = densityCandidateCount(company);
    const gate = FieldContract.checkDeliverable(c, candidateCount);
    company.deliverable = gate.deliverable;
    company.blockingFields = gate.blocking_fields;
    company.blocking_fields = gate.blocking_fields;
    company.relaxedFields = gate.relaxed_fields || [];
    company.deliveryGateReasons = gate.reasons;
    company.contactReady = false;
    company.researchReady = Boolean(gate.deliverable && c.industry?.value && c.service_lines?.value && company.contactReady);

    // The reset pipeline has no LeadRanker. Never import a foreign scoring
    // model: retain ICP fit, cap any legacy quality value to the recomputed
    // contract completeness, and clear hotfix-only ranking claims if present.
    if ('lead_assessment' in company) company.lead_assessment = null;
    if ('lead_score' in company) company.lead_score = 0;
    if (Number(company.qualityScore) > 0) {
      company.qualityScore = Number(Math.min(Number(company.qualityScore), Number(summary.completenessRatio) || 0).toFixed(3));
    }
    if (c.why_it_matches?.derived_from && 'score' in c.why_it_matches.derived_from) delete c.why_it_matches.derived_from.score;
  } else {
    company.deliverable = false;
    company.contactReady = false;
    company.researchReady = false;
    company.blockingFields = [...new Set([...(company.blockingFields || []), 'business_email'])];
    company.blocking_fields = company.blockingFields;
    company.qualityScore = 0;
  }

  if (company.researchStatus === 'completed') company.researchStatus = 'partial';
  if (company.research_status === 'completed') company.research_status = 'partial';
  if (company.verificationStatus === 'verified' || company.verificationStatus == null) company.verificationStatus = 'partial';
  if (company.informationStatus === 'verified') company.informationStatus = 'partial';
  if (!company.validationStatus || company.validationStatus === 'approved') company.validationStatus = 'needs_review';
  company._fingerprint = null;
  company._fpVersion = null;
}

function normalizedKey(key) {
  return String(key || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
}
function isPlainRecord(value) {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function resetEmailClaimField(holder, key) {
  const value = holder[key];
  if (value && typeof value === 'object' && 'value' in value) holder[key] = emptyField();
  else if (/status|state/i.test(key)) holder[key] = 'not_found';
  else if (/confidence|score/i.test(key)) holder[key] = 0;
  else if (typeof value === 'boolean' || /verified|deliverable|ready/i.test(key)) holder[key] = false;
  else holder[key] = null;
}
function clearNestedEmailClaims(holder) {
  if (!holder || typeof holder !== 'object') return;
  for (const key of Object.keys(holder)) {
    const norm = normalizedKey(key);
    if (norm !== 'email' && ((norm.startsWith('email') && norm !== 'emails') || /(?:email)(?:status|confidence|quality|source|evidence|verified|ready)$/.test(norm))) {
      resetEmailClaimField(holder, key);
    }
  }
  // An email-only contact object often uses generic status/confidence keys.
  if ('email' in holder && !holder.name && !holder.fullName && !holder.title && !holder.phone && !holder.phoneNumber) {
    for (const key of ['status', 'confidence', 'source', 'source_url', 'sourceUrl', 'evidence', 'verified']) {
      if (key in holder) resetEmailClaimField(holder, key);
    }
  }
}
function hasNestedStaleClaim(holder) {
  return Object.keys(holder || {}).some(key => {
    const norm = normalizedKey(key);
    if (!((norm.startsWith('email') && norm !== 'email' && norm !== 'emails') || /(?:email)(?:status|confidence|quality|source|evidence|verified|ready)$/.test(norm))) return false;
    const value = holder[key];
    if (value && typeof value === 'object' && 'value' in value) return value.status !== 'not_found' || Boolean(value.value || value.source_url || value.evidence);
    if (/status|state/i.test(key)) return !['not_found', 'invalid', null, undefined, ''].includes(value);
    return Boolean(value);
  });
}
function scrubEmbeddedText(text, domain, options) {
  return EmailHygiene.scrubText(text, { companyDomain: domain || undefined, requireDomainMatch: true, allowPersonal: false, ...options });
}
function deepScrubAuxiliary(value, domain, options, state, key = '', root = false) {
  if (!value || typeof value !== 'object') return;
  if (state.seen.has(value)) return;
  state.seen.add(value);
  if (isMap(value)) {
    for (const [childKey, child] of [...value.entries()]) {
      if (/evidence|quote|snippet/i.test(String(childKey)) && typeof child === 'string') {
        const cleaned = scrubEmbeddedText(child, domain, options);
        if (cleaned.rejected) { value.set(childKey, cleaned.text); state.sanitized = true; state.reasons.add('embedded_rejected_email'); }
      } else deepScrubAuxiliary(child, domain, options, state, childKey);
    }
    return;
  }
  if (Array.isArray(value)) {
    const norm = normalizedKey(key);
    if (/(?:^|business|contact|work|primary)emails$/.test(norm)) {
      for (let i = value.length - 1; i >= 0; i--) {
        if (typeof value[i] === 'string') {
          const parsed = EmailHygiene.inspectEmail(value[i], { companyDomain: domain || undefined, requireDomainMatch: true, allowPersonal: false, ...options });
          if (!parsed.ok) { value.splice(i, 1); state.sanitized = true; state.reasons.add(parsed.reason); }
          else value[i] = parsed.email;
        } else deepScrubAuxiliary(value[i], domain, options, state, 'email');
      }
      return;
    }
    for (const child of value) deepScrubAuxiliary(child, domain, options, state, key);
    return;
  }
  if (!isPlainRecord(value)) return;

  for (const [childKey, child] of Object.entries(value)) {
    const norm = normalizedKey(childKey);
    if (root && (childKey === 'contract' || ['email', 'businessEmail', 'business_email', 'fieldSources', 'fieldConfidence'].includes(childKey))) continue;
    if (root && childKey === 'fieldEvidence') {
      const entries = isMap(child) ? [...child.entries()] : Object.entries(child || {});
      for (const [evidenceKey, quote] of entries) {
        if (typeof quote !== 'string') continue;
        const cleaned = scrubEmbeddedText(quote, domain, options);
        if (cleaned.rejected) {
          mapDelete(child, evidenceKey);
          state.sanitized = true;
          state.reasons.add('embedded_rejected_email');
        }
      }
      continue;
    }
    if (/(?:email|emailaddress)$/.test(norm) && norm !== 'emails') {
      const result = scrubHolder(value, childKey, domain, options);
      const stale = !result.valid && hasNestedStaleClaim(value);
      if (result.reason || stale) {
        clearNestedEmailClaims(value);
        state.sanitized = true;
        state.reasons.add(result.reason || 'stale_email_claim');
      }
      continue;
    }
    if (typeof child === 'string' && /evidence|quote|snippet|emailtext|emailbody/i.test(childKey)) {
      const cleaned = scrubEmbeddedText(child, domain, options);
      if (cleaned.rejected) { value[childKey] = cleaned.text; state.sanitized = true; state.reasons.add('embedded_rejected_email'); }
      continue;
    }
    deepScrubAuxiliary(child, domain, options, state, childKey);
  }
}

function sanitizeCompanyEmailInPlace(company, options = {}) {
  const empty = { changed: false, sanitized: false, rejectedCount: 0, reasons: [], auxiliaryReasons: [] };
  if (!company || typeof company !== 'object' || Array.isArray(company)) return empty;
  const domain = companyDomainOf(company);
  const reasons = [];
  let primarySanitized = false;
  const addReason = reason => { if (reason) reasons.push(reason); };

  if (company.contract && typeof company.contract === 'object') {
    const result = FieldContract.sanitizeContractEmail(company.contract, domain || null, options);
    if (result?.rejected) addReason(result.reason);
    if (result?.sanitized) primarySanitized = true;
  }
  for (const key of ['email', 'businessEmail', 'business_email']) {
    const result = scrubHolder(company, key, domain, options);
    addReason(result.reason);
    if (result.sanitized) primarySanitized = true;
  }

  const auxiliary = { seen: new WeakSet(), sanitized: false, reasons: new Set() };
  if (isPlainRecord(company)) deepScrubAuxiliary(company, domain, options, auxiliary, '', true);
  else {
    for (const key of ['contact', 'contacts', 'decisionMaker', 'decision_maker', 'metadata', 'leadMetadata', 'optionalMetadata']) {
      if (company[key]) deepScrubAuxiliary(company[key], domain, options, auxiliary, key);
    }
  }

  let rawPrimary = company.email || company.contract?.business_email?.value || company.businessEmail;
  if (!rawPrimary && 'business_email' in company) rawPrimary = rawEmail(company, 'business_email');
  const primaryParsed = rawPrimary ? EmailHygiene.inspectEmail(rawPrimary, {
    companyDomain: domain || undefined, requireDomainMatch: true, allowPersonal: false, ...options
  }) : { ok: false };
  if (!reasons.length && !primaryParsed.ok) {
    const mapClaims = [company.fieldSources, company.fieldEvidence, company.fieldConfidence].some(container => {
      if (!container || typeof container !== 'object') return false;
      const keys = isMap(container) ? [...container.keys()] : Object.keys(container);
      return keys.some(key => ['email', 'business_email', 'business email'].includes(String(key).toLowerCase()));
    });
    const stale = mapClaims || company.emailQuality || company.emailSourceUrl || company.emailDomainType ||
      Number(company.emailConfidenceScore) > 0 || !['not_found', 'invalid', null, undefined, ''].includes(company.emailStatus) ||
      company.deliverable === true || company.contactReady === true || company.researchReady === true ||
      (company.contract && company.verificationStatus === 'verified');
    if (stale) addReason('stale_email_claim');
  }

  const uniqueReasons = [...new Set(reasons)];
  if (uniqueReasons.length) {
    recomputeAfterRejection(company, domain, options);
    company.emailHygieneRejected = true;
    company.emailHygieneReasons = uniqueReasons;
  } else {
    if (primaryParsed.ok && company.emailHygieneRejected) {
      company.emailHygieneRejected = false;
      company.emailHygieneReasons = [];
      primarySanitized = true;
    }
    if ((options.alwaysGate && (company.contract || rawPrimary)) || 'deliverable' in company) {
      const deliverable = evaluateCompanyDeliverability(company);
      company.deliverable = deliverable;
      if (!deliverable) {
        company.contactReady = false;
        company.researchReady = false;
      }
    }
  }
  return {
    changed: uniqueReasons.length > 0,
    sanitized: uniqueReasons.length > 0 || primarySanitized || auxiliary.sanitized,
    rejectedCount: uniqueReasons.length,
    reasons: uniqueReasons,
    auxiliaryReasons: [...auxiliary.reasons]
  };
}

function sanitizeCompanyForRead(company, options = {}) {
  const clean = clonePlain(company);
  const scrub = sanitizeCompanyEmailInPlace(clean, { ...options, alwaysGate: true });
  return { ...clean, ...(options.includeDiagnostics ? { _emailHygiene: scrub } : {}) };
}

function sanitizeCompaniesForRead(companies, options = {}) {
  const out = [];
  const rejected = [];
  for (const company of Array.isArray(companies) ? companies : []) {
    const clean = clonePlain(company);
    const scrub = sanitizeCompanyEmailInPlace(clean, { ...options, alwaysGate: true });
    if (clean.emailHygieneRejected === true && !scrub.changed) {
      scrub.changed = true;
      scrub.reasons = Array.isArray(clean.emailHygieneReasons) && clean.emailHygieneReasons.length
        ? [...clean.emailHygieneReasons]
        : ['previously_rejected_email'];
      scrub.rejectedCount = scrub.reasons.length;
    }
    if (scrub.changed) {
      rejected.push({ company: clean, scrub });
      if (options.withholdRejected !== false) continue;
    }
    out.push(clean);
  }
  return { companies: out, rejected };
}

function scrubCompanyForWrite(company, options = {}) {
  const clean = clonePlain(company);
  const scrub = sanitizeCompanyEmailInPlace(clean, { ...options, alwaysGate: true });
  return { company: clean, scrub };
}

function evaluateCompanyDeliverability(company) {
  if (!company || typeof company !== 'object') return false;
  const domain = companyDomainOf(company);
  const raw = company.email || company.contract?.business_email?.value || company.businessEmail || company.business_email;
  if (!EmailHygiene.isValidEmail(raw, { companyDomain: domain || undefined, requireDomainMatch: true, allowPersonal: false })) return false;
  const c = company.contract;
  if (!c || typeof c !== 'object' || !c.business_email) return false;
  return FieldContract.checkDeliverable(c, densityCandidateCount(company)).deliverable;
}

function sanitizeLeadForRead(lead, options = {}) {
  const clean = clonePlain(lead) || {};
  const originalCompanies = Array.isArray(clean.companies) ? clean.companies : [];
  const result = sanitizeCompaniesForRead(originalCompanies, options);
  clean.companies = result.companies;
  // Historical leads may predate contract/email fields. Do not retroactively
  // erase truthful non-email records; subtract only records withheld here or
  // explicitly marked undeliverable/rejected by a real contract gate.
  const recomputedDelivered = result.companies.filter(company =>
    company.deliverable !== false && company.validationStatus !== 'rejected'
  ).length;
  if (options.recomputeCounts !== false && (result.rejected.length || recomputedDelivered !== clean.companiesDelivered)) {
    clean.companiesDelivered = recomputedDelivered;
    const requested = Number(clean.companiesRequested) || 0;
    if (!['pending', 'processing', 'failed', 'expired'].includes(clean.deliveryStatus)) {
      clean.deliveryStatus = clean.companiesDelivered === 0 ? 'no_results' : requested > 0 && clean.companiesDelivered >= requested ? 'completed' : 'partial';
    }
    clean.emailHygieneWithheld = result.rejected.length;
    clean.blockers = { ...(clean.blockers || {}), email_hygiene: (Number(clean.blockers?.email_hygiene) || 0) + result.rejected.length };
    const additions = result.rejected.map(({ company, scrub }) => ({
      candidate_id: company.candidateId || company.candidate_id || null,
      company_name: company.companyName || company.company_name || null,
      domain: companyDomainOf(company) || null,
      blocking_fields: company.blockingFields || ['business_email'],
      reasons: scrub.reasons.map(reason => `email_hygiene:${reason}`),
      backfill_attempted: false
    }));
    clean.rejectionLedger = [...(clean.rejectionLedger || []), ...additions].slice(0, 50);
  }
  return clean;
}

module.exports = {
  clonePlain,
  companyDomainOf,
  sanitizeCompanyEmailInPlace,
  sanitizeCompanyForRead,
  sanitizeCompaniesForRead,
  scrubCompanyForWrite,
  evaluateCompanyDeliverability,
  sanitizeLeadForRead
};
