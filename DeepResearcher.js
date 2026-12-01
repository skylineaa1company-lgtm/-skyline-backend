// DeepResearcher.js
// Layer 5 of the Intelligence Pipeline: Core Profiling Engine.
// Researches the top 20 shortlisted candidates using exactly
// 3 budget-metered searches each (60 credits max).
// ✅ v2: adds employee_count_range + annual_revenue_range extraction.

'use strict';

const OpenAI = require('openai');

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
});

const MODEL = 'gpt-4o-mini';
const CONCURRENCY_LIMIT = 3;
const MAX_EVIDENCE_LENGTH = 500;
const SEARCHES_PER_CANDIDATE = 3;

const MARKETING_AGENCY_SIGNALS = [
  'marketing agency', 'advertising agency', 'digital marketing agency',
  'branding agency', 'creative agency', 'creative studio', 'pr agency',
  'public relations agency', 'media agency', 'seo agency',
  'social media agency', 'performance marketing agency',
  'content marketing agency', 'inbound marketing agency',
  'growth marketing agency', 'marketing consultancy',
  'advertising company', 'marketing company', 'full service marketing',
  'full-service marketing', 'digital agency', 'brand agency',
  'communications agency'
];

const NON_AGENCY_SIGNALS = [
  'law firm', 'legal services', 'attorney', 'lawyers',
  'financial services', 'investment association', 'asset management',
  'hedge fund', 'private equity', 'venture capital', 'bank',
  'insurance', 'telecommunications', 'telecom', 'news agency',
  'news outlet', 'newspaper', 'media company', 'publisher',
  'government agency', 'government body', 'trade promotion',
  'trade association', 'industry association', 'nonprofit',
  'non-profit', 'charity', 'university', 'college', 'school',
  'event organiser', 'event organizer', 'conference organiser',
  'conference organizer', 'convention organiser', 'convention organizer',
  'exhibition organiser', 'exhibition organizer'
];

const GENERIC_NON_COMPANY_TITLES = [
  'events', 'event', 'webinars', 'webinar', 'webinars and events',
  'events overview', 'news', 'articles', 'blog', 'contact',
  'about us', 'careers', 'jobs', 'directory', 'listings',
  'overview', 'search results'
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
8. For employee_count, return a number only if a source explicitly states an employee count.
9. For employee_count_range, return a string like "11-50" or "51-200" ONLY if a source explicitly states a range (e.g. LinkedIn company size, directory profile). Do not convert a single number into a range.
10. For annual_revenue_range, return a string like "$1M-$5M" ONLY if a source explicitly states revenue or a revenue range. NEVER estimate revenue from employee count. If no source states revenue, return null.
11. For why_it_matches / icp_match_evidence, explain ICP fit using only evidence found in the search results.
12. Do not include URLs that do not appear in the supplied search results.
13. For supporting_sources, return between 2 and 6 of the most relevant and credible URLs from the supplied search results.
14. Do not return duplicate URLs.
15. For icp_match_evidence, return 2 to 5 short, specific statements explaining why the company matches the ICP, each based only on evidence in the search results.
16. If the candidate is not a real company, or is not a marketing/advertising agency, set is_valid_marketing_agency to false.
17. FOR PHONE NUMBERS: Only extract actual telephone numbers explicitly labeled as phone/tel/mobile/call. NEVER extract dates, years, timestamps, version numbers, or IDs as phone numbers. If unsure, return null.

Return only valid JSON using this exact schema:
{
  "is_valid_marketing_agency": true,
  "company_type": "string or null",
  "description": { "value": "string or null", "confidence": 0, "source_url": "string or null", "evidence": "string" },
  "industry": { "value": "string or null", "confidence": 0, "source_url": "string or null", "evidence": "string" },
  "city": { "value": "string or null", "confidence": 0, "source_url": "string or null", "evidence": "string" },
  "country": { "value": "string or null", "confidence": 0, "source_url": "string or null", "evidence": "string" },
  "business_email": { "value": "string or null", "confidence": 0, "source_url": "string or null", "evidence": "string" },
  "phone": { "value": "string or null", "confidence": 0, "source_url": "string or null", "evidence": "string" },
  "employee_count": { "value": null, "confidence": 0, "source_url": "string or null", "evidence": "string" },
  "employee_count_range": { "value": "string or null", "confidence": 0, "source_url": "string or null", "evidence": "string" },
  "annual_revenue_range": { "value": "string or null", "confidence": 0, "source_url": "string or null", "evidence": "string" },
  "icp_match_evidence": ["string"],
  "supporting_sources": ["string"]
}
`;

function normalizeDomain(value) {
  if (!value || typeof value !== 'string') return null;
  try {
    const url = new URL(value.startsWith('http') ? value : `https://${value}`);
    return url.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

function isValidEmail(email) {
  if (typeof email !== 'string') return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function isValidPhone(value) {
  if (!value || typeof value !== 'string') return false;

  const datePatterns = [
    /\b(19|20)\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\b/,
    /\b\d{1,2}[-/.]\d{1,2}[-/.](19|20)\d{2}\b/
  ];
  for (const pattern of datePatterns) {
    if (pattern.test(value)) return false;
  }

  const spaceDatePatterns = [
    /\b\d{1,2}\s+(19|20)\d{2}\s+\d{1,2}\b/,
    /\b(19|20)\d{2}\s+\d{1,2}\s+\d{1,2}\b/,
    /\b\d{1,2}\s+\d{1,2}\s+(19|20)\d{2}\b/
  ];
  for (const pattern of spaceDatePatterns) {
    if (pattern.test(value)) return false;
  }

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

  const digits = value.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return false;
  if (/^(19|20)\d{6}$/.test(digits)) return false;
  if (digits.length === 8 && /(19|20)\d{2}$/.test(digits)) return false;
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
  if (typeof url !== 'string') return false;
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

function truncateEvidence(value) {
  if (typeof value !== 'string') return '';
  return value.slice(0, MAX_EVIDENCE_LENGTH);
}

function normalizeConfidence(value) {
  const confidence = Number(value);
  if (!Number.isFinite(confidence)) return 0;
  return Math.min(Math.max(confidence, 0), 1);
}

function normalizeText(value) {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function containsAnyPhrase(text, phrases) {
  const normalizedText = normalizeText(text);
  if (!normalizedText) return false;

  return phrases.some(phrase => {
    const normalizedPhrase = normalizeText(phrase);
    if (!normalizedPhrase) return false;
    return normalizedText.includes(normalizedPhrase);
  });
}

function isGenericNonCompanyTitle(candidate) {
  const companyName = normalizeText(candidate.company_name);
  if (!companyName) return true;
  return GENERIC_NON_COMPANY_TITLES.some(
    title => companyName === normalizeText(title)
  );
}

function isInvalidCandidate(candidate) {
  const searchableText = [
    candidate.company_name,
    candidate.description,
    candidate.industry,
    candidate.source_snippet
  ].filter(Boolean).join(' ');

  if (isGenericNonCompanyTitle(candidate)) {
    return { invalid: true, reason: 'generic_non_company_title' };
  }

  if (containsAnyPhrase(searchableText, NON_AGENCY_SIGNALS)) {
    return { invalid: true, reason: 'company_type_not_icp_match' };
  }

  return { invalid: false, reason: null };
}

function normalizeFinding(finding) {
  if (!finding || typeof finding !== 'object') {
    return { value: null, confidence: 0, source_url: null, evidence: '' };
  }

  const value = finding.value ?? null;
  const sourceUrl = finding.source_url ?? null;

  return {
    value,
    confidence: normalizeConfidence(finding.confidence),
    source_url: isValidUrl(sourceUrl) ? sourceUrl : null,
    evidence: truncateEvidence(finding.evidence)
  };
}

function validateFindings(findings, allowedSourceUrls, officialWebsiteUrl) {
  if (!findings || typeof findings !== 'object') return null;

  const normalized = {
    is_valid_marketing_agency: findings.is_valid_marketing_agency === true,
    company_type: typeof findings.company_type === 'string' ? findings.company_type : null,
    description: normalizeFinding(findings.description),
    industry: normalizeFinding(findings.industry),
    city: normalizeFinding(findings.city),
    country: normalizeFinding(findings.country),
    business_email: normalizeFinding(findings.business_email),
    phone: normalizeFinding(findings.phone),
    employee_count: normalizeFinding(findings.employee_count),
    employee_count_range: normalizeFinding(findings.employee_count_range),
    annual_revenue_range: normalizeFinding(findings.annual_revenue_range)
  };

  // Email validation
  if (normalized.business_email.value && !isValidEmail(normalized.business_email.value)) {
    normalized.business_email = {
      value: null, confidence: 0, source_url: null,
      evidence: 'Email failed validation.'
    };
  }

  if (
    normalized.business_email.source_url &&
    !allowedSourceUrls.has(normalized.business_email.source_url)
  ) {
    normalized.business_email.source_url = null;
    normalized.business_email.confidence = 0;
  }

  // Phone validation
  if (normalized.phone.value && !isValidPhone(normalized.phone.value)) {
    console.log('[DeepResearcher] Phone REJECTED by validation', {
      raw_phone: normalized.phone.value
    });
    normalized.phone = {
      value: null, confidence: 0, source_url: null,
      evidence: 'Phone failed validation: date, placeholder, or invalid format.'
    };
  }

  if (
    normalized.phone.source_url &&
    !allowedSourceUrls.has(normalized.phone.source_url)
  ) {
    normalized.phone.source_url = null;
    normalized.phone.confidence = 0;
  }

  // Employee count must be a number
  if (
    normalized.employee_count.value !== null &&
    typeof normalized.employee_count.value !== 'number'
  ) {
    const parsed = Number(normalized.employee_count.value);
    normalized.employee_count.value = Number.isFinite(parsed) ? parsed : null;
  }

  // Range fields must be strings matching a range-like shape
  const rangeShape = /\d+\s*[-–—to]+\s*\d+|\d+\s*\+/i;

  if (
    normalized.employee_count_range.value &&
    (typeof normalized.employee_count_range.value !== 'string' ||
      !rangeShape.test(normalized.employee_count_range.value))
  ) {
    normalized.employee_count_range = {
      value: null, confidence: 0, source_url: null,
      evidence: 'Employee range failed shape validation.'
    };
  }

  if (
    normalized.annual_revenue_range.value &&
    (typeof normalized.annual_revenue_range.value !== 'string' ||
      !/\d/.test(normalized.annual_revenue_range.value))
  ) {
    normalized.annual_revenue_range = {
      value: null, confidence: 0, source_url: null,
      evidence: 'Revenue range failed shape validation.'
    };
  }

  // Source-URL allowlist enforcement for the new fields
  for (const fieldName of ['employee_count_range', 'annual_revenue_range']) {
    const f = normalized[fieldName];
    if (f.source_url && !allowedSourceUrls.has(f.source_url)) {
      f.source_url = null;
      f.confidence = 0;
    }
  }

  const icpMatchEvidence = Array.isArray(findings.icp_match_evidence)
    ? findings.icp_match_evidence.filter(item => typeof item === 'string').slice(0, 10)
    : [];

  let supportingSources = Array.isArray(findings.supporting_sources)
    ? findings.supporting_sources
        .filter(url => isValidUrl(url))
        .filter(url => allowedSourceUrls.has(url))
        .slice(0, 10)
    : [];

  if (officialWebsiteUrl && !supportingSources.includes(officialWebsiteUrl)) {
    supportingSources = [officialWebsiteUrl, ...supportingSources];
  }

  supportingSources = Array.from(new Set(supportingSources)).slice(0, 6);

  return {
    ...normalized,
    icp_match_evidence: icpMatchEvidence,
    supporting_sources: supportingSources
  };
}

function getResearchStatus(findings) {
  if (!findings) return 'failed';
  if (findings.is_valid_marketing_agency === false) return 'rejected';

  const hasDescription = Boolean(findings.description.value);
  const hasIndustry = Boolean(findings.industry.value);
  const hasCity = Boolean(findings.city.value);
  const hasCountry = Boolean(findings.country.value);
  const hasEmail = Boolean(findings.business_email.value);
  const hasSources = findings.supporting_sources.length > 0;
  const hasIcpEvidence = findings.icp_match_evidence.length > 0;

  const hasAgencySignal = containsAnyPhrase(
    [findings.description.value, findings.industry.value, findings.company_type]
      .filter(Boolean).join(' '),
    MARKETING_AGENCY_SIGNALS
  );

  const coreFieldsFound =
    hasDescription && hasIndustry && hasCity && hasCountry && hasSources;

  if (coreFieldsFound && hasEmail && hasIcpEvidence && hasAgencySignal) {
    return 'completed';
  }

  if (hasDescription || hasIndustry || hasCity || hasCountry) {
    return 'partial';
  }

  return 'needs_more_research';
}

/**
 * The 3 metered searches per candidate:
 * 1. Official identity + services + location
 * 2. Contact details (email/phone)
 * 3. Scale signals (team size, revenue, leadership hints)
 */
function buildSearchQueries(candidate) {
  const companyName = candidate.company_name;
  const domain = candidate.domain;
  const officialDomain = domain ? [domain] : [];

  return [
    {
      name: 'official_identity',
      query: `${companyName} about services industry location`,
      includeDomains: officialDomain
    },
    {
      name: 'official_contact',
      query: `${companyName} contact email phone address`,
      includeDomains: officialDomain
    },
    {
      name: 'scale_signals',
      query: `"${companyName}" employees team size revenue`,
      includeDomains: []
    }
  ].slice(0, SEARCHES_PER_CANDIDATE);
}

async function researchCandidate(candidate, icp, budget) {
  const invalidCheck = isInvalidCandidate(candidate);

  if (invalidCheck.invalid) {
    return {
      ...candidate,
      research_status: 'rejected',
      failure_reason: invalidCheck.reason,
      findings: null,
      search_logs: [],
      researched_at: new Date().toISOString()
    };
  }

  const domain = normalizeDomain(candidate.domain || candidate.website);

  if (!domain) {
    return {
      ...candidate,
      research_status: 'failed',
      failure_reason: 'missing_or_invalid_website_domain',
      findings: null,
      researched_at: new Date().toISOString()
    };
  }

  const officialWebsiteUrl = `https://${domain}`;
  const queries = buildSearchQueries(candidate);

  const allResults = [];
  const searchLogs = [];

  // ✅ All searches metered through the budget ledger.
  for (const queryConfig of queries) {
    const response = await budget.runSearch({
      query: queryConfig.query,
      phase: 'core_profiling',
      includeDomains: queryConfig.includeDomains,
      maxResults: 5
    });

    searchLogs.push({
      query_name: queryConfig.name,
      query: queryConfig.query,
      result_count: response.results.length,
      refused: Boolean(response.refused)
    });

    allResults.push(...response.results);
  }

  if (allResults.length === 0) {
    return {
      ...candidate,
      research_status: 'needs_more_research',
      failure_reason: 'no_search_results',
      findings: null,
      search_logs: searchLogs,
      researched_at: new Date().toISOString()
    };
  }

  const allowedSourceUrls = new Set(allResults.map(result => result.url));
  allowedSourceUrls.add(officialWebsiteUrl);

  const searchContext = allResults.map(result => ({
    title: result.title,
    url: result.url,
    content: result.content
  }));

  try {
    const completion = await openai.chat.completions.create({
      model: MODEL,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: RESEARCH_SYSTEM_PROMPT },
        {
          role: 'user',
          content: `Company: ${candidate.company_name}
Official domain: ${domain}
Official website: ${officialWebsiteUrl}
ICP context: ${JSON.stringify(icp.firmographics)}

Search results:
${JSON.stringify(searchContext)}

Important:
- Determine whether this is a real company and whether it is a marketing/advertising agency.
- If it is an event page, news page, directory, association, law firm, government body, or non-marketing company, set is_valid_marketing_agency to false.
- Include the official website in supporting_sources.
- Use the exact URL from the search result that supports each extracted field.
- employee_count_range and annual_revenue_range: ONLY if explicitly stated in a source. Otherwise null.

Create 2 to 5 specific reasons why this company matches the ICP, each supported by a search result.`
        }
      ]
    });

    const rawFindings = JSON.parse(
      completion.choices?.[0]?.message?.content || '{}'
    );

    const findings = validateFindings(rawFindings, allowedSourceUrls, officialWebsiteUrl);
    const researchStatus = getResearchStatus(findings);

    console.log('[DeepResearcher] Validated findings', {
      company: candidate.company_name,
      researchStatus,
      employeeRange: findings?.employee_count_range?.value || null,
      revenueRange: findings?.annual_revenue_range?.value || null
    });

    return {
      ...candidate,
      research_status: researchStatus,
      findings,
      search_logs: searchLogs,
      researched_at: new Date().toISOString()
    };
  } catch (error) {
    console.error('[DeepResearcher] AI extraction failed', {
      company: candidate.company_name,
      error: error.message
    });

    return {
      ...candidate,
      research_status: 'partial',
      failure_reason: 'ai_extraction_failed',
      findings: null,
      search_logs: searchLogs,
      researched_at: new Date().toISOString()
    };
  }
}

async function runWithConcurrency(items, worker, limit) {
  const results = [];
  let index = 0;

  async function runNext() {
    while (index < items.length) {
      const currentIndex = index++;
      results[currentIndex] = await worker(items[currentIndex]);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, runNext)
  );

  return results;
}

class DeepResearcher {
  /**
   * @param {object} job
   * @param {object} dependencies
   * @param {object} dependencies.searchJobRepository
   * @param {SearchBudget} dependencies.budget  ← REQUIRED in v2
   */
  static async research(job, dependencies = {}) {
    const { searchJobRepository, budget } = dependencies;

    if (!searchJobRepository) {
      throw new Error('searchJobRepository is required.');
    }
    if (!budget || typeof budget.runSearch !== 'function') {
      throw new Error('SearchBudget instance is required (v2 pipeline).');
    }

    // ✅ v2: reads the Smoke Test shortlist (top 20 live sites).
    const candidates =
      job?.smokeTestResult?.shortlisted_candidates || [];

    const icp = job?.icp;

    console.log('[DeepResearcher] research() called', {
      jobId: job?.jobId,
      shortlistedCandidates: candidates.length,
      budgetRemaining: budget.remaining()
    });

    if (!Array.isArray(candidates)) {
      return {
        status: 'failed',
        code: 'INVALID_RESEARCH_CANDIDATES',
        message: 'Research candidates must be an array.'
      };
    }

    if (!icp?.firmographics) {
      return {
        status: 'failed',
        code: 'INVALID_ICP',
        message: 'ICP firmographics are required.'
      };
    }

    if (candidates.length === 0) {
      const emptyResult = {
        jobId: job.jobId,
        status: 'research_complete',
        research_summary: {
          input_candidates: 0, completed: 0, partial: 0,
          needs_more_research: 0, rejected: 0, failed: 0
        },
        research_dossiers: [],
        updatedAt: new Date().toISOString()
      };

      await searchJobRepository.updateResearchResult(job.jobId, {
        researchResult: emptyResult,
        searchBudget: budget.toJSON()
      });

      return {
        status: 'ready',
        code: 'NO_RESEARCH_CANDIDATES',
        researched_count: 0,
        completed_count: 0
      };
    }

    const dossiers = await runWithConcurrency(
      candidates,
      candidate => researchCandidate(candidate, icp, budget),
      CONCURRENCY_LIMIT
    );

    const completed = dossiers.filter(d => d.research_status === 'completed').length;

    const result = {
      jobId: job.jobId,
      status: 'research_complete',
      research_summary: {
        input_candidates: candidates.length,
        completed,
        partial: dossiers.filter(d => d.research_status === 'partial').length,
        needs_more_research: dossiers.filter(d => d.research_status === 'needs_more_research').length,
        rejected: dossiers.filter(d => d.research_status === 'rejected').length,
        failed: dossiers.filter(d => d.research_status === 'failed').length,
        credits_spent_total: budget.spent
      },
      research_dossiers: dossiers,
      updatedAt: new Date().toISOString()
    };

    console.log('[DeepResearcher] Saving research result', {
      jobId: job.jobId,
      completed,
      creditsSpent: budget.spent
    });

    await searchJobRepository.updateResearchResult(job.jobId, {
      researchResult: result,
      searchBudget: budget.toJSON()
    });

    return {
      status: 'ready',
      code: 'RESEARCH_COMPLETE',
      researched_count: dossiers.length,
      completed_count: completed,
      completedCount: completed
    };
  }
}

module.exports = DeepResearcher;
