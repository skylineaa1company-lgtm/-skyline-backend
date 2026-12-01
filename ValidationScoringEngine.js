// ValidationScoringEngine.js
// Layer 9 of the Intelligence Pipeline: validation + backfill loop.
// Guarantees: only contract-complete companies are delivered;
// reserves are promoted to reach 10 whenever possible.
// ✅ v2: FieldContract gate + ContactRescue.promoteReserve backfill.

'use strict';

const dns = require('node:dns/promises');
const FieldContract = require('./FieldContract');
const ContactRescue = require('./ContactRescue');

const TARGET_COMPANIES = 10;
const REQUEST_TIMEOUT_MS = 10000;

function isValidUrl(value) {
  if (!value || typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol);
  } catch {
    return false;
  }
}

function isValidEmail(value) {
  if (!value || typeof value !== 'string') return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

async function fetchWithTimeout(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { method: 'GET', redirect: 'follow', signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

async function checkWebsite(website) {
  if (!isValidUrl(website)) {
    return { valid: false, status: 'invalid_url' };
  }
  try {
    const response = await fetchWithTimeout(website);
    return { valid: response.ok, status: response.ok ? 'reachable' : 'http_error', http_status: response.status };
  } catch {
    return { valid: false, status: 'unreachable' };
  }
}

async function checkEmailDomain(email) {
  if (!isValidEmail(email)) {
    return { valid: false, status: 'invalid_format', mx_records: 0 };
  }
  const domain = email.split('@')[1];
  try {
    const mxRecords = await dns.resolveMx(domain);
    return {
      valid: mxRecords.length > 0,
      status: mxRecords.length > 0 ? 'domain_valid' : 'no_mx_records',
      mx_records: mxRecords.length
    };
  } catch {
    return { valid: false, status: 'domain_lookup_failed', mx_records: 0 };
  }
}

/**
 * Validates one contract profile. Returns a validation record.
 * A profile is approved only when:
 *  - all hard-required contract fields are verified (gate),
 *  - the website is live,
 *  - at least one direct contact exists (email OR phone),
 *  - email (if present) has valid MX.
 */
async function validateProfile(profile) {
  const contract = profile.contract || {};
  const gate = FieldContract.checkDeliverable(contract);

  const website = contract.official_website?.value;
  const email = contract.business_email?.value;
  const phone = contract.phone_number?.value;

  const hasRealEmail = isValidEmail(email);
  const hasRealPhone =
    typeof phone === 'string' &&
    phone !== FieldContract.NOT_PUBLICLY_AVAILABLE &&
    phone.replace(/\D/g, '').length >= 7;

  const websiteCheck = await checkWebsite(website);
  const emailCheck = hasRealEmail
    ? await checkEmailDomain(email)
    : { valid: false, status: 'not_available', mx_records: 0 };

  const reasons = [];

  if (!gate.deliverable) {
    reasons.push(`missing_hard_fields: ${gate.missingHardFields.join(', ')}`);
  }
  if (!websiteCheck.valid) reasons.push('website_unreachable');
  if (!hasRealEmail && !hasRealPhone) reasons.push('no_direct_contact');
  if (hasRealEmail && !emailCheck.valid) reasons.push('email_domain_invalid');

  const approved = reasons.length === 0;

  // Quality score: contract completeness + live checks.
  const summary = profile.contract_summary || { completenessRatio: 0 };
  let qualityScore = summary.completenessRatio * 0.5;
  if (websiteCheck.valid) qualityScore += 0.2;
  if (hasRealEmail && emailCheck.valid) qualityScore += 0.2;
  if (hasRealPhone) qualityScore += 0.1;
  qualityScore = Number(Math.min(qualityScore, 1).toFixed(2));

  return {
    ...profile,
    validation_status: approved ? 'approved' : 'rejected',
    validation_reasons: reasons,
    quality_score: qualityScore,
    validation_checks: {
      contract_gate: gate,
      website_check: websiteCheck,
      email_check: emailCheck,
      has_email: hasRealEmail,
      has_phone: hasRealPhone
    },
    validated_at: new Date().toISOString()
  };
}

class ValidationScoringEngine {
  /**
   * @param {object} job
   * @param {object} dependencies
   * @param {object} dependencies.searchJobRepository
   * @param {SearchBudget} dependencies.budget  ← REQUIRED for backfill
   */
  static async validate(job, dependencies = {}) {
    const { searchJobRepository, budget } = dependencies;

    if (!searchJobRepository) {
      throw new Error('searchJobRepository is required.');
    }
    if (!budget || typeof budget.runSearch !== 'function') {
      throw new Error('SearchBudget instance is required (v2 pipeline).');
    }

    const profiles = job?.profileBuilderResult?.company_profiles || [];
    const reserveProfiles = job?.profileBuilderResult?.reserve_profiles || [];
    const dossiers = job?.researchResult?.research_dossiers || [];

    console.log('[ValidationScoringEngine] validate() called', {
      jobId: job?.jobId,
      profiles: profiles.length,
      reserves: reserveProfiles.length,
      budgetRemaining: budget.remaining()
    });

    if (!Array.isArray(profiles)) {
      return {
        status: 'failed',
        code: 'INVALID_PROFILES',
        message: 'Company profiles must be an array.'
      };
    }

    const approved = [];
    const rejected = [];
    const seenDomains = new Set();

    // ── Pass 1: validate the Top 10 ──
    for (const profile of profiles) {
      const domain = profile.domain;

      if (domain && seenDomains.has(domain)) {
        rejected.push({ ...profile, validation_status: 'rejected', validation_reasons: ['duplicate_domain'] });
        continue;
      }

      const record = await validateProfile(profile);

      if (record.validation_status === 'approved') {
        approved.push(record);
        if (domain) seenDomains.add(domain);
      } else {
        rejected.push(record);
      }
    }

    // ── Pass 2: BACKFILL LOOP — promote reserves until we reach 10 ──
    let promoted = 0;
    const dossierLookup = new Map(
      dossiers.map(d => [d.candidate_id, d])
    );

    for (const reserve of reserveProfiles) {
      if (approved.length >= TARGET_COMPANIES) break;
      if (!budget.canAfford(1)) {
        console.warn('[ValidationScoringEngine] Backfill stopped — budget exhausted');
        break;
      }

      const domain = reserve.domain;
      if (domain && seenDomains.has(domain)) continue;

      // Lazy exec hunt for the reserve (1 credit) before validating.
      const dossier = dossierLookup.get(reserve.candidate_id);
      const rescueRecord =
        job?.contactRescueResult?.reserve_companies?.find(
          r => r.candidate_id === reserve.candidate_id
        );

      if (dossier && rescueRecord) {
        try {
          const upgraded = await ContactRescue.promoteReserve(rescueRecord, dossier, budget);

          // Rebuild the reserve's contract with the new exec data.
          const c = reserve.contract;
          if (upgraded.decision_maker_name) {
            c.decision_maker_name = FieldContract.verified(upgraded.decision_maker_name, upgraded.decision_maker_source_url, 0.85);
            c.decision_maker_title = FieldContract.verified(upgraded.decision_maker_title, upgraded.decision_maker_source_url, 0.85);
            c.decision_maker_seniority = FieldContract.makeField(upgraded.decision_maker_seniority, 'verified', upgraded.decision_maker_source_url, 0.85);
          }
          if (upgraded.decision_maker_linkedin) {
            c.decision_maker_linkedin = FieldContract.verified(upgraded.decision_maker_linkedin, upgraded.decision_maker_source_url, 0.9);
          }
          reserve.contract_summary = FieldContract.summarizeCompany(c);
        } catch (err) {
          console.warn('[ValidationScoringEngine] Reserve promotion failed:', err.message);
        }
      }

      const record = await validateProfile(reserve);

      if (record.validation_status === 'approved') {
        approved.push({ ...record, was_backfilled: true });
        if (domain) seenDomains.add(domain);
        promoted++;
        console.log('[ValidationScoringEngine] Reserve promoted', {
          company: reserve.company_name,
          approvedSoFar: approved.length
        });
      } else {
        rejected.push({ ...record, was_reserve: true });
      }
    }

    // ── Final selection: top 10 by quality ──
    const finalCompanies = approved
      .sort((a, b) => b.quality_score - a.quality_score)
      .slice(0, TARGET_COMPANIES);

    const result = {
      jobId: job.jobId,
      status: 'validation_complete',
      validation_summary: {
        input_profiles: profiles.length,
        approved: approved.length,
        rejected: rejected.length,
        reserves_promoted: promoted,
        final_delivery_candidates: finalCompanies.length,
        target: TARGET_COMPANIES,
        target_met: finalCompanies.length >= TARGET_COMPANIES,
        credits_spent_total: budget.spent
      },
      final_companies: finalCompanies,
      approved_profiles: approved,
      rejected_profiles: rejected,
      updatedAt: new Date().toISOString()
    };

    console.log('[ValidationScoringEngine] Saving validation result', {
      jobId: job.jobId,
      finalDelivery: finalCompanies.length,
      targetMet: result.validation_summary.target_met,
      promoted,
      creditsSpent: budget.spent
    });

    await searchJobRepository.updateValidationResult(job.jobId, {
      validationResult: result,
      searchBudget: budget.toJSON()
    });

    return {
      status: 'ready',
      code: 'VALIDATION_COMPLETE',
      approvedCount: approved.length,
      rejectedCount: rejected.length,
      finalDeliveryCount: finalCompanies.length,
      targetMet: result.validation_summary.target_met
    };
  }
}

module.exports = ValidationScoringEngine;
