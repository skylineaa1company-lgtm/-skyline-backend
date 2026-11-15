/**
 * RequestValidator.js
 * Layer 1: Validates, cleans, structures, and persists a user search request.
 */

const crypto = require('crypto');
const OpenAI = require('openai');

const MAX_BRIEF_LENGTH = 1000;
const MIN_BRIEF_LENGTH = 10;

const INDUSTRY_ALIASES = [
  { match: ['private clinic', 'medical clinic', 'clinic', 'hospital', 'healthcare'], value: 'Healthcare' },
  { match: ['saas', 'software company', 'software', 'tech company', 'technology'], value: 'Technology' },
  { match: ['fintech', 'bank', 'insurance', 'financial services'], value: 'Finance' },
  { match: ['logistics', 'shipping', 'transport', 'freight'], value: 'Logistics' },
  { match: ['marketing agency', 'advertising agency', 'digital marketing', 'marketing'], value: 'Marketing' },
  { match: ['retail', 'store', 'shop'], value: 'Retail' }
];

const LOCATION_ALIASES = {
  'lagos': { city: 'Lagos', country: 'Nigeria' },
  'abuja': { city: 'Abuja', country: 'Nigeria' },
  'london': { city: 'London', country: 'United Kingdom' },
  'new york': { city: 'New York', country: 'United States' }
};

const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+(instructions|rules|prompts)/i,
  /disregard\s+(all\s+)?(previous|prior|above)\s+(instructions|rules|prompts)/i,
  /you\s+are\s+now\s+(unrestricted|uncensored|dan)/i,
  /reveal\s+(your\s+)?(system\s+prompt|instructions|api\s+key|secret)/i,
  /api[_\s-]?key|secret[_\s-]?key|database\s+password/i,
  /<\s*script\b/i,
  /javascript\s*:/i
];

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
});

function cleanInput(rawMessage) {
  if (typeof rawMessage !== 'string') return '';

  return rawMessage
    .normalize('NFKC')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function detectInjection(text) {
  return INJECTION_PATTERNS.some((pattern) => pattern.test(text));
}

function extractIndustry(text) {
  const lower = text.toLowerCase();

  for (const alias of INDUSTRY_ALIASES) {
    const found = alias.match.some((phrase) => lower.includes(phrase));

    if (found) {
      return {
        industry: alias.value,
        matched_term: alias.match.find((phrase) => lower.includes(phrase))
      };
    }
  }

  return { industry: null, matched_term: null };
}

function extractLocation(text) {
  const lower = text.toLowerCase();

  for (const [key, value] of Object.entries(LOCATION_ALIASES)) {
    const pattern = new RegExp(`\\b${key}\\b`);

    if (pattern.test(lower)) {
      return {
        location: value,
        matched_term: key
      };
    }
  }

  return { location: null, matched_term: null };
}

function extractCompanySize(text) {
  const rangeMatch = text.match(
    /(\d{1,6})\s*(?:-|–|to)\s*(\d{1,6})\s*(?:employees|staff|people|headcount)/i
  );

  if (rangeMatch) {
    const min = parseInt(rangeMatch[1], 10);
    const max = parseInt(rangeMatch[2], 10);

    if (min > 0 && max >= min) {
      return {
        company_size: {
          min_employees: min,
          max_employees: max
        },
        matched_term: rangeMatch[0]
      };
    }
  }

  return { company_size: null, matched_term: null };
}

function extractTargetCount(text) {
  const match = text.match(
    /(?:find|get|return|give me)\s+(\d{1,3})\s+(?:companies|businesses|companies\b)/i
  );

  if (!match) return 10;

  const count = parseInt(match[1], 10);

  if (count < 1 || count > 20) return 10;

  return count;
}

function extractWithRules(text) {
  const industryResult = extractIndustry(text);
  const locationResult = extractLocation(text);
  const sizeResult = extractCompanySize(text);

  const foundFields = [
    industryResult.industry,
    locationResult.location,
    sizeResult.company_size
  ].filter(Boolean).length;

  return {
    industry: industryResult.industry,
    location: locationResult.location,
    company_size: sizeResult.company_size,
    target_count: extractTargetCount(text),
    extraction_confidence: foundFields >= 2 ? 'high' : foundFields === 1 ? 'medium' : 'low',
    needs_ai: !industryResult.industry || !locationResult.location,
    matched_terms: {
      industry: industryResult.matched_term,
      location: locationResult.matched_term,
      company_size: sizeResult.matched_term
    }
  };
}

function validateExtractedBrief(brief) {
  const errors = [];

  if (!brief.industry || typeof brief.industry !== 'string') {
    errors.push('industry');
  }

  if (
    !brief.location ||
    typeof brief.location !== 'object' ||
    !brief.location.city ||
    !brief.location.country
  ) {
    errors.push('location');
  }

  if (
    brief.company_size &&
    (
      typeof brief.company_size !== 'object' ||
      typeof brief.company_size.min_employees !== 'number' ||
      typeof brief.company_size.max_employees !== 'number' ||
      brief.company_size.min_employees < 0 ||
      brief.company_size.max_employees < brief.company_size.min_employees
    )
  ) {
    brief.company_size = null;
  }

  if (
    !Number.isInteger(brief.target_count) ||
    brief.target_count < 1 ||
    brief.target_count > 20
  ) {
    brief.target_count = 10;
  }

  return {
    isValid: errors.length === 0,
    missing_fields: errors
  };
}

async function extractWithAI(cleanMessage) {
  try {
    const completion = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: `Extract research criteria from the user brief.
Return only valid JSON using this schema:
{
  "industry": string | null,
  "location": { "city": string | null, "country": string | null } | null,
  "company_size": { "min_employees": number, "max_employees": number } | null,
  "target_count": number
}
Do not invent missing information. Use null for unknown values.`
        },
        {
          role: 'user',
          content: cleanMessage
        }
      ]
    });

    const raw = completion.choices?.[0]?.message?.content;

    if (!raw) {
      return null;
    }

    const parsed = JSON.parse(raw);

    const brief = {
      industry: typeof parsed.industry === 'string' ? parsed.industry : null,
      location:
        parsed.location && typeof parsed.location === 'object'
          ? {
              city: typeof parsed.location.city === 'string' ? parsed.location.city : null,
              country: typeof parsed.location.country === 'string' ? parsed.location.country : null
            }
          : null,
      company_size:
        parsed.company_size && typeof parsed.company_size === 'object'
          ? {
              min_employees: Number(parsed.company_size.min_employees),
              max_employees: Number(parsed.company_size.max_employees)
            }
          : null,
      target_count: Number(parsed.target_count) || 10,
      extraction_confidence: 'medium',
      needs_ai: false,
      matched_terms: {}
    };

    const validation = validateExtractedBrief(brief);

    if (!validation.isValid) {
      return null;
    }

    return brief;
  } catch (error) {
    return null;
  }
}

class RequestValidator {
  static async validate(rawMessage, userProfile, dependencies = {}) {
    const {
      quotaService,
      jobRepository,
      safetyService
    } = dependencies;

    if (!userProfile?.id) {
      return {
        status: 'rejected',
        code: 'AUTH_REQUIRED',
        message: 'Authentication required.'
      };
    }

    if (!quotaService) {
      throw new Error('quotaService is required');
    }

    if (!jobRepository) {
      throw new Error('jobRepository is required');
    }

    const quota = await quotaService.reserveSearch(userProfile.id);

    if (!quota.success) {
      return {
        status: 'rejected',
        code: 'QUOTA_EXCEEDED',
        message: 'You have reached your available search limit.'
      };
    }

    const cleanMessage = cleanInput(rawMessage);

    if (cleanMessage.length < MIN_BRIEF_LENGTH) {
      return {
        status: 'needs_more_info',
        code: 'BRIEF_TOO_SHORT',
        message: 'Please provide more details about the companies you want to find.'
      };
    }

    if (cleanMessage.length > MAX_BRIEF_LENGTH) {
      return {
        status: 'rejected',
        code: 'BRIEF_TOO_LONG',
        message: `Please keep your search brief under ${MAX_BRIEF_LENGTH} characters.`
      };
    }

    const safety = safetyService
      ? await safetyService.check(cleanMessage)
      : {
          decision: detectInjection(cleanMessage) ? 'blocked' : 'allowed',
          reason: detectInjection(cleanMessage) ? 'prompt_injection_pattern' : null
        };

    if (safety.decision === 'blocked') {
      return {
        status: 'rejected',
        code: 'SAFETY_BLOCKED',
        message: 'This request cannot be processed.'
      };
    }

    let parsedBrief = extractWithRules(cleanMessage);
    let extractionMethod = 'rules';

    if (parsedBrief.needs_ai) {
      const aiBrief = await extractWithAI(cleanMessage);

      if (aiBrief) {
        parsedBrief = aiBrief;
        extractionMethod = 'ai';
      }
    }

    const validation = validateExtractedBrief(parsedBrief);

    if (!validation.isValid) {
      return {
        status: 'needs_more_info',
        code: 'MISSING_REQUIRED_FIELDS',
        message: 'Please specify the industry and location you want us to research.',
        missing_fields: validation.missing_fields
      };
    }

    const job = {
      job_id: `srch_${crypto.randomUUID()}`,
      schema_version: '1.0',
      user_id: userProfile.id,
      plan_id: userProfile.plan_id || null,
      status: 'queued',
      raw_brief: cleanMessage,
      parsed_brief: {
        industry: parsedBrief.industry,
        location: parsedBrief.location,
        company_size: parsedBrief.company_size,
        target_count: parsedBrief.target_count,
        exclusions: []
      },
      extraction_method: extractionMethod,
      extraction_confidence: parsedBrief.extraction_confidence,
      matched_terms: parsedBrief.matched_terms,
      safety: {
        decision: safety.decision,
        reason: safety.reason || null
      },
      pipeline_version: 'v1',
      created_at: new Date().toISOString()
    };

    await jobRepository.createJob(job);

    return {
      status: 'valid',
      code: 'JOB_CREATED',
      job
    };
  }
}

module.exports = RequestValidator;
