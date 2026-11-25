/**
 * ProfileBuilder.js
 * Layer 8: Formats Layer 7 research dossiers into structured company profiles.
 *
 * Uses ContactEnrichment data only when DeepResearcher did not find
 * an email or phone number.
 */

const NOT_PUBLICLY_AVAILABLE =
  'Not publicly available';

const REQUIRED_FIELDS = [
  'company_name',
  'official_website',
  'description',
  'industry',
  'city',
  'country',
  'business_email',
  'why_it_matches',
  'supporting_urls',
  'last_verified'
];

const OPTIONAL_FIELDS = [
  'phone',
  'employee_count'
];

function normalizeText(value) {
  if (typeof value !== 'string') {
    return '';
  }

  return value
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeWebsite(value) {
  if (
    !value ||
    typeof value !== 'string'
  ) {
    return null;
  }

  let candidate = value.trim();

  if (
    !/^https?:\/\//i.test(candidate)
  ) {
    candidate = `https://${candidate}`;
  }

  try {
    const url = new URL(candidate);

    if (
      !url.hostname.includes('.')
    ) {
      return null;
    }

    const domain = url.hostname
      .toLowerCase()
      .replace(/^www\./, '');

    return `https://${domain}`;
  } catch {
    return null;
  }
}

function normalizeSourceUrl(value) {
  if (
    !value ||
    typeof value !== 'string'
  ) {
    return null;
  }

  try {
    const url = new URL(
      value.trim()
    );

    if (
      !['http:', 'https:'].includes(
        url.protocol
      )
    ) {
      return null;
    }

    url.hash = '';

    return url.toString();
  } catch {
    return null;
  }
}

function isValidEmail(value) {
  if (typeof value !== 'string') {
    return false;
  }

  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
    value.trim()
  );
}

function normalizePhone(
  value,
  country
) {
  if (
    !value ||
    typeof value !== 'string'
  ) {
    return null;
  }

  const digits = value.replace(
    /[^\d+]/g,
    ''
  );

  if (!digits) {
    return null;
  }

  if (digits.startsWith('+')) {
    return digits;
  }

  if (digits.startsWith('00')) {
    return `+${digits.slice(2)}`;
  }

  if (
    country === 'Nigeria' &&
    digits.startsWith('0')
  ) {
    return `+234${digits.slice(1)}`;
  }

  return value.trim();
}

function normalizeEmployeeCount(
  value
) {
  if (
    value === null ||
    value === undefined ||
    value === ''
  ) {
    return {
      employee_count: null,
      employee_count_status:
        NOT_PUBLICLY_AVAILABLE,
      employee_count_range: null
    };
  }

  if (
    typeof value === 'number' &&
    Number.isFinite(value)
  ) {
    return {
      employee_count: value,
      employee_count_status:
        'verified',
      employee_count_range: null
    };
  }

  if (typeof value !== 'string') {
    return {
      employee_count: null,
      employee_count_status:
        'invalid',
      employee_count_range: null
    };
  }

  const rangeMatch = value.match(
    /(\d+)\s*[-–to]+\s*(\d+)/i
  );

  if (rangeMatch) {
    return {
      employee_count: null,
      employee_count_status:
        'range_only',
      employee_count_range: `${rangeMatch[1]}-${rangeMatch[2]}`
    };
  }

  const numberMatch = value.match(
    /\d+/
  );

  if (numberMatch) {
    return {
      employee_count: Number(
        numberMatch[0]
      ),
      employee_count_status:
        'verified',
      employee_count_range: null
    };
  }

  return {
    employee_count: null,
    employee_count_status:
      'invalid',
    employee_count_range: null
  };
}

function getStrongestFinding(
  findings,
  fieldName
) {
  const finding =
    findings?.[fieldName];

  if (
    !finding ||
    finding.value === null ||
    finding.value === undefined
  ) {
    return null;
  }

  const confidence = Number(
    finding.confidence
  );

  return {
    value: finding.value,
    confidence: Number.isFinite(
      confidence
    )
      ? confidence
      : 0,
    source_url:
      finding.source_url || null,
    evidence:
      finding.evidence || ''
  };
}

function buildWhyItMatches(
  dossier,
  icp
) {
  const evidence =
    dossier?.icp_match_evidence ||
    [];

  if (
    !Array.isArray(evidence) ||
    evidence.length === 0
  ) {
    return null;
  }

  const targetIndustries =
    icp?.firmographics?.industries
      ?.primary || [];

  const targetLocations =
    icp?.firmographics?.locations
      ?.must_have || [];

  const industry =
    targetIndustries[0]
      ? `industry: ${targetIndustries[0]}`
      : null;

  const location =
    targetLocations[0]
      ? `location: ${
          targetLocations[0]
            .city || ''
        }${
          targetLocations[0]
            .city &&
          targetLocations[0]
            .country
            ? ', '
            : ''
        }${
          targetLocations[0]
            .country || ''
        }`
      : null;

  const matchedParts = evidence
    .filter(
      (item) =>
        typeof item === 'string' &&
        item.trim()
    )
    .slice(0, 5);

  if (matchedParts.length === 0) {
    return null;
  }

  const bulletPoints = matchedParts
    .map(
      (item) => `- ${item.trim()}`
    )
    .join('\n');

  const context = [
    industry,
    location
  ]
    .filter(Boolean)
    .join(' and ');

  return context
    ? `${dossier.company_name} matches the ICP based on evidence for ${context}:\n\n${bulletPoints}`
    : `${dossier.company_name} matches the ICP based on the following evidence:\n\n${bulletPoints}`;
}

function buildCompanyDescription(
  dossier,
  description,
  industry,
  city,
  country,
  officialWebsite,
  supportingUrls
) {
  const companyName =
    dossier.company_name ||
    'This company';

  const descriptionText =
    description?.value || '';

  const industryText =
    industry?.value || '';

  const locationText = [
    city?.value || '',
    country?.value || ''
  ]
    .filter(Boolean)
    .join(', ');

  const paragraphs = [];

  paragraphs.push(
    `${companyName} is a company${
      industryText
        ? ` operating in the ${industryText} sector`
        : ''
    }${
      locationText
        ? ` based in ${locationText}`
        : ''
    }.`
  );

  if (descriptionText) {
    paragraphs.push(
      descriptionText
    );
  }

  if (officialWebsite) {
    paragraphs.push(
      `More information about ${companyName} is available through its official website: ${officialWebsite}.`
    );
  }

  if (
    Array.isArray(
      supportingUrls
    ) &&
    supportingUrls.length > 0
  ) {
    paragraphs.push(
      `The information in this profile was researched using ${
        supportingUrls.length
      } supporting source${
        supportingUrls.length === 1
          ? ''
          : 's'
      }.`
    );
  }

  return paragraphs
    .filter(Boolean)
    .join('\n\n')
    .trim();
}

function buildCompanySummary(
  companyName,
  description,
  industry,
  city,
  country,
  whyItMatches
) {
  const descriptionText =
    description?.value || '';

  const industryText =
    industry?.value || '';

  const locationText = [
    city?.value || '',
    country?.value || ''
  ]
    .filter(Boolean)
    .join(', ');

  const firstSentences =
    descriptionText
      .split(/(?<=[.!?])\s+/)
      .slice(0, 2)
      .join(' ')
      .trim();

  const summaryParts = [];

  if (firstSentences) {
    summaryParts.push(
      firstSentences
    );
  } else {
    summaryParts.push(
      `${companyName} is a company${
        industryText
          ? ` in the ${industryText} sector`
          : ''
      }${
        locationText
          ? ` based in ${locationText}`
          : ''
      }.`
    );
  }

  if (whyItMatches) {
    summaryParts.push(
      whyItMatches
    );
  }

  return summaryParts
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function validateDossier(dossier) {
  return Boolean(
    dossier &&
    (dossier.candidate_id ||
      dossier.canonical_company_id) &&
    dossier.company_name
  );
}

function createEnrichmentLookup(
  contactEnrichmentResult
) {
  const lookup = new Map();

  const companies =
    contactEnrichmentResult?.companies;

  if (
    !Array.isArray(companies)
  ) {
    return lookup;
  }

  for (const company of companies) {
    if (!company) {
      continue;
    }

    if (company.candidate_id) {
      lookup.set(
        `candidate:${company.candidate_id}`,
        company
      );
    }

    if (
      company.canonical_company_id
    ) {
      lookup.set(
        `canonical:${company.canonical_company_id}`,
        company
      );
    }

    if (company.company_name) {
      lookup.set(
        `name:${company.company_name
          .toLowerCase()
          .trim()}`,
        company
      );
    }
  }

  return lookup;
}

function findEnrichmentCompany(
  enrichmentLookup,
  dossier
) {
  if (
    !enrichmentLookup ||
    enrichmentLookup.size === 0
  ) {
    return null;
  }

  if (dossier.candidate_id) {
    const byCandidate =
      enrichmentLookup.get(
        `candidate:${dossier.candidate_id}`
      );

    if (byCandidate) {
      return byCandidate;
    }
  }

  if (
    dossier.canonical_company_id
  ) {
    const byCanonical =
      enrichmentLookup.get(
        `canonical:${dossier.canonical_company_id}`
      );

    if (byCanonical) {
      return byCanonical;
    }
  }

  if (dossier.company_name) {
    const byName =
      enrichmentLookup.get(
        `name:${dossier.company_name
          .toLowerCase()
          .trim()}`
      );

    if (byName) {
      return byName;
    }
  }

  return null;
}

function buildProfile(
  dossier,
  icp,
  enrichmentCompany
) {
  const findings =
    dossier.findings || {};

  const description =
    getStrongestFinding(
      findings,
      'description'
    );

  const industry =
    getStrongestFinding(
      findings,
      'industry'
    );

  const city = getStrongestFinding(
    findings,
    'city'
  );

  const country =
    getStrongestFinding(
      findings,
      'country'
    );

  const businessEmail =
    getStrongestFinding(
      findings,
      'business_email'
    );

  const phone =
    getStrongestFinding(
      findings,
      'phone'
    );

  const employeeCount =
    getStrongestFinding(
      findings,
      'employee_count'
    );

  const officialWebsite =
    normalizeWebsite(
      dossier.website ||
        dossier.findings?.website
          ?.value
    );

  let normalizedEmail =
    businessEmail &&
    isValidEmail(
      businessEmail.value
    )
      ? businessEmail.value.trim()
      : null;

  let normalizedPhone =
    normalizePhone(
      phone?.value,
      country?.value
    );

  let emailSourceUrl =
    businessEmail?.source_url || null;

  let phoneSourceUrl =
    phone?.source_url || null;

  let emailStatus = normalizedEmail
    ? businessEmail?.status ||
      'unverified'
    : 'not_found';

  let phoneStatus = normalizedPhone
    ? 'found'
    : 'not_found';

  let enrichmentStatus =
    enrichmentCompany
      ?.enrichment_status ||
    'no_enrichment_needed';

  if (
    !normalizedEmail &&
    enrichmentCompany?.email &&
    isValidEmail(
      enrichmentCompany.email
    )
  ) {
    normalizedEmail =
      enrichmentCompany.email.trim();

    emailSourceUrl =
      enrichmentCompany.emailSourceUrl ||
      null;

    emailStatus =
      enrichmentCompany.emailStatus ||
      'unverified';

    enrichmentStatus =
      enrichmentCompany.enrichment_status ||
      'email_added';
  }

  if (
    !normalizedPhone &&
    enrichmentCompany?.phone
  ) {
    normalizedPhone = normalizePhone(
      enrichmentCompany.phone,
      country?.value
    );

    phoneSourceUrl =
      enrichmentCompany.phoneSourceUrl ||
      null;

    phoneStatus = normalizedPhone
      ? 'found'
      : 'not_found';

    if (
      normalizedPhone &&
      enrichmentStatus ===
        'no_enrichment_needed'
    ) {
      enrichmentStatus =
        'phone_added';
    }
  }

  const employeeCountResult =
    normalizeEmployeeCount(
      employeeCount?.value
    );

  const supportingSources =
    dossier.supporting_sources ||
    dossier.findings
      ?.supporting_sources ||
    [];

  const supportingUrls =
    Array.from(
      new Set(
        [
          officialWebsite,
          ...supportingSources,
          emailSourceUrl,
          phoneSourceUrl
        ]
          .map(normalizeSourceUrl)
          .filter(Boolean)
      )
    );

  const fieldSources = {};
  const fieldEvidence = {};
  const fieldConfidence = {};

  if (officialWebsite) {
    fieldSources.official_website =
      officialWebsite;

    fieldEvidence.official_website =
      `Official company website: ${officialWebsite}`;

    fieldConfidence.official_website = 1;
  }

  function recordField(
    fieldName,
    finding
  ) {
    if (!finding) {
      return;
    }

    fieldSources[fieldName] =
      finding.source_url;

    fieldEvidence[fieldName] =
      finding.evidence;

    fieldConfidence[fieldName] =
      finding.confidence;
  }

  recordField(
    'description',
    description
  );

  recordField(
    'industry',
    industry
  );

  recordField('city', city);

  recordField(
    'country',
    country
  );

  if (normalizedEmail) {
    fieldSources.business_email =
      emailSourceUrl;

    fieldEvidence.business_email =
      `Business email found: ${normalizedEmail}`;

    fieldConfidence.business_email =
      businessEmail?.confidence || 0.7;
  }

  if (normalizedPhone) {
    fieldSources.phone =
      phoneSourceUrl;

    fieldEvidence.phone =
      `Business phone number found: ${normalizedPhone}`;

    fieldConfidence.phone =
      phone?.confidence || 0.7;
  }

  recordField(
    'employee_count',
    employeeCount
  );

  const icpMatchEvidence =
    dossier.icp_match_evidence ||
    dossier.findings
      ?.icp_match_evidence ||
    [];

  const whyItMatches =
    buildWhyItMatches(
      {
        ...dossier,
        icp_match_evidence:
          icpMatchEvidence
      },
      icp
    );

  const companyDescription =
    buildCompanyDescription(
      dossier,
      description,
      industry,
      city,
      country,
      officialWebsite,
      supportingUrls
    );

  const companySummary =
    buildCompanySummary(
      dossier.company_name,
      description,
      industry,
      city,
      country,
      whyItMatches
    );

  const missingRequiredFields =
    [];

  if (!dossier.company_name) {
    missingRequiredFields.push(
      'company_name'
    );
  }

  if (!officialWebsite) {
    missingRequiredFields.push(
      'official_website'
    );
  }

  if (!description?.value) {
    missingRequiredFields.push(
      'description'
    );
  }

  if (!industry?.value) {
    missingRequiredFields.push(
      'industry'
    );
  }

  if (!city?.value) {
    missingRequiredFields.push(
      'city'
    );
  }

  if (!country?.value) {
    missingRequiredFields.push(
      'country'
    );
  }

  if (!normalizedEmail) {
    missingRequiredFields.push(
      'business_email'
    );
  }

  if (!whyItMatches) {
    missingRequiredFields.push(
      'why_it_matches'
    );
  }

  if (
    supportingUrls.length === 0
  ) {
    missingRequiredFields.push(
      'supporting_urls'
    );
  }

  if (!dossier.researched_at) {
    missingRequiredFields.push(
      'last_verified'
    );
  }

  const hasDirectContact = Boolean(
    normalizedEmail || normalizedPhone
  );

  const profileStatus =
    missingRequiredFields.length ===
    0
      ? 'ready_for_validation'
      : 'incomplete';

  return {
    candidate_id:
      dossier.candidate_id || null,

    canonical_company_id:
      dossier.canonical_company_id ||
      null,

    company_name:
      dossier.company_name,

    official_website:
      officialWebsite,

    companyDescription:
      companyDescription || null,

    companySummary:
      companySummary || null,

    industry:
      industry?.value || null,

    city: city?.value || null,

    country:
      country?.value || null,

    business_email:
      normalizedEmail ||
      NOT_PUBLICLY_AVAILABLE,

    email_status: emailStatus,

    email_source_url:
      emailSourceUrl,

    phone:
      normalizedPhone ||
      NOT_PUBLICLY_AVAILABLE,

    phone_status: phoneStatus,

    phone_source_url:
      phoneSourceUrl,

    has_direct_contact:
      hasDirectContact,

    employee_count:
      employeeCountResult
        .employee_count ||
      employeeCountResult
        .employee_count_range ||
      NOT_PUBLICLY_AVAILABLE,

    employee_count_status:
      employeeCountResult
        .employee_count_status,

    employee_count_range:
      employeeCountResult
        .employee_count_range,

    why_it_matches:
      whyItMatches,

    supporting_urls:
      supportingUrls,

    last_verified:
      dossier.researched_at ||
      null,

    profile_status:
      profileStatus,

    missing_required_fields:
      missingRequiredFields,

    internal: {
      research_status:
        dossier.research_status ||
        'unknown',

      contact_enrichment_status:
        enrichmentStatus,

      field_sources:
        fieldSources,

      field_evidence:
        fieldEvidence,

      field_confidence:
        fieldConfidence,

      extraction_version:
        'layer8_v4'
    }
  };
}

class ProfileBuilder {
  static async buildProfiles(
    job,
    dependencies = {}
  ) {
    const {
      searchJobRepository
    } = dependencies;

    if (!searchJobRepository) {
      throw new Error(
        'searchJobRepository is required.'
      );
    }

    const dossiers =
      job?.researchResult
        ?.research_dossiers || [];

    const icp = job?.icp;

    const contactEnrichmentResult =
      job?.contactEnrichmentResult;

    const enrichmentLookup =
      createEnrichmentLookup(
        contactEnrichmentResult
      );

    console.log(
      '[ProfileBuilder] buildProfiles() called',
      {
        jobId: job?.jobId,
        dossierCount:
          dossiers.length,
        hasIcp: Boolean(icp),
        hasContactEnrichment:
          enrichmentLookup.size > 0
      }
    );

    if (
      !Array.isArray(dossiers)
    ) {
      return {
        status: 'failed',
        code:
          'INVALID_RESEARCH_DOSSIERS',
        message:
          'Research dossiers must be an array.'
      };
    }

    if (!icp?.firmographics) {
      return {
        status: 'failed',
        code: 'INVALID_ICP',
        message:
          'ICP firmographics are required.'
      };
    }

    const validDossiers =
      dossiers.filter(
        validateDossier
      );

    console.log(
      '[ProfileBuilder] Valid dossiers after ID validation',
      {
        inputDossiers:
          dossiers.length,
        validDossiers:
          validDossiers.length
      }
    );

    if (
      validDossiers.length === 0
    ) {
      return {
        status: 'ready',
        code: 'NO_PROFILES',
        profileCount: 0,
        readyForValidationCount: 0,
        incompleteCount: 0
      };
    }

    const profiles =
      validDossiers.map(
        (dossier) => {
          const enrichmentCompany =
            findEnrichmentCompany(
              enrichmentLookup,
              dossier
            );

          return buildProfile(
            dossier,
            icp,
            enrichmentCompany
          );
        }
      );

    const readyForValidation =
      profiles.filter(
        (profile) =>
          profile.profile_status ===
          'ready_for_validation'
      );

    const incomplete =
      profiles.filter(
        (profile) =>
          profile.profile_status ===
          'incomplete'
      );

    const result = {
      jobId: job.jobId,
      status:
        'profile_building_complete',
      profile_summary: {
        input_dossiers:
          validDossiers.length,
        profiles_created:
          profiles.length,
        ready_for_validation:
          readyForValidation.length,
        incomplete:
          incomplete.length
      },
      company_profiles: profiles,
      updatedAt:
        new Date().toISOString()
    };

    console.log(
      '[ProfileBuilder] Saving profile result',
      {
        jobId: job.jobId,
        inputDossiers:
          validDossiers.length,
        profilesCreated:
          profiles.length,
        readyForValidation:
          readyForValidation.length,
        incomplete:
          incomplete.length
      }
    );

    console.log(
      '[ProfileBuilder] Description fields check',
      {
        jobId: job.jobId,
        firstProfile: profiles[0]
          ? {
              companyName:
                profiles[0]
                  .company_name,

              hasCompanyDescription:
                Boolean(
                  profiles[0]
                    .companyDescription
                ),

              companyDescriptionLength:
                (
                  profiles[0]
                    .companyDescription ||
                  ''
                ).length,

              hasCompanySummary:
                Boolean(
                  profiles[0]
                    .companySummary
                ),

              companySummaryLength:
                (
                  profiles[0]
                    .companySummary ||
                  ''
                ).length,

              companyDescriptionPreview:
                (
                  profiles[0]
                    .companyDescription ||
                  ''
                ).slice(0, 200),

              companySummaryPreview:
                (
                  profiles[0]
                    .companySummary ||
                  ''
                ).slice(0, 200),

              supportingUrlCount:
                (
                  profiles[0]
                    .supporting_urls ||
                  []
                ).length,

              email:
                profiles[0]
                  .business_email,

              emailStatus:
                profiles[0]
                  .email_status,

              phone:
                profiles[0].phone,

              phoneStatus:
                profiles[0]
                  .phone_status,

              hasDirectContact:
                profiles[0]
                  .has_direct_contact,

              contactEnrichmentStatus:
                profiles[0].internal
                  ?.contact_enrichment_status,

              fieldSourceKeys:
                Object.keys(
                  profiles[0]
                    .internal
                    ?.field_sources ||
                  {}
                ),

              whyItMatchesPreview:
                (
                  profiles[0]
                    .why_it_matches ||
                  ''
                ).slice(0, 500)
            }
          : null
      }
    );

    await searchJobRepository.updateProfileBuilderResult(
      job.jobId,
      {
        profileBuilderResult:
          result
      }
    );

    console.log(
      '[ProfileBuilder] Profile result saved',
      {
        jobId: job.jobId,
        profilesCreated:
          profiles.length
      }
    );

    return {
      status: 'ready',
      code:
        'PROFILE_BUILDING_COMPLETE',
      profileCount:
        profiles.length,
      readyForValidationCount:
        readyForValidation.length,
      incompleteCount:
        incomplete.length
    };
  }
}

module.exports = ProfileBuilder;
