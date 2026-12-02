// FieldRepairLoop.js
// v4 — Targeted single-field repair for profiles at 22-23/24.
// Max 2 credits per candidate. Max 25 total. Discards on failure.
'use strict';

const FieldContract = require('./FieldContract');

const MAX_REPAIR_CREDITS_PER_CANDIDATE = 2;
const MAX_TOTAL_REPAIR_CREDITS = 25;

// Map each sourced field to its most effective repair query template.
const REPAIR_QUERIES = {
  company_name: (name, domain) => `"${domain}" company name official site`,
  industry: (name, domain) => `"${name}" ${domain} industry services about`,
  city: (name, domain) => `"${name}" ${domain} address location city headquarters`,
  country: (name, domain) => `"${name}" ${domain} address location country`,
  employee_count_range: (name) => `"${name}" employees team size "employees" site:linkedin.com OR "${name}" number of employees`,
  growth_signal: (name, domain) => `"${name}" hiring OR funding OR "new office" OR launched OR "new client" site:${domain} OR "${name}" news`,
  business_email: (name, domain) => `"${name}" ${domain} email contact "@${domain}"`,
  phone_number: (name, domain) => `"${name}" ${domain} phone tel contact "+`,
  decision_maker_name: (name) => `"${name}" CEO OR founder OR "managing director" OR owner site:linkedin.com/in`,
  decision_maker_title: (name, dmName) => `"${dmName}" "${name}" title role position`,
  decision_maker_linkedin: (name, dmName) => `"${dmName}" "${name}" site:linkedin.com/in`
};

class FieldRepairLoop {
  /**
   * Attempt to repair profiles that are close to 24/24 but missing 1-2 sourced fields.
   * @param {Array} profiles - assembled profile objects with .contract and .blocking_fields
   * @param {object} budget - SearchBudget instance
   * @param {Array} dossiers - original research dossiers for re-extraction context
   * @returns {Array} repaired profiles (only those that now pass the gate)
   */
  static async repair(profiles, budget, dossiers) {
    const nearMisses = profiles.filter(p =>
      !p.deliverable &&
      p.blocking_fields &&
      p.blocking_fields.length >= 1 &&
      p.blocking_fields.length <= 3 &&
      p.blocking_fields.every(f => FieldContract.SOURCED_FIELDS.includes(f))
    );

    if (nearMisses.length === 0) {
      console.log('[FieldRepairLoop] No near-misses to repair');
      return [];
    }

    console.log('[FieldRepairLoop] Starting repair', {
      nearMisses: nearMisses.length,
      budgetRemaining: budget.remaining(),
      maxTotalCredits: MAX_TOTAL_REPAIR_CREDITS
    });

    const dossierMap = new Map(dossiers.map(d => [d.candidate_id, d]));
    const repaired = [];
    let totalRepairCredits = 0;

    for (const profile of nearMisses) {
      if (totalRepairCredits >= MAX_TOTAL_REPAIR_CREDITS) {
        console.log('[FieldRepairLoop] Total repair credit cap reached');
        break;
      }
      if (!budget.canAfford(1)) {
        console.log('[FieldRepairLoop] Budget exhausted during repair');
        break;
      }

      const dossier = dossierMap.get(profile.candidate_id);
      if (!dossier) continue;

      const name = profile.company_name || dossier.company_name;
      const domain = profile.domain || dossier.domain;
      const dmName = profile.contract?.decision_maker_name?.value || '';

      let candidateRepaired = false;
      let candidateCredits = 0;

      for (const missingField of profile.blocking_fields) {
        if (candidateCredits >= MAX_REPAIR_CREDITS_PER_CANDIDATE) break;
        if (totalRepairCredits >= MAX_TOTAL_REPAIR_CREDITS) break;
        if (!budget.canAfford(1)) break;

        const queryFn = REPAIR_QUERIES[missingField];
        if (!queryFn) continue;

        const query = queryFn(name, domain, dmName);

        const resp = await budget.runSearch({
          query,
          phase: 'field_repair',
          maxResults: 5
        });

        if (resp.refused || !resp.ok) continue;
        candidateCredits++;
        totalRepairCredits++;

        // Extract the specific field value from results
        const extracted = FieldRepairLoop.extractFieldValue(missingField, resp.results, domain);

        if (extracted && extracted.value && extracted.source_url) {
          // Patch the contract in place
          profile.contract[missingField] = FieldContract.makeField(
            extracted.value,
            extracted.status || 'verified',
            extracted.source_url,
            extracted.confidence || 0.7
          );

          console.log('[FieldRepairLoop] Field repaired', {
            company: name,
            field: missingField,
            value: String(extracted.value).slice(0, 60)
          });
        }
      }

      // Re-gate after repairs
      const gate = FieldContract.checkDeliverable(profile.contract);
      profile.deliverable = gate.deliverable;
      profile.blocking_fields = gate.blocking_fields;
      profile.filled_fields = gate.filled_fields;
      profile.contract_summary = FieldContract.summarizeCompany(profile.contract);

      if (gate.deliverable) {
        repaired.push(profile);
        console.log('[FieldRepairLoop] Profile now deliverable', { company: name });
      }
    }

    console.log('[FieldRepairLoop] Repair complete', {
      attempted: nearMisses.length,
      repaired: repaired.length,
      creditsUsed: totalRepairCredits
    });

    return repaired;
  }

  /**
   * Extract a specific field value from search results.
   * Simple regex/heuristic extraction — no AI call to save credits.
   */
  static extractFieldValue(fieldName, results, companyDomain) {
    const blob = results.map(r => [r.title, r.content, r.url].filter(Boolean).join('\n')).join('\n\n');
    const firstUrl = results[0]?.url || null;

    switch (fieldName) {
      case 'business_email': {
        const emails = (blob.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [])
          .map(e => e.toLowerCase().trim())
          .filter(e => {
            const domain = e.split('@')[1];
            return companyDomain && (domain === companyDomain || domain.endsWith(`.${companyDomain}`));
          })
          .filter(e => !['info', 'support', 'contact', 'hello', 'admin'].includes(e.split('@')[0]));
        if (emails.length > 0) {
          return { value: emails[0], status: 'named_verified', source_url: firstUrl, confidence: 0.7 };
        }
        // Fall back to role-based on-domain
        const roleEmails = (blob.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [])
          .map(e => e.toLowerCase().trim())
          .filter(e => {
            const domain = e.split('@')[1];
            return companyDomain && (domain === companyDomain || domain.endsWith(`.${companyDomain}`));
          });
        if (roleEmails.length > 0) {
          return { value: roleEmails[0], status: 'role_based', source_url: firstUrl, confidence: 0.6 };
        }
        return null;
      }

      case 'phone_number': {
        const phones = blob.match(/(?:tel|phone|call)\s*:?\s*(\+?[\d][\d\s().-]{7,18}\d)/gi) || [];
        if (phones.length > 0) {
          const raw = phones[0].replace(/^(?:tel|phone|call)\s*:?\s*/i, '').trim();
          const digits = raw.replace(/\D/g, '');
          if (digits.length >= 8 && digits.length <= 15) {
            return { value: raw, status: 'verified', source_url: firstUrl, confidence: 0.7 };
          }
        }
        return null;
      }

      case 'employee_count_range': {
        const rangeMatch = blob.match(/(\d{1,4})\s*[-–—]\s*(\d{1,4})\s*(employees?|staff|people|team members?)/i);
        if (rangeMatch) {
          return { value: `${rangeMatch[1]}-${rangeMatch[2]}`, status: 'range_only', source_url: firstUrl, confidence: 0.7 };
        }
        const plusMatch = blob.match(/(\d{1,4})\+\s*(employees?|staff|people|team members?)/i);
        if (plusMatch) {
          return { value: `${plusMatch[1]}+`, status: 'range_only', source_url: firstUrl, confidence: 0.6 };
        }
        return null;
      }

      case 'city': {
        // Look for address patterns
        const cityMatch = blob.match(/(?:address|located in|based in|headquartered in|office in)\s*:?\s*([A-Z][a-zA-Z\s]{2,30}),\s*[A-Z]{2}/i);
        if (cityMatch) {
          return { value: cityMatch[1].trim(), status: 'verified', source_url: firstUrl, confidence: 0.7 };
        }
        return null;
      }

      case 'country': {
        const countryMatch = blob.match(/(?:address|located in|based in|headquartered in)\s*:?\s*[A-Z][a-zA-Z\s]{2,30},\s*([A-Z][a-zA-Z\s]{2,30})\b/i);
        if (countryMatch) {
          return { value: countryMatch[1].trim(), status: 'verified', source_url: firstUrl, confidence: 0.7 };
        }
        return null;
      }

      case 'industry': {
        const industryMatch = blob.match(/(?:industry|sector|specializes? in|focus(?:es)? on)\s*:?\s*([A-Za-z][\w\s&,/-]{3,50})/i);
        if (industryMatch) {
          return { value: industryMatch[1].trim().slice(0, 80), status: 'verified', source_url: firstUrl, confidence: 0.7 };
        }
        return null;
      }

      case 'decision_maker_name':
      case 'decision_maker_title':
      case 'decision_maker_linkedin': {
        // These need AI extraction — too complex for regex. Skip to save credits.
        // ContactRescue should have caught these; if not, they stay blocked.
        return null;
      }

      default:
        return null;
    }
  }
}

module.exports = FieldRepairLoop;
