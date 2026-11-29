/**
 * DeepResearcher.js
 * Layer 7: Researches approved and review candidates to build evidence-backed dossiers.
 */

const OpenAI = require('openai');

const TAVILY_API_KEY = process.env.TAVILY_API_KEY;
const TAVILY_ENDPOINT = 'https://api.tavily.com/search';

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
});

const MODEL = 'gpt-4o-mini';

const REQUEST_TIMEOUT_MS = 30000;
const MAX_RETRIES = 2;
const CONCURRENCY_LIMIT = 3;
const MAX_SEARCHES_PER_COMPANY = 4;
const MAX_EVIDENCE_LENGTH = 500;

const MARKETING_AGENCY_SIGNALS = [
  'marketing agency',
  'advertising agency',
  'digital marketing agency',
  'branding agency',
  'creative agency',
  'creative studio',
  'pr agency',
  'public relations agency',
  'media agency',
  'seo agency',
  'social media agency',
  'performance marketing agency',
  'content marketing agency',
  'inbound marketing agency',
  'growth marketing agency',
  'marketing consultancy',
  'advertising company',
  'marketing company',
  'full service marketing',
  'full-service marketing',
  'digital agency',
  'brand agency',
  'communications agency'
];

const NON_AGENCY_SIGNALS = [
  'law firm',
  'legal services',
  'attorney',
  'lawyers',
  'financial services',
  'investment association',
  'asset management',
  'hedge fund',
  'private equity',
  'venture capital',
  'bank',
  'insurance',
  'telecommunications',
  'telecom',
  'news agency',
  'news outlet',
  'newspaper',
  'media company',
  'publisher',
  'government agency',
  'government body',
  'trade promotion',
  'trade association',
  'industry association',
  'nonprofit',
  'non-profit',
  'charity',
  'university',
  'college',
  'school',
  'event organiser',
  'event organizer',
  'conference organiser',
  'conference organizer',
  'convention organiser',
  'convention organizer',
  'exhibition organiser',
  'exhibition organizer'
];

const GENERIC_NON_COMPANY_TITLES = [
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
  'search results'
];

const RESEARCH_SYSTEM_PROMPT = `
You are a careful B2B company researcher.

TASK:
Extract only facts that are explicitly supported by the provided search results.

RULES:
1. Never invent, infer, or guess information.
2. Use only information explicitly stated in the supplied search results.
3. For every extracted field, provide value, confidence, source_url, and evidence.
4. If a field is not supported, return null for value and 0 for confidence.
5. Prefer the company's official website over directories.
6. For business_email, only accept an email explicitly shown in a source.
7. Do not treat a generic Gmail, Yahoo, or Outlook address as official unless it is the only publicly listed business contact.
8. For employee_count, return a number only if a source explicitly states an employee count or range.
9. For why_it_matches, explain ICP fit using only evidence found in the search results.
10. Do not include unsupported claims in icp_match_evidence.
11. Do not include URLs that do not appear in the supplied search results.
12. For supporting_sources, return between 2 and 6 of the most relevant and credible URLs from the supplied search results.
13. Prioritize the official website, contact page, product page, pricing page, about page, LinkedIn company page, and credible third-party sources.
14. Do not return duplicate URLs.
15. Do not return social-media posts, unrelated articles, or low-quality directory pages unless they directly support an extracted field.
16. For icp_match_evidence, return 2 to 5 short, specific statements explaining why the company matches the ICP.
17. Each statement must be based only on evidence found in the supplied search results.
18. Each statement should mention the specific capability, location, industry, customer segment, pricing model, or company-size evidence when available.
19. Do not use vague statements such as "matches the ICP" without explaining why.
20. Do not claim a company is a good fit unless the supplied search results explicitly support it.
21. For each ICP-match statement, identify the source URL that supports it when possible.
22. If the candidate is not a real company, or is not a marketing/advertising agency, set is_valid_marketing_agency to false.
23. FOR PHONE NUMBERS: Only extract actual telephone numbers explicitly labeled as phone/tel/mobile/call. NEVER extract dates (2024-08-28, 28/08/2024), years, timestamps, version numbers, or IDs as phone numbers. If unsure whether a digit sequence is a phone or a date, return null.

Return only valid JSON using this exact schema:
{
  "is_valid_marketing_agency": true,
  "company_type": "string or null",
  "description": {
    "value": "string or null",
    "confidence": 0,
    "source_url": "string or null",
    "evidence": "string"
  },
  "industry": {
    "value": "string or null",
    "confidence": 0,
    "source_url": "string or null",
    "evidence": "string"
  },
  "city": {
    "value": "string or null",
    "confidence": 0,
    "source_url": "string or null",
    "evidence": "string"
  },
  "country": {
    "value": "string or null",
    "confidence": 0,
    "source_url": "string or null",
    "evidence": "string"
  },
  "business_email": {
    "value": "string or null",
    "confidence": 0,
    "source_url": "string or null",
    "evidence": "string"
  },
  "phone": {
    "value": "string or null",
    "confidence": 0,
    "source_url": "string or null",
    "evidence": "string"
  },
  "employee_count": {
    "value": "number or null",
    "confidence": 0,
    "source_url": "string or null",
    "evidence": "string"
  },
  "icp_match_evidence": ["string"],
  "supporting_sources": ["string"]
}
`;

function normalizeDomain(value) {
  if (!value || typeof value !== 'string') {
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

function isValidEmail(email) {
  if (typeof email !== 'string') {
    return false;
  }

  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
    email
  );
}

// ─── NEW: Strict Phone Validation ─────────────────────────────────────
function isValidPhone(value) {
  if (!value || typeof value !== 'string') return false;

  // STEP 1: Detect date patterns with separators (- / .)
  const datePatterns = [
    /\b(19|20)\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\b/,
    /\b\d{1,2}[-/.]\d{1,2}[-/.](19|20)\d{2}\b/
  ];

  for (const pattern of datePatterns) {
    if (pattern.test(value)) return false;
  }

  // STEP 1b: NEW - Detect SPACE-separated dates like "02 2026 15"
  const spaceDatePatterns = [
    /\b\d{1,2}\s+(19|20)\d{2}\s+\d{1,2}\b/,
    /\b(19|20)\d{2}\s+\d{1,2}\s+\d{1,2}\b/,
    /\b\d{1,2}\s+\d{1,2}\s+(19|20)\d{2}\b/
  ];

  for (const pattern of spaceDatePatterns) {
    if (pattern.test(value)) return false;
  }

  // STEP 1c: NEW - Catch year-like groups surrounded by short numbers
  // "02 2026 15" has a 4-digit year (2026) with tiny groups around it
  const digitGroups = value.trim().match(/\d+/g) || [];
  const totalDigits = digitGroups.reduce((sum, g) => sum + g.length, 0);

  if (totalDigits <= 10) {
    for (const group of digitGroups) {
      if (group.length === 4 && /^(19|20)\d{2}$/.test(group)) {
        const otherGroups = digitGroups.filter(g => g !== group);
        if (otherGroups.length > 0 && otherGroups.every(g => g.length <= 2)) {
          return false;
        }
      }
    }
  }

  // STEP 2: Strip to digits for structural checks
  const digits = value.replace(/\D/g, '');

  // E.164 standard: 7-15 digits
  if (digits.length < 7 || digits.length > 15) return false;

  // STEP 3: Block compact dates
  if (/^(19|20)\d{6}$/.test(digits)) return false;
  if (digits.length === 8 && /(19|20)\d{2}$/.test(digits)) return false;

  // STEP 4: Block placeholders
  if (/^(\d)\1{6,}$/.test(digits)) return false;
  if (/^0+$/.test(digits)) return false;

  let usDigits = digits;
  if (digits.length === 11 && digits.startsWith('1')) {
    usDigits = digits.slice(1);
  }
  if (/^\d{3}555\d{4}$/.test(usDigits)) return false;
  if (/^555\d{4,}$/.test(digits)) return false;
  if (/^1234567/.test(digits)) return false;

  return true;
}

function isValidUrl(url) {
  if (typeof url !== 'string') {
    return false;
  }

  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

function truncateEvidence(value) {
  if (typeof value !== 'string') {
    return '';
  }

  return value.slice(
    0,
    MAX_EVIDENCE_LENGTH
  );
}

function normalizeConfidence(value) {
  const confidence = Number(value);

  if (!Number.isFinite(confidence)) {
    return 0;
  }

  return Math.min(
    Math.max(confidence, 0),
    1
  );
}

function normalizeText(value) {
  if (typeof value !== 'string') {
    return '';
  }

  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function containsAnyPhrase(text, phrases) {
  const normalizedText = normalizeText(text);

  if (!normalizedText) {
    return false;
  }

  return phrases.some(phrase => {
    const normalizedPhrase = normalizeText(phrase);

    if (!normalizedPhrase) {
      return false;
    }

    return normalizedText.includes(
      normalizedPhrase
    );
  });
}

function isGenericNonCompanyTitle(candidate) {
  const companyName = normalizeText(
    candidate.company_name
  );

  if (!companyName) {
    return true;
  }

  return GENERIC_NON_COMPANY_TITLES.some(
    title =>
      companyName === normalizeText(title)
  );
}

function isInvalidCandidate(candidate) {
  const searchableText = [
    candidate.company_name,
    candidate.description,
    candidate.industry,
    candidate.source_snippet
  ]
    .filter(Boolean)
    .join(' ');

  if (isGenericNonCompanyTitle(candidate)) {
    return {
      invalid: true,
      reason: 'generic_non_company_title'
    };
  }

  if (
    containsAnyPhrase(
      searchableText,
      NON_AGENCY_SIGNALS
    )
  ) {
    return {
      invalid: true,
      reason: 'company_type_not_icp_match'
    };
  }

  return {
    invalid: false,
    reason: null
  };
}

function normalizeFinding(finding) {
  if (
    !finding ||
    typeof finding !== 'object'
  ) {
    return {
      value: null,
      confidence: 0,
      source_url: null,
      evidence: ''
    };
  }

  const value = finding.value ?? null;
  const sourceUrl =
    finding.source_url ?? null;

  return {
    value,
    confidence: normalizeConfidence(
      finding.confidence
    ),
    source_url: isValidUrl(sourceUrl)
      ? sourceUrl
      : null,
    evidence: truncateEvidence(
      finding.evidence
    )
  };
}

function validateFindings(
  findings,
  allowedSourceUrls,
  officialWebsiteUrl
) {
  if (
    !findings ||
    typeof findings !== 'object'
  ) {
    return null;
  }

  const normalized = {
    is_valid_marketing_agency:
      findings.is_valid_marketing_agency ===
      true,
    company_type:
      typeof findings.company_type ===
      'string'
        ? findings.company_type
        : null,
    description: normalizeFinding(
      findings.description
    ),
    industry: normalizeFinding(
      findings.industry
    ),
    city: normalizeFinding(
      findings.city
    ),
    country: normalizeFinding(
      findings.country
    ),
    business_email: normalizeFinding(
      findings.business_email
    ),
    phone: normalizeFinding(
      findings.phone
    ),
    employee_count: normalizeFinding(
      findings.employee_count
    )
  };

  if (
    normalized.business_email.value &&
    !isValidEmail(
      normalized.business_email.value
    )
  ) {
    normalized.business_email = {
      value: null,
      confidence: 0,
      source_url: null,
      evidence:
        'Email failed validation.'
    };
  }

  if (
    normalized.business_email
      .source_url &&
    !allowedSourceUrls.has(
      normalized.business_email
        .source_url
    )
  ) {
    normalized.business_email.source_url =
      null;
    normalized.business_email.confidence = 0;
  }

  // ── NEW: Strict phone validation ────────────────────────────────
  if (
    normalized.phone.value &&
    !isValidPhone(normalized.phone.value)
  ) {
    console.log(
      '[DeepResearcher] Phone REJECTED by validation',
      {
        raw_phone: normalized.phone.value,
        reason: 'date_or_placeholder_or_invalid_length'
      }
    );

    normalized.phone = {
      value: null,
      confidence: 0,
      source_url: null,
      evidence:
        'Phone failed validation: detected as date, placeholder, or invalid format.'
    };
  }

  if (
    normalized.phone.source_url &&
    !allowedSourceUrls.has(
      normalized.phone.source_url
    )
  ) {
    normalized.phone.source_url = null;
    normalized.phone.confidence = 0;
  }

  const icpMatchEvidence = Array.isArray(
    findings.icp_match_evidence
  )
    ? findings.icp_match_evidence
        .filter(
          item => typeof item === 'string'
        )
        .slice(0, 10)
    : [];

  let supportingSources = Array.isArray(
    findings.supporting_sources
  )
    ? findings.supporting_sources
        .filter(url => isValidUrl(url))
        .filter(url =>
          allowedSourceUrls.has(url)
        )
        .slice(0, 10)
    : [];

  if (
    officialWebsiteUrl &&
    !supportingSources.includes(
      officialWebsiteUrl
    )
  ) {
    supportingSources = [
      officialWebsiteUrl,
      ...supportingSources
    ];
  }

  supportingSources = Array.from(
    new Set(supportingSources)
  ).slice(0, 6);

  return {
    ...normalized,
    icp_match_evidence:
      icpMatchEvidence,
    supporting_sources:
      supportingSources
  };
}

function getResearchStatus(findings) {
  if (!findings) {
    return 'failed';
  }

  if (
    findings.is_valid_marketing_agency ===
    false
  ) {
    return 'rejected';
  }

  const hasDescription = Boolean(
    findings.description.value
  );

  const hasIndustry = Boolean(
    findings.industry.value
  );

  const hasCity = Boolean(
    findings.city.value
  );

  const hasCountry = Boolean(
    findings.country.value
  );

  const hasEmail = Boolean(
    findings.business_email.value
  );

  const hasSources =
    findings.supporting_sources.length > 0;

  const hasIcpEvidence =
    findings.icp_match_evidence.length > 0;

  const hasAgencySignal = containsAnyPhrase(
    [
      findings.description.value,
      findings.industry.value,
      findings.company_type
    ]
      .filter(Boolean)
      .join(' '),
    MARKETING_AGENCY_SIGNALS
  );

  const coreFieldsFound =
    hasDescription &&
    hasIndustry &&
    hasCity &&
    hasCountry &&
    hasSources;

  if (
    coreFieldsFound &&
    hasEmail &&
    hasIcpEvidence &&
    hasAgencySignal
  ) {
    return 'completed';
  }

  if (
    hasDescription ||
    hasIndustry ||
    hasCity ||
    hasCountry
  ) {
    return 'partial';
  }

  return 'needs_more_research';
}

async function fetchWithTimeout(
  url,
  options
) {
  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    REQUEST_TIMEOUT_MS
  );

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function runTavilySearch(payload) {
  let attempt = 0;

  while (attempt <= MAX_RETRIES) {
    try {
      const response =
        await fetchWithTimeout(
          TAVILY_ENDPOINT,
          {
            method: 'POST',
            headers: {
              'Content-Type':
                'application/json',
              Authorization: `Bearer ${TAVILY_API_KEY}`
            },
            body: JSON.stringify(payload)
          }
        );

      if (response.ok) {
        const data =
          await response.json();

        return data.results || [];
      }

      const retryable =
        response.status === 429 ||
        response.status >= 500;

      if (
        !retryable ||
        attempt === MAX_RETRIES
      ) {
        return [];
      }

      attempt++;

      await new Promise(resolve =>
        setTimeout(
          resolve,
          1000 * attempt
        )
      );
    } catch {
      attempt++;

      if (attempt > MAX_RETRIES) {
        return [];
      }

      await new Promise(resolve =>
        setTimeout(
          resolve,
          1000 * attempt
        )
      );
    }
  }

  return [];
}

function buildSearchQueries(
  candidate,
  icp
) {
  const companyName =
    candidate.company_name;

  const domain = candidate.domain;

  const officialDomain = domain ? [domain] : [];

  const queries = [
    {
      name: 'official_company',
      query: `${companyName} about services industry`,
      include_domains: officialDomain
    },
    {
      name: 'official_contact',
      query: `${companyName} contact email phone location address`,
      include_domains: officialDomain
    },
    {
      name: 'official_product_pricing',
      query: `${companyName} product pricing features`,
      include_domains: officialDomain
    }
  ];

  if (
    icp?.firmographics?.company_size
      ?.requirement === 'must_have'
  ) {
    queries.push({
      name: 'employee_count',
      query: `${companyName} employees company size LinkedIn`,
      include_domains: []
    });
  }

  return queries.slice(
    0,
    MAX_SEARCHES_PER_COMPANY
  );
}

async function researchCandidate(
  candidate,
  icp
) {
  const invalidCheck =
    isInvalidCandidate(candidate);

  if (invalidCheck.invalid) {
    return {
      ...candidate,
      research_status: 'rejected',
      failure_reason:
        invalidCheck.reason,
      findings: null,
      search_logs: [],
      researched_at:
        new Date().toISOString()
    };
  }

  if (
    candidate.screening_decision ===
      'rejected' ||
    candidate.screening_decision ===
      'needs_more_data'
  ) {
    return {
      ...candidate,
      research_status: 'rejected',
      failure_reason:
        'candidate_not_approved_for_research',
      findings: null,
      search_logs: [],
      researched_at:
        new Date().toISOString()
    };
  }

  const domain = normalizeDomain(
    candidate.domain || candidate.website
  );

  if (!domain) {
    return {
      ...candidate,
      research_status: 'failed',
      failure_reason:
        'missing_or_invalid_website_domain',
      findings: null,
      researched_at:
        new Date().toISOString()
    };
  }

  const officialWebsiteUrl =
    `https://${domain}`;

  const queries = buildSearchQueries(
    candidate,
    icp
  );

  const allResults = [];
  const searchLogs = [];

  const searchPromises = queries.map(
    async queryConfig => {
      const results =
        await runTavilySearch({
          query: queryConfig.query,
          max_results: 5,
          search_depth: 'basic',
          include_raw_content: false,
          include_domains:
            queryConfig.include_domains
        });

      searchLogs.push({
        query_name: queryConfig.name,
        query: queryConfig.query,
        result_count: results.length
      });

      return results;
    }
  );

  const resultGroups =
    await Promise.all(searchPromises);

  for (const results of resultGroups) {
    allResults.push(...results);
  }

  if (allResults.length === 0) {
    return {
      ...candidate,
      research_status:
        'needs_more_research',
      failure_reason:
        'no_search_results',
      findings: null,
      search_logs: searchLogs,
      researched_at:
        new Date().toISOString()
    };
  }

  const allowedSourceUrls = new Set(
    allResults.map(result => result.url)
  );

  allowedSourceUrls.add(
    officialWebsiteUrl
  );

  const searchContext = allResults.map(
    result => ({
      title: result.title,
      url: result.url,
      content: result.content
    })
  );

  try {
    const completion =
      await openai.chat.completions.create({
        model: MODEL,
        temperature: 0,
        response_format: {
          type: 'json_object'
        },
        messages: [
          {
            role: 'system',
            content: RESEARCH_SYSTEM_PROMPT
          },
          {
            role: 'user',
            content: `Company: ${candidate.company_name}
Official domain: ${domain}
Official website: ${officialWebsiteUrl}
ICP context: ${JSON.stringify(
              icp.firmographics
            )}

Search results:
${JSON.stringify(searchContext)}

Important:
- Determine whether this is a real company and whether it is a marketing/advertising agency.
- If it is an event page, news page, directory, association, law firm, government body, news agency, or non-marketing company, set is_valid_marketing_agency to false.
- Include the official website in supporting_sources.
- Include the contact page in supporting_sources if it appears in the search results.
- Include the product or pricing page in supporting_sources if it appears in the search results.
- Use the exact URL from the search result that supports each extracted field.

Create 2 to 5 specific reasons why this company matches the ICP.
Each reason must be supported by a search result.
Mention the exact capability, location, industry, customer segment, pricing model, or company size when available.
Do not make unsupported claims.
Use the exact URL from the search result that supports each reason.`
          }
        ]
      });

    const rawFindings = JSON.parse(
      completion.choices?.[0]?.message
        ?.content || '{}'
    );

    console.log(
      '[DeepResearcher] Raw AI findings',
      {
        company: candidate.company_name,
        rawFindings
      }
    );

    const findings = validateFindings(
      rawFindings,
      allowedSourceUrls,
      officialWebsiteUrl
    );

    const researchStatus =
      getResearchStatus(findings);

    console.log(
      '[DeepResearcher] Validated findings',
      {
        company: candidate.company_name,
        researchStatus,
        isValidMarketingAgency:
          findings?.is_valid_marketing_agency,
        icpMatchEvidenceCount:
          findings?.icp_match_evidence
            ?.length || 0,
        supportingSources:
          findings?.supporting_sources ||
          [],
        fieldSources: {
          description:
            findings?.description
              ?.source_url || null,
          industry:
            findings?.industry
              ?.source_url || null,
          city:
            findings?.city?.source_url ||
            null,
          country:
            findings?.country
              ?.source_url || null,
          business_email:
            findings?.business_email
              ?.source_url || null,
          phone:
            findings?.phone
              ?.source_url || null,
          employee_count:
            findings?.employee_count
              ?.source_url || null
        }
      }
    );

    return {
      ...candidate,
      research_status: researchStatus,
      findings,
      search_logs: searchLogs,
      researched_at:
        new Date().toISOString()
    };
  } catch (error) {
    console.error(
      '[DeepResearcher] AI extraction failed',
      {
        company: candidate.company_name,
        error: error.message
      }
    );

    return {
      ...candidate,
      research_status: 'partial',
      failure_reason:
        'ai_extraction_failed',
      findings: null,
      search_logs: searchLogs,
      researched_at:
        new Date().toISOString()
    };
  }
}

async function runWithConcurrency(
  items,
  worker,
  limit
) {
  const results = [];
  let index = 0;

  async function runNext() {
    while (index < items.length) {
      const currentIndex = index++;

      results[currentIndex] = await worker(
        items[currentIndex]
      );
    }
  }

  await Promise.all(
    Array.from(
      {
        length: Math.min(
          limit,
          items.length
        )
      },
      runNext
    )
  );

  return results;
}

class DeepResearcher {
  static async research(
    job,
    dependencies = {}
  ) {
    const {
      searchHistoryRepository
    } = dependencies;

    if (!searchHistoryRepository) {
      throw new Error(
        'searchHistoryRepository is required.'
      );
    }

    const approvedCandidates =
      job?.screeningResult
        ?.research_candidates || [];

    const reviewCandidates =
      job?.screeningResult
        ?.review_candidates || [];

    const candidates = [
      ...approvedCandidates,
      ...reviewCandidates
    ];

    const icp = job?.icp;

    console.log(
      '[DeepResearcher] research() called',
      {
        jobId: job?.jobId,
        approvedCandidates:
          approvedCandidates.length,
        reviewCandidates:
          reviewCandidates.length,
        totalCandidates:
          candidates.length,
        hasIcp: Boolean(icp)
      }
    );

    if (!Array.isArray(candidates)) {
      return {
        status: 'failed',
        code:
          'INVALID_RESEARCH_CANDIDATES',
        message:
          'Research candidates must be an array.'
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

    if (candidates.length === 0) {
      const emptyResult = {
        jobId: job.jobId,
        status: 'research_complete',
        research_summary: {
          input_candidates: 0,
          completed: 0,
          partial: 0,
          needs_more_research: 0,
          rejected: 0,
          failed: 0
        },
        research_dossiers: [],
        updatedAt:
          new Date().toISOString()
      };

      await searchHistoryRepository.updateResearchResult(
        job.jobId,
        {
          researchResult: emptyResult
        }
      );

      return {
        status: 'ready',
        code: 'NO_RESEARCH_CANDIDATES',
        researched_count: 0,
        completed_count: 0
      };
    }

    const dossiers =
      await runWithConcurrency(
        candidates,
        candidate =>
          researchCandidate(
            candidate,
            icp
          ),
        CONCURRENCY_LIMIT
      );

    const completed = dossiers.filter(
      dossier =>
        dossier.research_status ===
        'completed'
    ).length;

    const result = {
      jobId: job.jobId,
      status: 'research_complete',
      research_summary: {
        input_candidates:
          candidates.length,
        completed,
        partial: dossiers.filter(
          dossier =>
            dossier.research_status ===
            'partial'
        ).length,
        needs_more_research:
          dossiers.filter(
            dossier =>
              dossier.research_status ===
              'needs_more_research'
          ).length,
        rejected: dossiers.filter(
          dossier =>
            dossier.research_status ===
            'rejected'
        ).length,
        failed: dossiers.filter(
          dossier =>
            dossier.research_status ===
            'failed'
        ).length
      },
      research_dossiers: dossiers,
      updatedAt:
        new Date().toISOString()
    };

    console.log(
      '[DeepResearcher] Saving research result',
      {
        jobId: job.jobId,
        inputCandidates:
          candidates.length,
        completed,
        partial:
          result.research_summary
            .partial,
        needsMoreResearch:
          result.research_summary
            .needs_more_research,
        rejected:
          result.research_summary
            .rejected,
        failed:
          result.research_summary
            .failed
      }
    );

    await searchHistoryRepository.updateResearchResult(
      job.jobId,
      {
        researchResult: result
      }
    );

    console.log(
      '[DeepResearcher] Research result saved',
      {
        jobId: job.jobId,
        researched: dossiers.length,
        completed
      }
    );

    return {
      status: 'ready',
      code: 'RESEARCH_COMPLETE',
      researched_count:
        dossiers.length,
      completed_count: completed
    };
  }
}

module.exports = DeepResearcher;
