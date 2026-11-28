/**
 * ProfileBuilder.js
 * Layer 8: Formats Layer 7 research dossiers into structured company profiles.
 *
 * Uses ContactEnrichment data only when DeepResearcher did not find
 * an email or phone number.
 */

const OpenAI = require('openai');

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
});

const NOT_PUBLICLY_AVAILABLE =
  'Not publicly available';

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

const OPTIONAL_FIELDS = [
  'business_email',
  'phone',
  'employee_count'
];

const GENERIC_COMPANY_NAMES = [
  'events',
  'event',
  'webinars',
  'webinar',
  'webinars and events',
  'events overview',
  'news',
  'articles',
  'blog',
  'contact',
  'about us',
  'careers',
  'jobs',
  'directory',
  'listings',
  'overview',
  'search results',
  'direct marketing mail services'
];

const NON_COMPANY_TITLE_PATTERNS = [
  /\bbest\s+\d+\s+(digital\s+)?marketing\s+agenc(y|ies)\b/i,
  /\btop\s+\d+\s+(digital\s+)?marketing\s+agenc(y|ies)\b/i,
  /\b\d+\s+best\s+(digital\s+)?marketing\s+agenc(y|ies)\b/i,
  /\b\d+\s+top\s+(digital\s+)?marketing\s+agenc(y|ies)\b/i,
  /\bcompare\s+\d+\s+(digital\s+)?marketing\s+agenc(y|ies)\b/i,
  /\bmarketing\s+agency\s+directory\b/i,
  /\bmarketing\s+agencies\s+directory\b/i,
  /\bdirectory\s+of\s+marketing\s+agenc(y|ies)\b/i,
  /\blist\s+of\s+(digital\s+)?marketing\s+agenc(y|ies)\b/i,
  /\bmarketing\s+agency\s+rankings?\b/i,
  /\bmarketing\s+agencies\s+rankings?\b/i
];

const NON_COMPANY_DOMAIN_KEYWORDS = [
  'directory',
  'directories',
  'agencylist',
  'topagencies',
  'bestagencies',
  'clutch',
  'goodfirms',
  'designrush',
  'upcity',
  'sortlist',
  'themanifest',
  'semrush',
  'yelp',
  'crunchbase',
  'medium.com',
  'blogspot',
  'linkedin.com'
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

function extractDomain(value) {
  const website = normalizeWebsite(value);

  if (!website) {
    return null;
  }

  try {
    const url = new URL(website);

    return url.hostname
      .toLowerCase()
      .replace(/^www\./, '');
  } catch {
    return null;
  }
}

function createNameFromDomain(domain) {
  if (!domain) {
    return null;
  }

  const parts = domain.split('.');

  const rootDomain =
    parts.length > 2 &&
    ['co', 'com', 'net', 'org'].includes(
      parts[parts.length - 2]
    )
      ? parts[parts.length - 3]
      : parts[parts.length - 2];

  if (!rootDomain) {
    return null;
  }

  return rootDomain
    .replace(/[-_]/g, ' ')
    .replace(/\b\w/g, character =>
      character.toUpperCase()
    )
    .trim();
}

function isGenericCompanyName(name) {
  const normalized = normalizeText(name)
    .toLowerCase();

  if (!normalized) {
    return true;
  }

  return GENERIC_COMPANY_NAMES.some(
    generic =>
      normalized ===
      normalizeText(generic).toLowerCase()
  );
}

function normalizeSourceUrl(value) {
  if (
    !value ||
    typeof value !== 'string'
  ) {
    return null;
  }

  try {
    const url = new URL(value.trim());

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

function isMaskedEmail(value) {
  if (typeof value !== 'string') {
    return false;
  }

  return value.includes('******');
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

function normalizeEmployeeCount(value) {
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
    dossier?.icp_match_evidence || [];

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

  const industry = targetIndustries[0]
    ? `industry: ${targetIndustries[0]}`
    : null;

  const location = targetLocations[0]
    ? `location: ${
        targetLocations[0].city || ''
      }${
        targetLocations[0].city &&
        targetLocations[0].country
          ? ', '
          : ''
      }${
        targetLocations[0].country || ''
      }`
    : null;

  const matchedParts = evidence
    .filter(
      item =>
        typeof item === 'string' &&
        item.trim()
    )
    .slice(0, 5);

  if (matchedParts.length === 0) {
    return null;
  }

  const bulletPoints = matchedParts
    .map(item => `- ${item.trim()}`)
    .join('\n');

  const context = [industry, location]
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
    dossier.company_name || 'This company';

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
    paragraphs.push(descriptionText);
  }

  if (officialWebsite) {
    paragraphs.push(
      `More information about ${companyName} is available through its official website: ${officialWebsite}.`
    );
  }

  if (
    Array.isArray(supportingUrls) &&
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

  const firstSentences = descriptionText
    .split(/(?<=[.!?])\s+/)
    .slice(0, 2)
    .join(' ')
    .trim();

  const summaryParts = [];

  if (firstSentences) {
    summaryParts.push(firstSentences);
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
    summaryParts.push(whyItMatches);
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

function extractUrlDomain(value) {
  if (
    !value ||
    typeof value !== 'string'
  ) {
    return '';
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
    return '';
  }
}

function isNonCompanySource(dossier) {
  const title = normalizeText(
    dossier.company_name ||
    dossier.title ||
    dossier.pageTitle ||
    ''
  );

  const website =
    dossier.website ||
    dossier.findings?.website?.value ||
    '';

  const domain = extractUrlDomain(
    website
  );

  const titleLooksLikeList =
    NON_COMPANY_TITLE_PATTERNS.some(
      pattern =>
        pattern.test(title)
    );

  const domainLooksLikeDirectory =
    NON_COMPANY_DOMAIN_KEYWORDS.some(
      keyword =>
        domain.includes(keyword)
    );

  return (
    titleLooksLikeList ||
    domainLooksLikeDirectory
  );
}

function shouldBuildProfile(dossier) {
  const researchStatus =
    dossier.research_status;

  if (
    researchStatus === 'rejected' ||
    researchStatus === 'failed' ||
    researchStatus === 'needs_more_research'
  ) {
    return false;
  }

  if (
    dossier.findings
      ?.is_valid_marketing_agency ===
    false
  ) {
    return false;
  }

  if (isNonCompanySource(dossier)) {
    console.log(
      '[ProfileBuilder] Rule-based non-company source rejected',
      {
        company_name:
          dossier.company_name,

        website: dossier.website,

        reason:
          'list_or_directory_page'
      }
    );

    return false;
  }

  return true;
}

async function resolveCompanyNameWithAI(
  dossier,
  officialWebsite
) {
  const title =
    dossier.company_name ||
    dossier.title ||
    dossier.pageTitle ||
    '';

  const description =
    dossier.description ||
    dossier.findings?.description?.value ||
    '';

  const supportingSources = Array.isArray(
    dossier.supporting_sources
  )
    ? dossier.supporting_sources
        .slice(0, 5)
        .join('\n')
    : '';

  const prompt = `
You are identifying the real company behind a website.

WEBSITE:
${officialWebsite || 'Not provided'}

CURRENT EXTRACTED NAME:
${title || 'Not provided'}

COMPANY DESCRIPTION:
${description || 'Not provided'}

SUPPORTING SOURCES:
${supportingSources || 'Not provided'}

TASK:
1. Identify the actual company or brand name shown on the official website.
2. Do not use an SEO page title, blog title, directory title, article title, or navigation label as the company name.
3. If the website belongs to a real company, return its real name.
4. If the website is a blog, news website, directory, list page, comparison page, or otherwise not a real company selling services, mark it as not a company.

Return only valid JSON in this exact format:
{
  "company_name": "string or null",
  "is_company": true or false,
  "reason": "short explanation"
}
`;

  const completion =
    await openai.chat.completions.create(
      {
        model: 'gpt-4o-mini',

        messages: [
          {
            role: 'system',
            content:
              'You are a precise company-name extraction and website-classification assistant. Return only valid JSON.'
          },
          {
            role: 'user',
            content: prompt
          }
        ],

        response_format: {
          type: 'json_object'
        },

        temperature: 0
      }
    );

  const rawContent =
    completion.choices?.[0]?.message
      ?.content || '{}';

  const parsed = JSON.parse(rawContent);

  return {
    companyName:
      typeof parsed.company_name ===
        'string' &&
      parsed.company_name.trim()
        ? parsed.company_name.trim()
        : null,

    isCompany:
      parsed.is_company === true,

    reason:
      parsed.reason || ''
  };
}

async function validateEmailWithAI({
  email,
  companyName,
  companyWebsite,
  emailSourceUrl,
  evidence
}) {
  const prompt = `
You are validating whether an email address is a legitimate
business contact email for a specific company.

COMPANY NAME:
${companyName || 'Not provided'}

COMPANY WEBSITE:
${companyWebsite || 'Not provided'}

CANDIDATE EMAIL:
${email || 'Not provided'}

EMAIL SOURCE URL:
${emailSourceUrl || 'Not provided'}

EVIDENCE AROUND EMAIL:
${evidence || 'Not provided'}

TASK:
Decide whether this email is a legitimate business contact email
for the company above.

Reject the email if it is:
- A personal email without clear company affiliation
- A tracking, analytics, error-reporting, or system-generated email
- A privacy, abuse, postmaster, webmaster, no-reply, or test address
- From an unrelated domain
- Not clearly connected to the company

Prefer emails using the company's own website domain.

Return only valid JSON:
{
  "is_valid_business_email": true or false,
  "confidence": number between 0 and 1,
  "email_type": "company_domain", "business_provider", "personal", "system", or "unknown",
  "reason": "short explanation"
}
`;

  const completion =
    await openai.chat.completions.create(
      {
        model: 'gpt-4o-mini',

        messages: [
          {
            role: 'system',
            content:
              'You are a strict business-email validation assistant. Return only valid JSON.'
          },
          {
            role: 'user',
            content: prompt
          }
        ],

        response_format: {
          type: 'json_object'
        },

        temperature: 0
      }
    );

  const rawContent =
    completion.choices?.[0]?.message
      ?.content || '{}';

  const parsed = JSON.parse(rawContent);

  return {
    isValid:
      parsed.is_valid_business_email ===
      true,

    confidence:
      typeof parsed.confidence ===
      'number'
        ? parsed.confidence
        : 0,

    emailType:
      parsed.email_type || 'unknown',

    reason:
      parsed.reason || ''
  };
}

function createEnrichmentLookup(
  contactEnrichmentResult
) {
  const lookup = new Map();

  const companies =
    contactEnrichmentResult?.companies;

  if (!Array.isArray(companies)) {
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

    if (company.canonical_company_id) {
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

  if (dossier.canonical_company_id) {
    const byCanonical =
      enrichmentLookup.get(
        `canonical:${dossier.canonical_company_id}`
      );

    if (byCanonical) {
      return byCanonical;
    }
  }

  if (dossier.company_name) {
    const byName = enrichmentLookup.get(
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

function isObviousJunkEmail(email) {
  if (!email) {
    return true;
  }

  const blockedDomainPatterns = [
    /@mail\.ru$/i,
    /@yandex\.ru$/i,
    /@sentry-next\.wixpress\.com$/i,
    /@sentry\.wixpress\.com$/i,
    /@wixpress\.com$/i,
    /@example\.com$/i,
    /@test\.com$/i,
    /@domain\.com$/i
  ];

  const blockedLocalPatterns = [
    /^noreply@/i,
    /^no-reply@/i,
    /^donotreply@/i,
    /^do-not-reply@/i,
    /^privacy@/i,
    /^abuse@/i,
    /^postmaster@/i,
    /^webmaster@/i,
    /^test@/i,
    /^example@/i,
    /^sample@/i,
    /^sentry@/i
  ];

  return (
    blockedDomainPatterns.some(pattern =>
      pattern.test(email)
    ) ||
    blockedLocalPatterns.some(pattern =>
      pattern.test(email)
    )
  );
}

function isCompanyDomainEmail(
  email,
  companyDomain
) {
  if (!email || !companyDomain) {
    return false;
  }

  const emailDomain =
    email.split('@')[1];

  if (!emailDomain) {
    return false;
  }

  return (
    emailDomain === companyDomain ||
    emailDomain.endsWith(
      `.${companyDomain}`
    ) ||
    companyDomain.endsWith(
      `.${emailDomain}`
    )
  );
}

async function buildProfile(
  dossier,
  icp,
  enrichmentCompany
) {
  const findings =
    dossier.findings || {};

  const description = getStrongestFinding(
    findings,
    'description'
  );

  const industry = getStrongestFinding(
    findings,
    'industry'
  );

  const city = getStrongestFinding(
    findings,
    'city'
  );

  const country = getStrongestFinding(
    findings,
    'country'
  );

  const businessEmail =
    getStrongestFinding(
      findings,
      'business_email'
    );

  const phone = getStrongestFinding(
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
        dossier.findings?.website?.value
    );

  const domain = extractDomain(
    dossier.website || officialWebsite
  );

  let companyName =
    dossier.company_name;

  const domainName =
    createNameFromDomain(domain);

  if (
    !companyName ||
    isGenericCompanyName(companyName)
  ) {
    companyName =
      domainName || companyName;
  }

  if (
    companyName &&
    companyName.length > 60
  ) {
    companyName =
      domainName || companyName;
  }

  if (
    companyName &&
    /\b(best|top|list|directory|rankings?|compare)\b/i.test(
      companyName
    ) &&
    domainName
  ) {
    companyName = domainName;
  }

  let normalizedEmail = null;
  let emailStatus = 'not_found';
  let emailValidation = null;

  const candidateEmail =
    businessEmail &&
    isValidEmail(businessEmail.value) &&
    !isMaskedEmail(businessEmail.value)
      ? businessEmail.value
          .trim()
          .toLowerCase()
      : null;

  if (candidateEmail) {
    if (
      isObviousJunkEmail(
        candidateEmail
      )
    ) {
      console.log(
        '[ProfileBuilder] Obvious junk email rejected',
        {
          company_name:
            dossier.company_name,

          email: candidateEmail
        }
      );
    } else if (
      isCompanyDomainEmail(
        candidateEmail,
        domain
      )
    ) {
      normalizedEmail =
        candidateEmail;

      emailStatus = 'source_found';
    } else {
      try {
        emailValidation =
          await validateEmailWithAI({
            email: candidateEmail,

            companyName:
              dossier.company_name,

            companyWebsite:
              officialWebsite,

            emailSourceUrl:
              businessEmail.source_url,

            evidence:
              businessEmail.evidence
          });

        const isValid =
          emailValidation.isValid ===
          true;

        const confidence =
          emailValidation.confidence;

        if (
          isValid &&
          confidence >= 0.7
        ) {
          normalizedEmail =
            candidateEmail;

          emailStatus =
            confidence >= 0.9
              ? 'ai_validated'
              : 'source_found';
        } else {
          console.log(
            '[ProfileBuilder] Uncertain email rejected by AI',
            {
              company_name:
                dossier.company_name,

              email: candidateEmail,

              reason:
                emailValidation.reason
            }
          );
        }
      } catch (error) {
        console.warn(
          '[ProfileBuilder] AI email validation failed',
          {
            company_name:
              dossier.company_name,

            email: candidateEmail,

            error: error.message
          }
        );
      }
    }
  }

  let normalizedPhone = normalizePhone(
    phone?.value,
    country?.value
  );

  let emailSourceUrl =
    businessEmail?.source_url || null;

  let phoneSourceUrl =
    phone?.source_url || null;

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
    ) &&
    !isMaskedEmail(
      enrichmentCompany.email
    )
  ) {
    const enrichmentCandidateEmail =
      enrichmentCompany.email
        .trim()
        .toLowerCase();

    if (
      isObviousJunkEmail(
        enrichmentCandidateEmail
      )
    ) {
      console.log(
        '[ProfileBuilder] Obvious junk enrichment email rejected',
        {
          company_name:
            dossier.company_name,

          email:
            enrichmentCandidateEmail
        }
      );
    } else if (
      isCompanyDomainEmail(
        enrichmentCandidateEmail,
        domain
      )
    ) {
      normalizedEmail =
        enrichmentCandidateEmail;

      emailSourceUrl =
        enrichmentCompany
          .emailSourceUrl || null;

      emailStatus = 'source_found';

      enrichmentStatus =
        enrichmentCompany
          .enrichment_status ||
        'email_added';
    } else {
      try {
        const enrichmentEmailValidation =
          await validateEmailWithAI({
            email:
              enrichmentCandidateEmail,

            companyName:
              dossier.company_name,

            companyWebsite:
              officialWebsite,

            emailSourceUrl:
              enrichmentCompany
                .emailSourceUrl,

            evidence:
              enrichmentCompany
                .emailEvidence || ''
          });

        const isValid =
          enrichmentEmailValidation
            .isValid === true;

        const confidence =
          enrichmentEmailValidation
            .confidence;

        if (
          isValid &&
          confidence >= 0.7
        ) {
          normalizedEmail =
            enrichmentCandidateEmail;

          emailSourceUrl =
            enrichmentCompany
              .emailSourceUrl || null;

          emailStatus =
            confidence >= 0.9
              ? 'ai_validated'
              : 'source_found';

          enrichmentStatus =
            enrichmentCompany
              .enrichment_status ||
            'email_added';
        } else {
          console.log(
            '[ProfileBuilder] Uncertain enrichment email rejected by AI',
            {
              company_name:
                dossier.company_name,

              email:
                enrichmentCandidateEmail,

              reason:
                enrichmentEmailValidation
                  .reason
            }
          );
        }
      } catch (error) {
        console.warn(
          '[ProfileBuilder] AI enrichment email validation failed',
          {
            company_name:
              dossier.company_name,

            email:
              enrichmentCandidateEmail,

            error: error.message
          }
        );
      }
    }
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

  const supportingUrls = Array.from(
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

  recordField('industry', industry);

  recordField('city', city);

  recordField('country', country);

  if (normalizedEmail) {
    fieldSources.business_email =
      emailSourceUrl;

    fieldEvidence.business_email =
      `Business email found: ${normalizedEmail}`;

    fieldConfidence.business_email =
      emailValidation?.confidence ||
      businessEmail?.confidence ||
      0.7;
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
        company_name: companyName,
        icp_match_evidence:
          icpMatchEvidence
      },
      icp
    );

  const companyDescription =
    buildCompanyDescription(
      {
        ...dossier,
        company_name: companyName
      },
      description,
      industry,
      city,
      country,
      officialWebsite,
      supportingUrls
    );

  const companySummary =
    buildCompanySummary(
      companyName,
      description,
      industry,
      city,
      country,
      whyItMatches
    );

  const missingRequiredFields = [];

  if (!companyName) {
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
    missingRequiredFields.push('city');
  }

  if (!country?.value) {
    missingRequiredFields.push(
      'country'
    );
  }

  if (!normalizedEmail && !normalizedPhone) {
    missingRequiredFields.push(
      'direct_contact'
    );
  }

  if (!whyItMatches) {
    missingRequiredFields.push(
      'why_it_matches'
    );
  }

  if (supportingUrls.length === 0) {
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
    missingRequiredFields.length === 0
      ? 'ready_for_validation'
      : 'incomplete';

  return {
    candidate_id:
      dossier.candidate_id || null,

    canonical_company_id:
      dossier.canonical_company_id ||
      null,

    company_name: companyName,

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

    why_it_matches: whyItMatches,

    supporting_urls: supportingUrls,

    last_verified:
      dossier.researched_at || null,

    profile_status: profileStatus,

    missing_required_fields:
      missingRequiredFields,

    internal: {
      research_status:
        dossier.research_status ||
        'unknown',

      contact_enrichment_status:
        enrichmentStatus,

      email_validation:
        emailValidation
          ? {
              isValid:
                emailValidation.isValid,

              confidence:
                emailValidation.confidence,

              emailType:
                emailValidation.emailType,

              reason:
                emailValidation.reason
            }
          : null,

      field_sources: fieldSources,

      field_evidence: fieldEvidence,

      field_confidence:
        fieldConfidence,

      extraction_version:
        'layer8_v9_tiered_email_validation'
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
        dossierCount: dossiers.length,
        hasIcp: Boolean(icp),
        hasContactEnrichment:
          enrichmentLookup.size > 0
      }
    );

    if (!Array.isArray(dossiers)) {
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

    const validDossiers = dossiers
      .filter(validateDossier)
      .filter(shouldBuildProfile);

    console.log(
      '[ProfileBuilder] Valid dossiers after validation',
      {
        inputDossiers:
          dossiers.length,
        validDossiers:
          validDossiers.length
      }
    );

    if (validDossiers.length === 0) {
      return {
        status: 'ready',
        code: 'NO_PROFILES',
        profileCount: 0,
        readyForValidationCount: 0,
        incompleteCount: 0
      };
    }

    const profiles = [];

    for (const dossier of validDossiers) {
      const officialWebsite =
        normalizeWebsite(
          dossier.website ||
            dossier.findings?.website
              ?.value
        );

      let aiNameResult = null;

      try {
        aiNameResult =
          await resolveCompanyNameWithAI(
            dossier,
            officialWebsite
          );
      } catch (error) {
        console.warn(
          '[ProfileBuilder] AI company-name resolution failed',
          {
            company_name:
              dossier.company_name,

            website: officialWebsite,

            error: error.message
          }
        );
      }

      if (
        aiNameResult &&
        aiNameResult.isCompany === false
      ) {
        console.log(
          '[ProfileBuilder] AI rejected non-company source',
          {
            company_name:
              dossier.company_name,

            website: officialWebsite,

            reason:
              aiNameResult.reason
          }
        );

        continue;
      }

      if (
        aiNameResult?.companyName
      ) {
        dossier.company_name =
          aiNameResult.companyName;
      }

      const enrichmentCompany =
        findEnrichmentCompany(
          enrichmentLookup,
          dossier
        );

      const profile =
        await buildProfile(
          dossier,
          icp,
          enrichmentCompany
        );

      profiles.push(profile);
    }

    const readyForValidation =
      profiles.filter(
        profile =>
          profile.profile_status ===
          'ready_for_validation'
      );

    const incomplete = profiles.filter(
      profile =>
        profile.profile_status ===
        'incomplete'
    );

    const result = {
      jobId: job.jobId,
      status:
        'profile_building_complete',
      profile_summary: {
        input_dossiers:
          dossiers.length,
        eligible_dossiers:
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
          dossiers.length,
        eligibleDossiers:
          validDossiers.length,
        profilesCreated:
          profiles.length,
        readyForValidation:
          readyForValidation.length,
        incomplete:
          incomplete.length
      }
    );

    await searchJobRepository.updateProfileBuilderResult(
      job.jobId,
      {
        profileBuilderResult: result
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
