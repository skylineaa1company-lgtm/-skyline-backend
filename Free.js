// ────────────────────────────────────────────────────────────────
// FieldParser.js — Batched 13-Field Extraction from Company Content
// ────────────────────────────────────────────────────────────────
'use strict';

const OpenAI = require('openai');

// ────────────────────────────────────────────────────────────────
// CONFIGURATION
// ────────────────────────────────────────────────────────────────

const openai = new OpenAI({
    apiKey: process.env.OPENAI_API_KEY,
});

const MODEL = 'gpt-4o-mini';
const MAX_ATTEMPTS = 4;

const COMPANIES_PER_AI_CALL = 5;
const MAX_CONCURRENT_AI_CALLS = 4;
const MAX_CONTENT_PER_COMPANY = 40000;

const TARGET_FINAL_COMPANIES = 10;
const MIN_FIELDS_POPULATED = 9;
const RETRY_THRESHOLD = 10;

const FALLBACK_MESSAGE =
    'Our server is currently experiencing high traffic. Please try again shortly.';

// ────────────────────────────────────────────────────────────────
// EMPLOYEE BANDS (LinkedIn-style)
// ────────────────────────────────────────────────────────────────

const EMPLOYEE_BANDS = [
    '1-10',
    '11-50',
    '51-200',
    '201-500',
    '501-1000',
    '1000+',
];

// ────────────────────────────────────────────────────────────────
// REGEX PRE-SCAN FOR CONTACT + SIZE CANDIDATES
// ────────────────────────────────────────────────────────────────

const EMAIL_REGEX =
    /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

const PHONE_REGEXES = [
    /\+?\d{1,3}[\s.-]?\(?\d{2,4}\)?[\s.-]?\d{3,4}[\s.-]?\d{3,4}/g,
    /\(\d{3}\)\s*\d{3}[-.\s]?\d{4}/g,
    /\d{3}[-.\s]\d{3}[-.\s]\d{4}/g,
];

// Structured-data pattern commonly used for company headcount.
const NUMBER_OF_EMPLOYEES_REGEX =
    /"?numberOfEmployees"?\s*[:=]\s*\{?[^}]*?"?value"?\s*[:=]\s*"?(\d+)"?/i;

// Textual headcount patterns: "500+ employees", "over 1,000 staff", "team of 45".
const HEADCOUNT_TEXT_REGEXES = [
    /(\d[\d,]*)\+?\s*(?:employees|staff|people|team members)/gi,
    /(?:team|staff|workforce)\s*of\s*(?:over|about|around)?\s*(\d[\d,]*)/gi,
    /(?:over|more than|approximately|about)\s*(\d[\d,]*)\s*(?:employees|staff|people)/gi,
];

// Tavily company record URL pattern (structured company data source).
const TAVILY_COMPANY_RECORD_REGEX =
    /tavily\.com\/knowledge\/company\/[^\s"')]+/i;

const EMAIL_BLACKLIST = [
    'example.com',
    'sentry.io',
    'wixpress.com',
    'placeholder',
    'your-email',
    'youremail',
];

function scanContactCandidates(content) {
    if (typeof content !== 'string' || content.length === 0) {
        return { emails: [], phones: [] };
    }

    const emailSet = new Set();
    const phoneSet = new Set();

    EMAIL_REGEX.lastIndex = 0;
    const emailMatches = content.match(EMAIL_REGEX) || [];

    for (const raw of emailMatches) {
        const email = raw.toLowerCase().trim();

        if (email.length > 80) continue;
        if (EMAIL_BLACKLIST.some((b) => email.includes(b))) continue;

        emailSet.add(email);
        if (emailSet.size >= 15) break;
    }

    for (const regex of PHONE_REGEXES) {
        regex.lastIndex = 0;
        const matches = content.match(regex) || [];

        for (const raw of matches) {
            const phone = raw.trim();

            if (phone.includes('@')) continue;

            const digitCount = (phone.match(/\d/g) || []).length;
            if (digitCount < 10 || digitCount > 15) continue;

            phoneSet.add(phone);
            if (phoneSet.size >= 10) break;
        }

        if (phoneSet.size >= 10) break;
    }

    return {
        emails: Array.from(emailSet),
        phones: Array.from(phoneSet),
    };
}

// ────────────────────────────────────────────────────────────────
// HEADCOUNT PRE-SCAN
// ────────────────────────────────────────────────────────────────

// Tries to find an explicit headcount in the content.
// Returns { value: "51-200", verified: true } if found, else null.
function scanHeadcount(content) {
    if (typeof content !== 'string' || content.length === 0) return null;

    // 1. Structured data (schema.org numberOfEmployees)
    const structuredMatch = content.match(NUMBER_OF_EMPLOYEES_REGEX);
    if (structuredMatch && structuredMatch[1]) {
        const num = parseInt(structuredMatch[1].replace(/,/g, ''), 10);
        const band = bandFromCount(num);
        if (band) return { value: band, verified: true, source: 'structured-data' };
    }

    // 2. Textual headcount ("500+ employees", "team of 45", etc.)
    for (const regex of HEADCOUNT_TEXT_REGEXES) {
        regex.lastIndex = 0;
        const match = content.match(regex);
        if (match && match[1]) {
            const num = parseInt(match[1].replace(/,/g, ''), 10);
            if (num > 0) {
                const band = bandFromCount(num);
                if (band) return { value: band, verified: true, source: 'text' };
            }
        }
    }

    // 3. Tavily company record URL present?
    if (TAVILY_COMPANY_RECORD_REGEX.test(content)) {
        // The record URL is in the content — but the actual headcount
        // must have been extracted by the AI. Fall through to AI inference.
        return null;
    }

    return null;
}

// Maps a numeric count to a band. Returns null for invalid counts.
function bandFromCount(n) {
    if (!Number.isInteger(n) || n <= 0) return null;
    if (n <= 10) return '1-10';
    if (n <= 50) return '11-50';
    if (n <= 200) return '51-200';
    if (n <= 500) return '201-500';
    if (n <= 1000) return '501-1000';
    return '1000+';
}

// Validates a band string returned by the AI.
function normalizeBand(raw) {
    if (typeof raw !== 'string') return null;
    const clean = raw.trim().replace(/\s+/g, '');

    // Exact match against known bands
    for (const band of EMPLOYEE_BANDS) {
        if (clean === band || clean === band.replace('-', '–')) {
            return band;
        }
    }

    // Handle "51 - 200" or "51 to 200" formats
    const rangeMatch = clean.match(/^(\d+)[-–to]+(\d+)$/i);
    if (rangeMatch) {
        const candidate = `${rangeMatch[1]}-${rangeMatch[2]}`;
        if (EMPLOYEE_BANDS.includes(candidate)) return candidate;
    }

    // Handle "1000+" and similar
    const plusMatch = clean.match(/^(\d+)\+$/);
    if (plusMatch) {
        const candidate = `${plusMatch[1]}+`;
        if (EMPLOYEE_BANDS.includes(candidate)) return candidate;
    }

    return null;
}

// ────────────────────────────────────────────────────────────────
// FIELD COMPLETENESS SCORE
// ────────────────────────────────────────────────────────────────

function countPopulatedFields(c) {
    const isReal = (v) =>
        typeof v === 'string' &&
        v.trim().length > 0 &&
        v !== 'Not confirmed.' &&
        v !== 'Not found.';

    let count = 0;
    if (isReal(c.companyName)) count++;
    if (isReal(c.officialWebsite)) count++;
    if (isReal(c.industry)) count++;
    if (isReal(c.location)) count++;
    if (isReal(c.companySize)) count++;
    if (isReal(c.email)) count++;
    if (isReal(c.companyInformation)) count++;
    if (isReal(c.phoneNumber)) count++;
    if (isReal(c.whyMatched)) count++;
    if (Array.isArray(c.sourceUrls) && c.sourceUrls.length > 0) count++;
    if (isReal(c.lastVerified)) count++;

    return count;
}

// ────────────────────────────────────────────────────────────────
// AI INSTRUCTIONS — INITIAL PARSE
// ────────────────────────────────────────────────────────────────

const SYSTEM_INSTRUCTIONS = `
You are given a batch of companies. For each company, you receive:

- the company name (hint)
- the company's official domain (from a previous stage)
- a search snippet about the company (backup context)
- the extracted content from several pages of the company's website
- a list of pre-scanned email candidates found in that content
- a list of pre-scanned phone candidates found in that content
- a pre-scanned headcount, if one was detected

For EACH company, extract these 13 fields:

1. companyName — the company's official name as it appears on the site
2. officialWebsite — the base domain (with protocol, stripped of path)
3. industry — a short label (Fintech, SaaS, Healthcare, etc.)
4. location — city, state/province, country (as stated)
5. companySize — employee band, one of:
   "1-10" | "11-50" | "51-200" | "201-500" | "501-1000" | "1000+"
6. email — a verified email on the company's own domain
7. emailStatus — "verified" if email returned, "not_found" otherwise
8. companyInformation — a short description (1–2 sentences)
9. informationStatus — "verified" if from content, "estimated" if tentative
10. phoneNumber — a phone from the content
11. whyMatched — a short reason why the company matches the user request
12. sourceUrls — an array of the pages you used
13. lastVerified — an ISO timestamp for the current time

Return ONE additional field:

14. sizeStatus — "verified" or "estimated"

CRITICAL RULES:

COMPANY SIZE — this field MUST always be filled with one of the 6 bands
listed above. NEVER return null, empty, or "Not confirmed." for companySize.

How to determine companySize:
- If a Tavily company record URL appears in the content
  (tavily.com/knowledge/company/...), the headcount may be shown there.
  If a headcount is visible, use it and set sizeStatus to "verified".
- If the content explicitly states a number of employees ("500+ team",
  "over 1,000 staff", "team of 45"), use the matching band and set
  sizeStatus to "verified".
- Otherwise, INFER a plausible band from the company's description,
  services, clients, growth signals, and industry context.
  Set sizeStatus to "estimated".

The pre-scanned headcount (if provided) is authoritative — use it
directly and set sizeStatus to "verified".

OTHER FIELDS:

- For email: use ONLY candidates from the pre-scanned email list. NEVER guess.
- For phoneNumber: use ONLY candidates from the pre-scanned phone list. NEVER guess.
- For industry: derive from the content's description. If unclear, use the snippet.
- For location: derive from contact/about pages. Use the snippet if needed.
- For companyInformation: use content first, snippet as backup. If from snippet only, mark informationStatus as "estimated".
- For whyMatched: write ONE short sentence.
- For sourceUrls: list the URLs from the content block.

Return null for fields you cannot determine (except companySize, which
must always be a band).

Return only valid JSON:

{
  "companies": [
    {
      "companyName": "..." or null,
      "officialWebsite": "..." or null,
      "industry": "..." or null,
      "location": "..." or null,
      "companySize": "1-10" | "11-50" | "51-200" | "201-500" | "501-1000" | "1000+",
      "sizeStatus": "verified" | "estimated",
      "email": "..." or null,
      "emailStatus": "verified" or "not_found",
      "companyInformation": "..." or null,
      "informationStatus": "verified" or "estimated",
      "phoneNumber": "..." or null,
      "whyMatched": "..." or null,
      "sourceUrls": ["..."] or [],
      "lastVerified": "..."
    }
  ]
}

Do not explain your answer.
Do not add extra fields.
`;

// ────────────────────────────────────────────────────────────────
// AI INSTRUCTIONS — RETRY PASS
// ────────────────────────────────────────────────────────────────

const RETRY_INSTRUCTIONS = `
You are given a company's extracted content, its current partial
extraction, a search snippet about the company (backup context),
and a list of missing fields.

Your task is to FILL IN ONLY THE MISSING FIELDS. Do not change fields
that are already populated.

CRITICAL RULES:

- The SEARCH SNIPPET is trusted backup context. Use it for industry,
  location, and companyInformation when the website content does not
  contain the information.
- For email: use ONLY the pre-scanned email candidates. NEVER invent.
- For phoneNumber: use ONLY the pre-scanned phone candidates. NEVER invent.
- For companySize: if it is missing, infer a band from the content or
  snippet and set sizeStatus to "estimated". If content explicitly states
  a count, set sizeStatus to "verified". Always return one of:
  "1-10" | "11-50" | "51-200" | "201-500" | "501-1000" | "1000+".
- For industry: derive from the content's description OR the snippet.
- For location: look for address, city, or country in content OR snippet.
- For companyInformation: write 1–2 sentences. If only the snippet
  provides information, mark informationStatus as "estimated".
- For whyMatched: write ONE short sentence.

Return only the missing fields you can fill. For fields you still
cannot determine, return null (except companySize — always return a band).

Return only valid JSON:

{
  "filled": {
    "industry": "..." or null,
    "location": "..." or null,
    "companySize": "..." or null,
    "sizeStatus": "verified" or "estimated" or null,
    "email": "..." or null,
    "companyInformation": "..." or null,
    "phoneNumber": "..." or null,
    "whyMatched": "..." or null
  }
}

Do not explain your answer.
`;

// ────────────────────────────────────────────────────────────────
// NORMALIZE ONE COMPANY OUTPUT
// ────────────────────────────────────────────────────────────────

function normalizeCompany(raw, original) {
    const email =
        typeof raw?.email === 'string' && raw.email.trim().length > 0
            ? raw.email.trim()
            : null;

    const phoneNumber =
        typeof raw?.phoneNumber === 'string' &&
        raw.phoneNumber.trim().length > 0
            ? raw.phoneNumber.trim()
            : null;

    const rawSourceUrls = Array.isArray(raw?.sourceUrls)
        ? raw.sourceUrls.filter((u) => typeof u === 'string')
        : [];

    const cleanString = (v) =>
        typeof v === 'string' &&
        v.trim().length > 0 &&
        v !== 'Not confirmed.' &&
        v !== 'Not found.'
            ? v.trim()
            : null;

    // companySize is special — must always be a band
    const rawCompanySize = cleanString(raw?.companySize);
    const rawSizeStatus = raw?.sizeStatus;
    const companySize =
        normalizeBand(rawCompanySize) || '1-10';
    const sizeStatus =
        rawSizeStatus === 'verified' ? 'verified' : 'estimated';

    return {
        companyName:
            cleanString(raw?.companyName) || original.name || null,

        officialWebsite:
            cleanString(raw?.officialWebsite) ||
            original.domain ||
            null,

        industry: cleanString(raw?.industry),
        location: cleanString(raw?.location),
        companySize,
        sizeStatus,
        email,
        emailStatus: email ? 'verified' : 'not_found',
        companyInformation: cleanString(raw?.companyInformation),
        informationStatus:
            raw?.informationStatus === 'verified' ||
            raw?.informationStatus === 'estimated'
                ? raw.informationStatus
                : 'estimated',
        phoneNumber,
        whyMatched: cleanString(raw?.whyMatched),
        sourceUrls:
            rawSourceUrls.length > 0
                ? rawSourceUrls
                : Array.isArray(original.sourceUrls)
                ? original.sourceUrls
                : [],
        lastVerified: new Date().toISOString(),
        _snippet: original.snippet || '',
        _reason: original.reason || '',
    };
}

// ────────────────────────────────────────────────────────────────
// AI PARSE — SINGLE BATCH
// ────────────────────────────────────────────────────────────────

async function parseBatch(batch, userMessage) {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        console.log(
            `[FieldParser] AI attempt ${attempt}/${MAX_ATTEMPTS} for batch of ${batch.length}`
        );

        try {
            const payload = batch.map(({ company, content }) => {
                const candidates = scanContactCandidates(content);
                const headcount = scanHeadcount(content);

                return {
                    name: company.name,
                    domain: company.domain,
                    snippet: company.snippet || '',
                    content: content.slice(0, MAX_CONTENT_PER_COMPANY),
                    emailCandidates: candidates.emails,
                    phoneCandidates: candidates.phones,
                    preScannedHeadcount: headcount?.value || null,
                };
            });

            const completion = await openai.chat.completions.create({
                model: MODEL,
                temperature: 0,
                response_format: { type: 'json_object' },
                messages: [
                    { role: 'system', content: SYSTEM_INSTRUCTIONS },
                    {
                        role: 'user',
                        content:
                            `User request:\n${userMessage}\n\n` +
                            `Companies to parse:\n${JSON.stringify(payload, null, 2)}`,
                    },
                ],
            });

            const output = completion.choices?.[0]?.message?.content;

            console.log(
                `[FieldParser] AI raw response length: ${output ? output.length : 0}`
            );

            if (!output) {
                console.error('[FieldParser] AI returned empty content');
                continue;
            }

            const parsed = JSON.parse(output);
            const rawCompanies = parsed?.companies;

            if (!Array.isArray(rawCompanies)) {
                console.warn(
                    '[FieldParser] AI did not return a companies array'
                );
                continue;
            }

            const normalized = batch.map((entry, i) => {
                const raw = rawCompanies[i];

                if (!raw || typeof raw !== 'object') {
                    return normalizeCompany({}, entry.company);
                }

                // Pre-scan headcount overrides AI's estimate if present
                const headcount = scanHeadcount(entry.content || '');
                if (headcount && headcount.value) {
                    raw.companySize = headcount.value;
                    raw.sizeStatus = 'verified';
                }

                return normalizeCompany(raw, entry.company);
            });

            console.log(
                `[FieldParser] Batch parsed: ${normalized.length} companies`
            );

            return normalized;
        } catch (error) {
            console.error(
                `[FieldParser] AI attempt ${attempt} failed:`,
                error && error.message ? error.message : error
            );
        }
    }

    console.warn('[FieldParser] All AI attempts failed for this batch');

    return batch.map(({ company }) => normalizeCompany({}, company));
}

// ────────────────────────────────────────────────────────────────
// AI RETRY — FILL IN MISSING FIELDS
// ────────────────────────────────────────────────────────────────

async function retryCompany(company, content, userMessage) {
    const missing = [];
    if (!company.industry) missing.push('industry');
    if (!company.location) missing.push('location');
    if (!company.companySize) missing.push('companySize');
    if (!company.email) missing.push('email');
    if (!company.companyInformation) missing.push('companyInformation');
    if (!company.phoneNumber) missing.push('phoneNumber');
    if (!company.whyMatched) missing.push('whyMatched');

    if (missing.length === 0) return company;

    const candidates = scanContactCandidates(content);
    const snippet = company._snippet || '';

    try {
        const completion = await openai.chat.completions.create({
            model: MODEL,
            temperature: 0,
            response_format: { type: 'json_object' },
            messages: [
                { role: 'system', content: RETRY_INSTRUCTIONS },
                {
                    role: 'user',
                    content:
                        `User request:\n${userMessage}\n\n` +
                        `Company: ${company.companyName || 'unknown'}\n` +
                        `Domain: ${company.officialWebsite || 'unknown'}\n` +
                        `Missing fields: ${missing.join(', ')}\n\n` +
                        `Search snippet (backup context):\n` +
                        (snippet ? snippet : '(none)') +
                        `\n\nPre-scanned email candidates:\n` +
                        (candidates.emails.length > 0
                            ? candidates.emails.map((e) => `- ${e}`).join('\n')
                            : '(none)') +
                        `\n\nPre-scanned phone candidates:\n` +
                        (candidates.phones.length > 0
                            ? candidates.phones.map((p) => `- ${p}`).join('\n')
                            : '(none)') +
                        `\n\nWebsite content:\n${content.slice(0, MAX_CONTENT_PER_COMPANY)}`,
                },
            ],
        });

        const output = completion.choices?.[0]?.message?.content;
        if (!output) return company;

        const parsed = JSON.parse(output);
        const filled = parsed?.filled || {};

        const merged = { ...company };

        if (filled.industry && typeof filled.industry === 'string' && filled.industry.trim()) {
            merged.industry = filled.industry.trim();
        }
        if (filled.location && typeof filled.location === 'string' && filled.location.trim()) {
            merged.location = filled.location.trim();
        }
        if (filled.companySize && typeof filled.companySize === 'string' && filled.companySize.trim()) {
            merged.companySize = normalizeBand(filled.companySize) || '1-10';
            merged.sizeStatus = filled.sizeStatus === 'verified' ? 'verified' : 'estimated';
        }
        if (filled.email && typeof filled.email === 'string' && filled.email.trim()) {
            merged.email = filled.email.trim();
            merged.emailStatus = 'verified';
        }
        if (filled.phoneNumber && typeof filled.phoneNumber === 'string' && filled.phoneNumber.trim()) {
            merged.phoneNumber = filled.phoneNumber.trim();
        }
        if (filled.companyInformation && typeof filled.companyInformation === 'string' && filled.companyInformation.trim()) {
            merged.companyInformation = filled.companyInformation.trim();
            merged.informationStatus = 'estimated';
        }
        if (filled.whyMatched && typeof filled.whyMatched === 'string' && filled.whyMatched.trim()) {
            merged.whyMatched = filled.whyMatched.trim();
        }

        return merged;
    } catch (error) {
        console.error(
            `[FieldParser] Retry failed for ${company.companyName}:`,
            error && error.message ? error.message : error
        );
        return company;
    }
}

// ────────────────────────────────────────────────────────────────
// FIELD PARSER REQUEST — MAIN FUNCTION
// ────────────────────────────────────────────────────────────────

async function fieldParserRequest(extractOutput, message) {
    const startedAt = Date.now();
    console.log('[FieldParser] Started');

    if (
        !extractOutput ||
        typeof extractOutput !== 'object' ||
        typeof extractOutput.message === 'string'
    ) {
        console.warn(
            '[FieldParser] Extract output is a fallback message. Returning it.'
        );

        return {
            message:
                (extractOutput && extractOutput.message) || FALLBACK_MESSAGE,
        };
    }

    const companies = Array.isArray(extractOutput.companies)
        ? extractOutput.companies
        : [];

    if (companies.length === 0) {
        console.warn('[FieldParser] No companies to parse.');
        return { companies: [] };
    }

    console.log(
        `[FieldParser] Parsing ${companies.length} companies in batches of ${COMPANIES_PER_AI_CALL}`
    );

    const batches = [];
    for (let i = 0; i < companies.length; i += COMPANIES_PER_AI_CALL) {
        batches.push(
            companies
                .slice(i, i + COMPANIES_PER_AI_CALL)
                .map((company) => ({
                    company,
                    content: company.content || '',
                }))
        );
    }

    const allParsed = [];

    for (let i = 0; i < batches.length; i += MAX_CONCURRENT_AI_CALLS) {
        const parallelBatches = batches.slice(i, i + MAX_CONCURRENT_AI_CALLS);

        const results = await Promise.all(
            parallelBatches.map((batch) => parseBatch(batch, message))
        );

        for (const batchResult of results) {
            allParsed.push(...batchResult);
        }
    }

    const toRetry = allParsed.filter(
        (c) => countPopulatedFields(c) < RETRY_THRESHOLD
    );

    console.log(
        `[FieldParser] ${toRetry.length} companies below ${RETRY_THRESHOLD} fields — retrying`
    );

    if (toRetry.length > 0) {
        const retryResults = [];

        for (let i = 0; i < toRetry.length; i += MAX_CONCURRENT_AI_CALLS) {
            const parallel = toRetry.slice(i, i + MAX_CONCURRENT_AI_CALLS);

            const retried = await Promise.all(
                parallel.map((c) => {
                    const original = companies.find(
                        (e) => e.name === c.companyName
                    );
                    const content = original?.content || '';
                    return retryCompany(c, content, message);
                })
            );

            retryResults.push(...retried);
        }

        const retriedByName = new Map(
            retryResults.map((c) => [c.companyName, c])
        );

        for (let i = 0; i < allParsed.length; i++) {
            const retried = retriedByName.get(allParsed[i].companyName);
            if (retried) allParsed[i] = retried;
        }
    }

    const qualified = allParsed.filter(
        (c) => countPopulatedFields(c) >= MIN_FIELDS_POPULATED
    );

    console.log(
        `[FieldParser] ${qualified.length}/${allParsed.length} companies meet ${MIN_FIELDS_POPULATED}-field threshold`
    );

    const sorted = [...qualified].sort(
        (a, b) => countPopulatedFields(b) - countPopulatedFields(a)
    );

    const finalCompanies = sorted.slice(0, TARGET_FINAL_COMPANIES);

    const cleaned = finalCompanies.map((c) => {
        const { _snippet, _reason, ...rest } = c;
        return rest;
    });

    const elapsed = Date.now() - startedAt;

    console.log(
        `[FieldParser] Finished in ${elapsed}ms — ` +
        `${allParsed.length} parsed, ${qualified.length} qualified, ${cleaned.length} final`
    );

    return {
        companies: cleaned.length > 0 ? cleaned : allParsed.map((c) => {
            const { _snippet, _reason, ...rest } = c;
            return rest;
        }),
    };
}

// ────────────────────────────────────────────────────────────────
// EXPORTS
// ────────────────────────────────────────────────────────────────

module.exports = fieldParserRequest;
