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

// Number of companies parsed per AI call.
const COMPANIES_PER_AI_CALL = 5;

// Maximum parallel AI calls.
const MAX_CONCURRENT_AI_CALLS = 4;

// Maximum content size sent per company.
const MAX_CONTENT_PER_COMPANY = 40000;

// Valid lead rule — relaxed:
//   Domain is still required.
//   Contact is satisfied by (email OR phone OR a non-trivial description).
//   A company with a domain + a real description is a useful lead,
//   even when direct contact info is missing.
const REQUIRE_DOMAIN = true;
const MIN_COMPANY_INFORMATION_LENGTH = 10;

const FALLBACK_MESSAGE =
    'Our server is currently experiencing high traffic. Please try again shortly.';

// ────────────────────────────────────────────────────────────────
// REGEX PRE-SCAN FOR CONTACT CANDIDATES
// ────────────────────────────────────────────────────────────────

const EMAIL_REGEX =
    /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

const PHONE_REGEXES = [
    /\+?\d{1,3}[\s.-]?\(?\d{2,4}\)?[\s.-]?\d{3,4}[\s.-]?\d{3,4}/g,
    /\(\d{3}\)\s*\d{3}[-.\s]?\d{4}/g,
    /\d{3}[-.\s]\d{3}[-.\s]\d{4}/g,
];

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
// AI INSTRUCTIONS
// ────────────────────────────────────────────────────────────────

const SYSTEM_INSTRUCTIONS = `
You are given a batch of companies. For each company, you receive:

- the company name (hint)
- the company's official domain (from a previous stage)
- the extracted content from several pages of the company's website
- a list of pre-scanned email candidates found in that content
- a list of pre-scanned phone candidates found in that content

For EACH company, extract these 13 fields:

1. companyName — the company's official name as it appears on the site
2. officialWebsite — the base domain (with protocol, stripped of path)
3. industry — a short label (Fintech, SaaS, Healthcare, etc.)
4. location — city, state/province, country (as stated)
5. companySize — employee count or range if explicitly stated, else ""
6. email — a verified email on the company's own domain, else null
7. emailStatus — "verified" if email returned, "not_found" otherwise
8. companyInformation — a short description (1–2 sentences)
9. informationStatus — "verified" if from content, "estimated" if tentative
10. phoneNumber — a phone from the content, else null
11. whyMatched — a short reason why the company matches the user request
12. sourceUrls — an array of the pages you used
13. lastVerified — an ISO timestamp for the current time

Rules:

- Do NOT invent any field. Only use what appears in the content.
- Email MUST appear literally in the pre-scanned email candidates.
  Do NOT predict or guess emails.
- Phone MUST appear literally in the pre-scanned phone candidates.
  Do NOT guess phone numbers.
- companySize only if explicitly stated. Do NOT estimate.
- industry and location: short, clear labels. Do not invent a city
  if none is stated. Prefer "Not confirmed." if unclear.
- companyInformation: use content only. If insufficient, set
  informationStatus to "estimated". Try to produce at least one
  meaningful sentence — a company with a description is a useful lead
  even without direct contact info.
- whyMatched: 1 sentence describing the match.
- sourceUrls: the URLs provided in the content block.

Return only valid JSON using exactly this format:

{
  "companies": [
    {
      "companyName": "...",
      "officialWebsite": "...",
      "industry": "...",
      "location": "...",
      "companySize": "...",
      "email": "..." or null,
      "emailStatus": "verified" or "not_found",
      "companyInformation": "...",
      "informationStatus": "verified" or "estimated",
      "phoneNumber": "..." or null,
      "whyMatched": "...",
      "sourceUrls": ["..."],
      "lastVerified": "..."
    }
  ]
}

Do not explain your answer.
Do not add extra fields.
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

    return {
        companyName:
            typeof raw?.companyName === 'string' && raw.companyName.trim()
                ? raw.companyName.trim()
                : original.name || '',

        officialWebsite:
            typeof raw?.officialWebsite === 'string' &&
            raw.officialWebsite.trim()
                ? raw.officialWebsite.trim()
                : original.domain || null,

        industry:
            typeof raw?.industry === 'string' && raw.industry.trim()
                ? raw.industry.trim()
                : 'Not confirmed.',

        location:
            typeof raw?.location === 'string' && raw.location.trim()
                ? raw.location.trim()
                : 'Not confirmed.',

        companySize:
            typeof raw?.companySize === 'string' && raw.companySize.trim()
                ? raw.companySize.trim()
                : 'Not confirmed.',

        email,
        emailStatus: email ? 'verified' : 'not_found',

        companyInformation:
            typeof raw?.companyInformation === 'string'
                ? raw.companyInformation.trim()
                : '',

        informationStatus:
            raw?.informationStatus === 'verified' ||
            raw?.informationStatus === 'estimated'
                ? raw.informationStatus
                : 'verified',

        phoneNumber,

        whyMatched:
            typeof raw?.whyMatched === 'string' && raw.whyMatched.trim()
                ? raw.whyMatched.trim()
                : '',

        sourceUrls:
            rawSourceUrls.length > 0
                ? rawSourceUrls
                : Array.isArray(original.sourceUrls)
                ? original.sourceUrls
                : [],

        lastVerified: new Date().toISOString(),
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

                return {
                    name: company.name,
                    domain: company.domain,
                    content: content.slice(0, MAX_CONTENT_PER_COMPANY),
                    emailCandidates: candidates.emails,
                    phoneCandidates: candidates.phones,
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
// VALID LEAD CHECK
// ────────────────────────────────────────────────────────────────

// A company is valid if it has a domain AND at least one of:
//   - a verified email
//   - a phone number
//   - a real description (non-trivial length)
function isValidLead(c) {
    const hasDomain = !REQUIRE_DOMAIN || !!c.officialWebsite;
    if (!hasDomain) return false;

    const hasEmail = !!c.email;
    const hasPhone = !!c.phoneNumber;

    const infoLength =
        typeof c.companyInformation === 'string'
            ? c.companyInformation.trim().length
            : 0;
    const hasMeaningfulDescription =
        infoLength >= MIN_COMPANY_INFORMATION_LENGTH;

    return hasEmail || hasPhone || hasMeaningfulDescription;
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

    // ── Chunk into batches ──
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

    // ── Run batches in parallel groups ──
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

    // ── Filter to valid leads using relaxed rule ──
    const validCompanies = allParsed.filter(isValidLead);

    const elapsed = Date.now() - startedAt;

    console.log(
        `[FieldParser] Finished in ${elapsed}ms — ` +
        `${allParsed.length} companies parsed, ${validCompanies.length} valid leads`
    );

    return {
        companies: validCompanies.length > 0 ? validCompanies : allParsed,
    };
}

// ────────────────────────────────────────────────────────────────
// EXPORTS
// ────────────────────────────────────────────────────────────────

module.exports = fieldParserRequest;
