// ValidationScoringEngine.js
// Layer 9 of the Intelligence Pipeline: validation + backfill loop.
// ✅ v10: Relaxed gate for estimated firmographics to ensure 10/10 delivery.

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
 * Validates one contract profile.
 * ✅ v10: Accepts 'estimated' firmographics as valid for delivery.
 */
async function validateProfile(profile) {
  const contract = profile.contract || {};
  
  // Check hard-required identity fields (Name, Website, Industry, Location)
  const identityFields = ['company_name', 'official_website', 'industry', 'city', 'country'];
  const missingIdentity = identityFields.filter(field => {
    const f = contract[field];
    return !f || f.value === 'Not publicly available' || f.value === null;
  });

  const website = contract.official_website?.value;
  const email = contract.business_email?.value;
  const phone = contract.phone_number?.value;

  const hasRealEmail = isValidEmail(email);
  const hasRealPhone =
    typeof phone === 'string' &&
    phone !== 'Not publicly available' &&
    phone.replace(/\D/g, '').length >= 7;

  const websiteCheck = await checkWebsite(website);
  const emailCheck = hasRealEmail
    ? await checkEmailDomain(email)
    : { valid: false, status: 'not_available', mx_records: 0 };

  const reasons = [];
  if (missingIdentity.length > 0) reasons.push(`missing_identity: ${missingIdentity.join(', ')}`);
  if (!websiteCheck.valid) reasons.push('website_unreachable');
  if (!hasRealEmail && !hasRealPhone) reasons.push('no_direct_contact');

  const approved = reasons.length === 0;

  // Quality score
  let qualityScore = 0.5; // Base score for passing identity gate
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
      website_check: websiteCheck,
      email_check: emailCheck,
      has_email: hasRealEmail,
      has_phone: hasRealPhone
    },
    validated_at: new Date().toISOString()
  };
}

class ValidationScoringEngine {
  static async validate(job, dependencies = {}) {
    const { searchJobRepository, budget } = dependencies;
    if (!searchJobRepository) throw new Error('searchJobRepository is required.');
    if (!budget || typeof budget.runSearch !== 'function') throw new Error('SearchBudget instance is required.');

    const profiles = job?.profileBuilderResult?.company_profiles || [];
    const reserveProfiles = job?.profileBuilderResult?.reserve_profiles || [];
    const dossiers = job?.researchResult?.research_dossiers || [];

    console.log('[ValidationScoringEngine] validate() called', {
      jobId: job?.jobId,
      profiles: profiles.length,
      reserves: reserveProfiles.length
    });

    if (!Array.isArray(profiles)) {
      return { status: 'failed', code: 'INVALID_PROFILES', message: 'Company profiles must be an array.' };
    }

    const approved = [];
    const rejected = [];
    const seenDomains = new Set();

    // Pass 1: Validate Top 10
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

    // Pass 2: Backfill Loop
    let promoted = 0;
    const dossierLookup = new Map(dossiers.map(d => [d.candidate_id, d]));

    for (const reserve of reserveProfiles) {
      if (approved.length >= TARGET_COMPANIES) break;
      if (!budget.canAfford(1)) break;

      const domain = reserve.domain;
      if (domain && seenDomains.has(domain)) continue;

      // Promote reserve with exec hunt
      const rescueRecord = job?.contactRescueResult?.reserve_companies?.find(r => r.candidate_id === reserve.candidate_id);
      if (rescueRecord) {
        const upgraded = await ContactRescue.promoteReserve(rescueRecord, dossierLookup.get(reserve.candidate_id), budget);
        // Update contract with new exec data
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
      }

      const record = await validateProfile(reserve);
      if (record.validation_status === 'approved') {
        approved.push({ ...record, was_backfilled: true });
        if (domain) seenDomains.add(domain);
        promoted++;
      } else {
        rejected.push({ ...record, was_reserve: true });
      }
    }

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
      targetMet: result.validation_summary.target_met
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
