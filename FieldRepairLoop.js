// FieldRepairLoop.js
// v5 — Targeted single-field repair against the v5.1 contract.
//   Repairs service_lines / key_clients / decision_maker_profile_url
//   Removed dead entries for employee_count_range and decision_maker_linkedin
//   Max 2 credits per candidate, 25 total. Discards on failure, never pads.
'use strict';

const FieldContract = require('./FieldContract');
const EmailHygiene = require('./EmailHygiene');
const ContactRescue = require('./ContactRescue');

const MAX_REPAIR_CREDITS_PER_CANDIDATE = 2;
const MAX_TOTAL_REPAIR_CREDITS = 25;

const REPAIRABLE_FIELDS = [
  'company_name', 'industry', 'city', 'country',
  'service_lines', 'key_clients', 'growth_signal',
  'business_email', 'phone_number',
  'decision_maker_name', 'decision_maker_title', 'decision_maker_profile_url'
];

const REPAIR_QUERIES = {
  company_name: (name, domain) => `${domain} official company name about`,
  industry: (name, domain) => `"${name}" ${domain} industry services sector`,
  city: (name, domain) => `"${name}" ${domain} address office location city`,
  country: (name, domain) => `"${name}" ${domain} address office location country`,
  service_lines: (name, domain) => `site:${domain} services what we do capabilities`,
  key_clients: (name, domain) => `site:${domain} clients case studies work portfolio`,
  growth_signal: (name, domain) => `"${name}" hiring careers new office launched funding`,
  business_email: (name, domain) => EmailHygiene.companyEmailSearchQuery(domain),
  phone_number: (name, domain) => `"${name}" ${domain} phone tel contact number`,
  decision_maker_name: (name) => `"${name}" founder CEO managing director owner`,
  decision_maker_title: (name, domain, dmName) => dmName
    ? `"${dmName}" "${name}" title role position`
    : `site:${domain} team leadership founder`,
  decision_maker_profile_url: (name, domain, dmName) => dmName
    ? `"${dmName}" "${name}" linkedin profile`
    : `site:${domain} team leadership "about us"`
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
  /**
   * Repair profiles missing 1-3 sourced fields.
   * Mutates profile.contract in place, re-gates, returns those now deliverable.
   * candidateCount MUST be passed so the re-gate uses the same density tier
   * as ProfileBuilder — otherwise thin-market repairs get judged as dense.
   */
  static async repair(profiles, budget, dossiers, candidateCount = 30) {
    const nearMisses = profiles.filter(p =>
      !p.deliverable &&
      Array.isArray(p.blocking_fields) &&
      p.blocking_fields.length >= 1 &&
      p.blocking_fields.length <= 3 &&
      p.blocking_fields.every(f => REPAIRABLE_FIELDS.includes(f))
    );

    if (nearMisses.length === 0) {
      console.log('[FieldRepairLoop] No repairable near-misses');
      return [];
    }

    console.log('[FieldRepairLoop] Starting repair', {
      nearMisses: nearMisses.length,
      candidateCount,
      budgetRemaining: budget.remaining(),
      maxTotalCredits: MAX_TOTAL_REPAIR_CREDITS
    });

    const dossierMap = new Map(dossiers.map(d => [d.candidate_id, d]));
    const repaired = [];
    let totalRepairCredits = 0;
    const fieldAttempts = {};
    const fieldSuccesses = {};

    for (const profile of nearMisses) {
      if (totalRepairCredits >= MAX_TOTAL_REPAIR_CREDITS) break;
      if (!budget.canAfford(1)) break;

      const dossier = dossierMap.get(profile.candidate_id);
      if (!dossier) continue;

      const name = profile.company_name || dossier.company_name;
      const domain = profile.domain || dossier.domain;
      const dmName = profile.contract?.decision_maker_name?.value || '';

      let candidateCredits = 0;

      for (const missingField of [...profile.blocking_fields]) {
        // ContactRescue owns the one-per-company email attempt, including for
        // reserves. Do not purchase a second variant of the same recovery.
        if (missingField === 'business_email' && profile.email_recovery_attempted) continue;
        if (missingField === 'business_email' && typeof budget.claimCompanyEmailRecovery === 'function' &&
            !budget.claimCompanyEmailRecovery(profile.domain || dossier.domain)) {
          profile.email_recovery_attempted = true;
          profile.email_recovery_status = 'not_retried';
          continue;
        }
        if (candidateCredits >= MAX_REPAIR_CREDITS_PER_CANDIDATE) break;
        if (totalRepairCredits >= MAX_TOTAL_REPAIR_CREDITS) break;
        if (!budget.canAfford(1)) break;

        const queryFn = REPAIR_QUERIES[missingField];
        if (!queryFn) continue;

        const query = queryFn(name, domain, dmName);
        if (!query) continue;
        if (missingField === 'business_email') profile.email_recovery_attempted = true;
        const resp = await budget.runSearch({
          query, phase: 'field_repair', maxResults: missingField === 'business_email' ? 8 : 5,
          ...(missingField === 'business_email' ? { includeDomains: [EmailHygiene.normalizeDomain(domain)], useCache: true } : {})
        });
        if (resp.refused || !resp.ok) {
          if (missingField === 'business_email') profile.email_recovery_status = resp.refused ? 'budget_refused' : 'not_found';
          continue;
        }

        if (!resp.cached) { candidateCredits++; totalRepairCredits++; }
        fieldAttempts[missingField] = (fieldAttempts[missingField] || 0) + 1;

        const extracted = FieldRepairLoop.extractFieldValue(
          missingField, resp.results || [], domain, profile.contract
        );

        if (extracted && FieldContract.hasValue(extracted.value) && extracted.source_url) {
          profile.contract[missingField] = FieldContract.makeField(
            extracted.value,
            extracted.status || 'verified',
            extracted.source_url,
            extracted.confidence || 0.7,
            extracted.derived_from || null,
            extracted.evidence || null
          );

          if (missingField === 'business_email') {
            profile.email_recovery_status = 'recovered';
            FieldContract.sanitizeContractEmail(profile.contract, domain);
          }

          if (missingField === 'decision_maker_title') {
            profile.contract.decision_maker_seniority =
              FieldContract.deriveSeniority(profile.contract.decision_maker_title);
          }
          if (missingField === 'decision_maker_profile_url') {
            profile.contract.decision_maker_proof_tier =
              FieldContract.deriveProofTier(profile.contract.decision_maker_profile_url);
          }

          fieldSuccesses[missingField] = (fieldSuccesses[missingField] || 0) + 1;
          console.log('[FieldRepairLoop] Field repaired', {
            company: name,
            field: missingField,
            value: JSON.stringify(extracted.value).slice(0, 80)
          });
        }
      }

      FieldContract.sanitizeContractEmail(profile.contract, domain);
      const derivedEnrichment = FieldContract.deriveEnrichment(profile.contract);
      for (const [key, value] of Object.entries(derivedEnrichment)) {
        if (profile.contract.enrichment && key in profile.contract.enrichment) {
          profile.contract.enrichment[key] = FieldContract.derived(value, { method: 'computed_from_repaired_contract' });
        }
      }
      const gate = FieldContract.checkDeliverable(profile.contract, candidateCount);
      profile.deliverable = gate.deliverable;
      profile.blocking_fields = gate.blocking_fields;
      profile.relaxed_fields = gate.relaxed_fields || [];
      profile.filled_fields = gate.filled_fields;
      profile.density_tier = gate.density_tier;
      profile.contract_summary = FieldContract.summarizeCompany(profile.contract);

      if (gate.deliverable) {
        repaired.push(profile);
        console.log('[FieldRepairLoop] Profile now deliverable', { company: name });
      }
    }

    console.log('[FieldRepairLoop] Repair complete', {
      attempted: nearMisses.length,
      repaired: repaired.length,
      creditsUsed: totalRepairCredits,
      fieldAttempts,
      fieldSuccesses
    });

    return repaired;
  }

  /**
   * Conservative regex extraction. Returns null when uncertain — a discarded
   * candidate is better than a fabricated field.
   */
  static extractFieldValue(fieldName, results, companyDomain, contract) {
    if (!results.length) return null;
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
          candidates = listMatch[1].split(/[,;|]| and /);
        } else {
          candidates = text.match(
            /\b(?:SEO|PPC|Paid Media|Brand(?:ing| Strategy)|Web (?:Design|Development)|Content Marketing|Social Media|Email Marketing|Graphic Design|Copywriting|UX|UI|E-?commerce|Motion|Video Production|Photography|Public Relations|Media Buying|Strategy|Consulting)\b/gi
          ) || [];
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

        const parts = listMatch[1].split(/[,;|]| and /);
        const normalized = FieldContract.normalizeKeyClients(parts);
        if (normalized.length < 1) return null;
        return { value: normalized, status: 'verified', source_url: src.url, confidence: 0.65 };
      }

      case 'business_email': {
        const named = [], roles = [];
        for (const src of results) {
          if (!ContactRescue._private.isOfficialSource(src.url, companyDomain)) continue;
          const text = [src.title, src.content, src.raw_content].filter(Boolean).join('\n');
          for (const raw of EmailHygiene.extractEmailCandidates(text)) {
            const parsed = EmailHygiene.parseEmailCandidate(raw, { companyDomain, requireDomainMatch: true, allowPersonal: false });
            if (!parsed.ok) continue;
            const evidence = ContactRescue._private.excerptForEmail(text, parsed.email, companyDomain);
            if (!evidence) continue;
            const candidate = {
              value: parsed.email,
              status: parsed.kind === 'role_based' ? 'role_based' : 'named_verified',
              source_url: src.url,
              confidence: parsed.kind === 'role_based' ? 0.88 : 0.95,
              evidence
            };
            const bucket = parsed.kind === 'role_based' ? roles : named;
            if (!bucket.some(item => item.value === candidate.value)) bucket.push(candidate);
          }
        }
        return named[0] || roles[0] || null;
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

module.exports = FieldRepairLoop;
