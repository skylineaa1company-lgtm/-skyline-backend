/**
 * ValidationScoringEngine.js
 * Layer 9: Validates company profiles, scores quality and ICP fit,
 * removes weak/duplicate profiles, and selects final delivery candidates.
 */

const dns = require('node:dns/promises');

const APPROVAL_THRESHOLD = 0.45;
const REVIEW_THRESHOLD = 0.3;
const MAX_FINAL_COMPANIES = 10;
const REQUEST_TIMEOUT_MS = 10000;

const REQUIRED_FIELDS = [
  'company_name',
  'official_website',
  'description',
  'industry',
  'city',
  'country',
  'why_it_matches',
  'supporting_urls',
  'last_verified'
];

function normalizeText(value) {
  if (typeof value !== 'string') {
    return '';
  }

  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(
      /[^a-z0-9\s]/g,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeDomain(value) {
  if (
    !value ||
    typeof value !== 'string'
  ) {
    return null;
  }

  try {
    const url = new URL(
      value.startsWith('http')
        ? value
        : `https://${value}`
    );

    return url.hostname
      .toLowerCase()
      .replace(/^www\./, '');
  } catch {
    return null;
  }
}

function isValidUrl(value) {
  if (
    !value ||
    typeof value !== 'string'
  ) {
    return false;
  }

  try {
    const url = new URL(value);

    return [
      'http:',
      'https:'
    ].includes(url.protocol);
  } catch {
    return false;
  }
}

function isValidEmail(value) {
  if (
    !value ||
    typeof value !== 'string'
  ) {
    return false;
  }

  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
    value.trim()
  );
}

function isValidPhone(value) {
  if (
    !value ||
    typeof value !== 'string'
  ) {
    return false;
  }

  const digits = value.replace(
    /[^\d]/g,
    ''
  );

  return digits.length >= 7;
}

function isValidTimestamp(value) {
  if (!value) {
    return false;
  }

  return !Number.isNaN(
    new Date(value).getTime()
  );
}

async function fetchWithTimeout(
  url,
  options = {}
) {
  const controller =
    new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    REQUEST_TIMEOUT_MS
  );

  try {
    return await fetch(url, {
      ...options,
      signal:
        controller.signal,
      redirect: 'follow'
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function checkWebsite(
  website
) {
  if (!isValidUrl(website)) {
    return {
      valid: false,
      status: 'invalid_url',
      http_status: null
    };
  }

  try {
    const response =
      await fetchWithTimeout(
        website,
        {
          method: 'GET'
        }
      );

    return {
      valid: response.ok,
      status: response.ok
        ? 'reachable'
        : 'http_error',
      http_status:
        response.status
    };
  } catch {
    return {
      valid: false,
      status: 'unreachable',
      http_status: null
    };
  }
}

async function checkEmailDomain(
  email
) {
  if (!isValidEmail(email)) {
    return {
      valid: false,
      status: 'invalid_format',
      mx_records: 0
    };
  }

  const domain =
    email.split('@')[1];

  try {
    const mxRecords =
      await dns.resolveMx(
        domain
      );

    return {
      valid:
        mxRecords.length > 0,
      status:
        mxRecords.length > 0
          ? 'domain_valid'
          : 'no_mx_records',
      mx_records:
        mxRecords.length
    };
  } catch {
    return {
      valid: false,
      status:
        'domain_lookup_failed',
      mx_records: 0
    };
  }
}

function hasDirectContact(
  profile
) {
  const hasEmail = Boolean(
    profile.business_email &&
    profile.business_email !==
      'Not publicly available' &&
    isValidEmail(
      profile.business_email
    )
  );

  const hasPhone = Boolean(
    profile.phone &&
    profile.phone !==
      'Not publicly available' &&
    isValidPhone(profile.phone)
  );

  return {
    hasEmail,
    hasPhone,
    hasDirectContact:
      hasEmail || hasPhone
  };
}

function hasRequiredFields(
  profile
) {
  const missing = [];

  for (const field of REQUIRED_FIELDS) {
    const value =
      profile[field];

    const isEmpty =
      value === null ||
      value === undefined ||
      value === '' ||
      value ===
        'Not publicly available';

    if (isEmpty) {
      missing.push(field);
    }
  }

  const contact =
    hasDirectContact(profile);

  if (
    !contact.hasDirectContact
  ) {
    missing.push(
      'direct_contact_information'
    );
  }

  return {
    complete:
      missing.length === 0,
    missing_fields: missing,
    contact
  };
}

function checkSourceEvidence(
  profile
) {
  const supportingUrls =
    Array.isArray(
      profile.supporting_urls
    )
      ? profile.supporting_urls
      : [];

  const officialWebsite =
    profile.official_website;

  const evidenceUrls = [
    ...supportingUrls,
    officialWebsite
  ].filter(isValidUrl);

  if (
    evidenceUrls.length === 0
  ) {
    return {
      passed: false,
      reason:
        'no_valid_supporting_sources',
      valid_source_count: 0
    };
  }

  return {
    passed: true,
    reason:
      supportingUrls.length > 0
        ? 'supporting_sources_present'
        : 'official_website_used_as_source',
    valid_source_count:
      evidenceUrls.length
  };
}

function toArray(value) {
  if (Array.isArray(value)) {
    return value;
  }

  if (
    value === null ||
    value === undefined ||
    value === ''
  ) {
    return [];
  }

  return [value];
}

function checkIcpFit(
  profile,
  icp
) {
  const profileIndustry =
    normalizeText(
      profile.industry
    );

  const profileCity =
    normalizeText(
      profile.city
    );

  const profileCountry =
    normalizeText(
      profile.country
    );

  const rawIndustries =
    icp?.firmographics?.industries
      ?.primary;

  const targetIndustries =
    toArray(rawIndustries);

  const rawLocations =
    icp?.firmographics?.locations
      ?.must_have;

  const targetLocations =
    toArray(rawLocations);

  const industryMatch =
    targetIndustries.some(
      (industry) =>
        profileIndustry.includes(
          normalizeText(industry)
        )
    );

  const locationMatch =
    targetLocations.some(
      (location) => {
        const targetCity =
          normalizeText(
            location?.city
          );

        const targetCountry =
          normalizeText(
            location?.country
          );

        const cityMatches =
          targetCity &&
          profileCity ===
            targetCity;

        const countryMatches =
          targetCountry &&
          profileCountry ===
            targetCountry;

        return (
          cityMatches ||
          countryMatches
        );
      }
    );

  const employeeCount =
    profile.employee_count;

  const minEmployees =
    icp?.firmographics
      ?.company_size
      ?.min_employees;

  const maxEmployees =
    icp?.firmographics
      ?.company_size
      ?.max_employees;

  const sizeRequirement =
    icp?.firmographics
      ?.company_size
      ?.requirement;

  let sizeMatch = true;

  if (
    typeof employeeCount ===
      'number' &&
    (minEmployees ||
      maxEmployees)
  ) {
    sizeMatch =
      (!minEmployees ||
        employeeCount >=
          minEmployees) &&
      (!maxEmployees ||
        employeeCount <=
          maxEmployees);
  }

  const score =
    (industryMatch ? 0.4 : 0) +
    (locationMatch ? 0.3 : 0) +
    (sizeMatch ? 0.15 : 0) +
    (profile.why_it_matches
      ? 0.15
      : 0);

  const hardFail =
    sizeRequirement ===
      'must_have' &&
    !sizeMatch;

  return {
    score: Number(
      score.toFixed(2)
    ),
    industry_match:
      industryMatch,
    location_match:
      locationMatch,
    company_size_match:
      sizeMatch,
    hard_fail: hardFail
  };
}

function calculateQualityScore({
  completeness,
  sourceEvidence,
  websiteCheck,
  emailCheck,
  contact,
  icpFit,
  lastVerified
}) {
  let score = 0;

  if (
    completeness.complete
  ) {
    score += 0.15;
  }

  if (
    sourceEvidence.passed
  ) {
    score += 0.25;
  }

  if (
    websiteCheck.valid
  ) {
    score += 0.25;
  }

  if (contact.hasEmail) {
    score += 0.1;
  }

  if (contact.hasPhone) {
    score += 0.05;
  }

  if (
    contact.hasEmail &&
    contact.hasPhone
  ) {
    score += 0.05;
  }

  if (
    icpFit.industry_match
  ) {
    score += 0.1;
  }

  if (
    icpFit.location_match
  ) {
    score += 0.1;
  }

  if (
    lastVerified &&
    isValidTimestamp(
      lastVerified
    )
  ) {
    score += 0.05;
  }

  return Number(
    Math.min(
      score,
      1
    ).toFixed(2)
  );
}

function createValidationRecord(
  profile,
  decision,
  qualityScore,
  icpFitScore,
  validationChecks
) {
  return {
    ...profile,

    quality_score:
      qualityScore,

    icp_fit_score:
      icpFitScore,

    validation_status:
      decision,

    validation_checks:
      validationChecks,

    validated_at:
      new Date().toISOString()
  };
}

class ValidationScoringEngine {
  static async validate(
    job,
    dependencies = {}
  ) {
    const {
      searchJobRepository
    } = dependencies;

    if (
      !searchJobRepository
    ) {
      throw new Error(
        'searchJobRepository is required.'
      );
    }

    const profiles =
      job?.profileBuilderResult
        ?.company_profiles || [];

    const icp = job?.icp;

    console.log(
      '[ValidationScoringEngine] validate() called',
      {
        jobId: job?.jobId,
        profileCount:
          profiles.length,
        hasIcp: Boolean(icp)
      }
    );

    if (
      !Array.isArray(profiles)
    ) {
      return {
        status: 'failed',
        code:
          'INVALID_PROFILES',
        message:
          'Company profiles must be an array.'
      };
    }

    if (
      !icp?.firmographics
    ) {
      return {
        status: 'failed',
        code: 'INVALID_ICP',
        message:
          'ICP firmographics are required.'
      };
    }

    const approved = [];
    const rejected = [];
    const needsReview = [];
    const needsMoreResearch = [];
    const seenDomains =
      new Set();

    for (const profile of profiles) {
      const completeness =
        hasRequiredFields(
          profile
        );

      const contact =
        completeness.contact;

      const domain =
        normalizeDomain(
          profile.official_website
        );

      if (!domain) {
        console.log(
          '[ValidationScoringEngine] Profile rejected: invalid website',
          {
            company:
              profile.company_name,
            officialWebsite:
              profile.official_website
          }
        );

        rejected.push(
          createValidationRecord(
            profile,
            'rejected',
            0,
            0,
            {
              reason:
                'invalid_official_website'
            }
          )
        );

        continue;
      }

      if (
        seenDomains.has(domain)
      ) {
        console.log(
          '[ValidationScoringEngine] Profile rejected: duplicate domain',
          {
            company:
              profile.company_name,
            domain
          }
        );

        rejected.push(
          createValidationRecord(
            profile,
            'rejected',
            0,
            0,
            {
              reason:
                'duplicate_company_domain'
            }
          )
        );

        continue;
      }

      seenDomains.add(domain);

      const sourceEvidence =
        checkSourceEvidence(
          profile
        );

      if (
        !sourceEvidence.passed
      ) {
        console.log(
          '[ValidationScoringEngine] Profile rejected: no valid evidence',
          {
            company:
              profile.company_name,
            officialWebsite:
              profile.official_website,
            supportingUrls:
              profile.supporting_urls,
            sourceEvidence
          }
        );

        rejected.push(
          createValidationRecord(
            profile,
            'rejected',
            0,
            0,
            {
              source_evidence:
                sourceEvidence
            }
          )
        );

        continue;
      }

      if (
        !contact.hasDirectContact
      ) {
        console.log(
          '[ValidationScoringEngine] Profile rejected: no direct contact information',
          {
            company:
              profile.company_name,
            email:
              profile.business_email,
            phone:
              profile.phone
          }
        );

        rejected.push(
          createValidationRecord(
            profile,
            'rejected',
            0,
            0,
            {
              reason:
                'no_email_or_phone_found'
            }
          )
        );

        continue;
      }

      const websiteCheck =
        await checkWebsite(
          profile.official_website
        );

      const emailCheck =
        contact.hasEmail
          ? await checkEmailDomain(
              profile.business_email
            )
          : {
              valid: false,
              status:
                'not_publicly_available',
              mx_records: 0
            };

      const icpFit =
        checkIcpFit(
          profile,
          icp
        );

      if (
        icpFit.hard_fail
      ) {
        console.log(
          '[ValidationScoringEngine] Profile rejected: ICP hard fail',
          {
            company:
              profile.company_name,
            icpFit
          }
        );

        rejected.push(
          createValidationRecord(
            profile,
            'rejected',
            0,
            icpFit.score,
            {
              website_check:
                websiteCheck,
              email_check:
                emailCheck,
              contact,
              icp_fit: icpFit,
              reason:
                'icp_hard_fail'
            }
          )
        );

        continue;
      }

      const qualityScore =
        calculateQualityScore({
          completeness,
          sourceEvidence,
          websiteCheck,
          emailCheck,
          contact,
          icpFit,
          lastVerified:
            profile.last_verified
        });

      const validationChecks =
        {
          completeness,
          source_evidence:
            sourceEvidence,
          website_check:
            websiteCheck,
          email_check:
            emailCheck,
          contact,
          icp_fit: icpFit
        };

      if (
        qualityScore >=
          APPROVAL_THRESHOLD &&
        websiteCheck.valid
      ) {
        approved.push(
          createValidationRecord(
            profile,
            'approved',
            qualityScore,
            icpFit.score,
            validationChecks
          )
        );

        continue;
      }

      if (
        qualityScore >=
        REVIEW_THRESHOLD
      ) {
        needsReview.push(
          createValidationRecord(
            profile,
            'needs_review',
            qualityScore,
            icpFit.score,
            validationChecks
          )
        );

        continue;
      }

      console.log(
        '[ValidationScoringEngine] Profile needs more research',
        {
          company:
            profile.company_name,
          qualityScore,
          validationChecks
        }
      );

      needsMoreResearch.push(
        createValidationRecord(
          profile,
          'needs_more_research',
          qualityScore,
          icpFit.score,
          {
            ...validationChecks,
            reason:
              'insufficient_quality_evidence'
          }
        )
      );
    }

    const finalCompanies = [
      ...approved,
      ...needsReview
    ]
      .sort((a, b) => {
        if (
          b.icp_fit_score !==
          a.icp_fit_score
        ) {
          return (
            b.icp_fit_score -
            a.icp_fit_score
          );
        }

        return (
          b.quality_score -
          a.quality_score
        );
      })
      .slice(
        0,
        MAX_FINAL_COMPANIES
      );

    const result = {
      jobId: job.jobId,
      status:
        'validation_complete',
      validation_summary: {
        input_profiles:
          profiles.length,
        approved:
          approved.length,
        rejected:
          rejected.length,
        needs_review:
          needsReview.length,
        needs_more_research:
          needsMoreResearch
            .length,
        final_delivery_candidates:
          finalCompanies.length
      },
      final_companies:
        finalCompanies,
      approved_profiles:
        approved,
      rejected_profiles:
        rejected,
      review_profiles:
        needsReview,
      more_research_profiles:
        needsMoreResearch,
      updatedAt:
        new Date().toISOString()
    };

    console.log(
      '[ValidationScoringEngine] Saving validation result',
      {
        jobId: job.jobId,
        inputProfiles:
          profiles.length,
        approved:
          approved.length,
        rejected:
          rejected.length,
        needsReview:
          needsReview.length,
        needsMoreResearch:
          needsMoreResearch
            .length,
        finalDeliveryCandidates:
          finalCompanies.length
      }
    );

    await searchJobRepository.updateValidationResult(
      job.jobId,
      {
        validationResult:
          result
      }
    );

    console.log(
      '[ValidationScoringEngine] Validation result saved',
      {
        jobId: job.jobId,
        finalDeliveryCandidates:
          finalCompanies.length
      }
    );

    return {
      status: 'ready',
      code:
        'VALIDATION_COMPLETE',
      approvedCount:
        approved.length,
      rejectedCount:
        rejected.length,
      reviewCount:
        needsReview.length,
      finalDeliveryCount:
        finalCompanies.length
    };
  }
}

module.exports = ValidationScoringEngine;
