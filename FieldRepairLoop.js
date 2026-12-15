// FieldRepairLoop.js
// v5 — Targeted single-field repair against the v5.1 contract.
//   Repairs service_lines / key_clients / decision_maker_profile_url
//   Removed dead entries for employee_count_range and decision_maker_linkedin
//   Max 2 credits per candidate, 25 total. Discards on failure, never pads.
'use strict';

const FieldContract = require('./FieldContract');

const MAX_REPAIR_CREDITS_PER_CANDIDATE = 2;
const MAX_TOTAL_REPAIR_CREDITS = 25;

const REPAIRABLE_FIELDS = [
  'industry', 'city', 'country', 'service_lines', 'key_clients',
  'business_email', 'phone_number', 'decision_maker_profile_url'
];
const LeadGenPolicy = require('./LeadGenPolicy');
const { extractLocationEvidence, isRelevantResult, phrasePresent, excerptAround } = require('./EvidenceExtractor');

const REPAIR_QUERIES = {
  industry: (name, domain) => `"${name}" ${domain} services sector`,
  city: (name, domain) => `"${name}" ${domain} address office location`,
  country: (name, domain) => `"${name}" ${domain} address headquarters`,
  service_lines: (name, domain) => `site:${domain} services capabilities solutions`,
  key_clients: (name, domain) => `site:${domain} clients case studies portfolio`,
  business_email: (name, domain) => `site:${domain} contact email "@${domain}"`,
  phone_number: (name, domain) => `site:${domain} contact phone tel`,
  decision_maker_profile_url: (name, domain, dmName) => dmName
    ? `"${dmName}" "${name}" profile team linkedin`
    : `site:${domain} team leadership about`
};

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; }
}
function onDomain(url, companyDomain) {
  const h = hostOf(url);
  const cd = String(companyDomain || '').toLowerCase().replace(/^www\./, '');
  return Boolean(h && cd && (h === cd || h.endsWith(`.${cd}`)));
}

class FieldRepairLoop {
  static async repair(profiles, budget, dossiers, candidateCount = 30, options = {}) {
    const target = LeadGenPolicy.targetFor(options.target || 10);
    const needed = Math.max(0, target - (options.alreadyDeliverable || 0));
    if (!needed) return [];
    const dossierMap = new Map(dossiers.map(d => [d.candidate_id, d]));
    // A two-credit allowance can never repair three missing fields. Semantic
    // fields with no deterministic extractor are also excluded up front.
    const nearMisses = profiles.filter(p => {
      if (p.deliverable || !Array.isArray(p.blocking_fields)) return false;
      if (p.blocking_fields.length < 1 || p.blocking_fields.length > MAX_REPAIR_CREDITS_PER_CANDIDATE) return false;
      if (!p.blocking_fields.every(f => REPAIRABLE_FIELDS.includes(f))) return false;
      if (p.deterministic_fit?.hard_mismatch_reasons?.length) return false;
      return dossierMap.has(p.candidate_id);
    }).sort((a, b) => {
      const af = dossierMap.get(a.candidate_id)?.deterministic_fit?.score || 0;
      const bf = dossierMap.get(b.candidate_id)?.deterministic_fit?.score || 0;
      return bf - af || a.blocking_fields.length - b.blocking_fields.length || (b.filled_fields || 0) - (a.filled_fields || 0);
    });
    if (!nearMisses.length) return [];

    const repaired = [];
    let totalRepairCredits = 0;
    const fieldAttempts = {}, fieldSuccesses = {};
    for (const profile of nearMisses) {
      if (repaired.length >= needed || totalRepairCredits >= MAX_TOTAL_REPAIR_CREDITS) break;
      const costToFeasible = profile.blocking_fields.length;
      if (totalRepairCredits + costToFeasible > MAX_TOTAL_REPAIR_CREDITS) continue;
      if (!budget.canAfford(costToFeasible, 'field_repair')) continue;
      const dossier = dossierMap.get(profile.candidate_id);
      const name = profile.company_name || dossier.company_name;
      const domain = profile.domain || dossier.domain;
      const dmName = profile.contract?.decision_maker_name?.value || '';
      let candidateCredits = 0;
      for (const missingField of [...profile.blocking_fields]) {
        if (candidateCredits >= MAX_REPAIR_CREDITS_PER_CANDIDATE || repaired.length >= needed) break;
        if (!budget.canAfford(1, 'field_repair')) break;
        const query = REPAIR_QUERIES[missingField](name, domain, dmName);
        const resp = await budget.runSearch({ query, phase: 'field_repair', maxResults: 5 });
        if (!resp.ok) continue;
        if (!resp.cached) { candidateCredits++; totalRepairCredits++; }
        fieldAttempts[missingField] = (fieldAttempts[missingField] || 0) + 1;
        const relevant = (resp.results || []).filter(r => isRelevantResult(r, { company_name: name, domain }));
        const extracted = options.icp && ['industry', 'city', 'country'].includes(missingField)
          ? extractIdentityRepair(missingField, relevant, options.icp)
          : FieldRepairLoop.extractFieldValue(missingField, relevant, domain, profile.contract);
        if (!FieldContract.hasValue(extracted?.value) || !extracted.source_url) continue;
        profile.contract[missingField] = FieldContract.makeField(extracted.value, extracted.status || 'verified', extracted.source_url, extracted.confidence || 0.75, extracted.derived_from || null);
        if (missingField === 'decision_maker_profile_url') profile.contract.decision_maker_proof_tier = FieldContract.deriveProofTier(profile.contract.decision_maker_profile_url);
        fieldSuccesses[missingField] = (fieldSuccesses[missingField] || 0) + 1;
      }
      const gate = FieldContract.checkDeliverable(profile.contract, candidateCount);
      Object.assign(profile, {
        deliverable: gate.deliverable, blocking_fields: gate.blocking_fields,
        relaxed_fields: gate.relaxed_fields || [], filled_fields: gate.filled_fields,
        density_tier: gate.density_tier, contract_summary: FieldContract.summarizeCompany(profile.contract)
      });
      if (gate.deliverable) repaired.push(profile);
    }
    return repaired;
  }

  /**
   * Conservative regex extraction. Returns null when uncertain — a discarded
   * candidate is better than a fabricated field.
   */
  static extractFieldValue(fieldName, results, companyDomain, contract) {
    if (!results.length) return null;
    const blob = results.map(r => [r.title, r.content, r.url].filter(Boolean).join('\n')).join('\n\n');

    switch (fieldName) {
      case 'service_lines': {
        const src = results.find(r => onDomain(r.url, companyDomain) &&
          /service|what-we-do|capabilities|solutions/i.test(String(r.url)))
          || results.find(r => onDomain(r.url, companyDomain));
        if (!src) return null;

        const text = String(src.content || '');
        const listMatch = text.match(
          /(?:services|what we do|capabilities|we offer|our services)\s*[:\-]?\s*([A-Za-z0-9 ,&/+\-]{15,250})/i
        );
        let candidates = [];
        if (listMatch) {
          candidates = listMatch[1].split(/[,;|]/);
        } else {
          return null;
        }

        const normalized = FieldContract.normalizeServiceLines(candidates);
        if (normalized.length < 2) return null;
        return { value: normalized, status: 'verified', source_url: src.url, confidence: 0.7 };
      }

      case 'key_clients': {
        const src = results.find(r => onDomain(r.url, companyDomain) &&
          /client|work|case-stud|portfolio|customer/i.test(String(r.url)))
          || results.find(r => onDomain(r.url, companyDomain));
        if (!src) return null;

        const text = String(src.content || '');
        const listMatch = text.match(
          /(?:trusted by|our clients|clients include|worked with|brands we|stockists|stocked by)\s*[:\-]?\s*([A-Za-z0-9 ,&'.\-]{10,250})/i
        );
        if (!listMatch) return null;

        const parts = listMatch[1].split(/[,;|]/);
        const normalized = FieldContract.normalizeKeyClients(parts);
        if (normalized.length < 1) return null;
        return { value: normalized, status: 'verified', source_url: src.url, confidence: 0.65 };
      }

      case 'business_email': {
        const emails = (blob.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [])
          .map(e => e.toLowerCase().trim())
          .filter(e => {
            const d = e.split('@')[1];
            return companyDomain && (d === companyDomain || d.endsWith(`.${companyDomain}`));
          })
          .filter(e => !/\.(png|jpg|jpeg|gif|svg|webp|css|js)$/i.test(e));
        if (!emails.length) return null;

        const named = emails.filter(e => FieldContract.classifyEmail(e) === 'named_verified');
        const chosen = named[0] || emails[0];
        const src = results.find(r => String(r.content || '').toLowerCase().includes(chosen))
          || results.find(r => onDomain(r.url, companyDomain));
        if (!src) return null;

        return {
          value: chosen,
          status: FieldContract.classifyEmail(chosen),
          source_url: src.url,
          confidence: named.length ? 0.7 : 0.6
        };
      }

      case 'phone_number': {
        for (const r of results) {
          const text = [r.title, r.content].filter(Boolean).join('\n');
          const m = text.match(/(?:tel|phone|call)\s*:?\s*(\+?[\d][\d\s().-]{7,18}\d)/i);
          if (m) {
            const raw = m[1].trim();
            const digits = raw.replace(/\D/g, '');
            if (digits.length >= 8 && digits.length <= 15 && !/^(19|20)\d{2}$/.test(digits)) {
              return { value: raw, status: 'verified', source_url: r.url, confidence: 0.7 };
            }
          }
        }
        return null;
      }

      case 'decision_maker_profile_url': {
        for (const r of results) {
          const url = String(r.url || '');
          if (/^https?:\/\/([a-z]{2,3}\.)?linkedin\.com\/in\//i.test(url)) {
            const dmName = String(contract?.decision_maker_name?.value || '');
            const companyName = String(contract?.company_name?.value || '');
            const blob = `${r.title || ''} ${r.content || ''}`;
            if (!dmName || !isRelevantResult(r, { company_name: companyName, domain: companyDomain }) || !phrasePresent(blob, dmName)) continue;
            const tier = FieldContract.classifyProfileProof(url, companyDomain);
            if (tier) {
              return {
                value: url, status: 'verified', source_url: url, confidence: 0.85,
                derived_from: { proof_tier: tier }
              };
            }
          }
        }
        if (FieldContract.hasValue(contract?.decision_maker_name?.value)) {
          const teamPage = results.find(r => onDomain(r.url, companyDomain) &&
            /team|about|leadership|people|who-we-are/i.test(String(r.url)));
          if (teamPage) {
            return {
              value: teamPage.url, status: 'verified', source_url: teamPage.url,
              confidence: 0.8, derived_from: { proof_tier: 'company_team_page' }
            };
          }
        }
        return null;
      }

      case 'city': {
        for (const r of results) {
          const m = String(r.content || '').match(
            /(?:address|located in|based in|headquartered in|office in)\s*:?\s*([A-Z][a-zA-Z\s]{2,30}),\s*[A-Z]{2}/i
          );
          if (m) return { value: m[1].trim(), status: 'verified', source_url: r.url, confidence: 0.7 };
        }
        return null;
      }

      case 'country': {
        for (const r of results) {
          const m = String(r.content || '').match(
            /(?:address|located in|based in|headquartered in)\s*:?\s*[A-Z][a-zA-Z\s]{2,30},\s*([A-Z][a-zA-Z\s]{2,30})\b/i
          );
          if (m) return { value: m[1].trim(), status: 'verified', source_url: r.url, confidence: 0.7 };
        }
        return null;
      }

      case 'industry': {
        for (const r of results) {
          const m = String(r.content || '').match(
            /(?:industry|sector|specializes? in|focus(?:es)? on)\s*:?\s*([A-Za-z][\w\s&,/-]{3,50})/i
          );
          if (m) return { value: m[1].trim().slice(0, 80), status: 'verified', source_url: r.url, confidence: 0.7 };
        }
        return null;
      }

      // Semantic extraction — ContactRescue owns these. Null keeps it honest.
      case 'company_name':
      case 'decision_maker_name':
      case 'decision_maker_title':
      case 'growth_signal':
      default:
        return null;
    }
  }
}

function extractIdentityRepair(fieldName, results, icp) {
  for (const result of results) {
    const text = `${result.title || ''}\n${result.content || ''}`;
    if (fieldName === 'industry') {
      const labels = [...(icp.firmographics?.industries?.sub_industries || []), icp.firmographics?.industries?.primary].filter(Boolean);
      const label = labels.find(l => phrasePresent(text, l));
      if (label) return { value: label, source_url: result.url, confidence: 0.9 };
    } else {
      const loc = extractLocationEvidence(text, result.url);
      const value = loc[fieldName];
      if (!value) continue;
      const required = icp.firmographics?.locations?.must_have || [];
      const corroborated = required.some(r => fieldName === 'city'
        ? (!r.city || phrasePresent(value, r.city)) && (!r.country || phrasePresent(text, r.country))
        : (!r.country || phrasePresent(value, r.country)));
      if (corroborated) return { value, source_url: result.url, confidence: loc.confidence || 0.85 };
    }
  }
  return null;
}

module.exports = FieldRepairLoop;
