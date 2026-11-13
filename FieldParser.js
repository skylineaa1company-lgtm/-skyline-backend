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

// Target final output — the top 10 most complete companies.
const TARGET_FINAL_COMPANIES = 10;

// Minimum fields a company must have to be considered "complete enough"
// to include in the final 10. Below this, it is dropped.
// 13 fields total — requiring 10 means losing at most 3.
const MIN_FIELDS_POPULATED = 10;

// Minimum completeness score to trigger a retry pass.
// If below this, we run a second AI call focused on the missing fields.
const RETRY_THRESHOLD = 11;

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
// FIELD COMPLETENESS SCORE
// ────────────────────────────────────────────────────────────────

// Returns how many of the 13 fields have real, non-placeholder values.
// The two status fields (emailStatus, informationStatus) count only
// if the underlying field is also present.
function countPopulatedFields(c) {
    const isReal = (v) =>
        typeof v === 'string' &&
        v.trim().length > 0 &&
        v !== 'Not confirmed.' &&
        v !== 'Not found.';

    let count = 0;
    if (isReal(c.companyName)) count++;        // 1
    if (isReal(c.officialWebsite)) count++;    // 2
    if (isReal(c.industry)) count++;           // 3
    if (isReal(c.location)) count++;           // 4
    if (isReal(c.companySize)) count++;        // 5
    if (isReal(c.email)) count++;              // 6
    if (isReal(c.companyInformation)) count++; // 8
    if (isReal(c.phoneNumber)) count++;        // 10
    if (isReal(c.whyMatched)) count++;         // 11
    if (Array.isArray(c.sourceUrls) && c.sourceUrls.length > 0) count++; // 12
    if (isReal(c.lastVerified)) count++;       // 13
    // Note: emailStatus + informationStatus are derived fields — not
    // counted separately to keep the score meaningful.

    return count;
}

// ────────────────────────────────────────────────────────────────
// AI INSTRUCTIONS — INITIAL PARSE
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
5. companySize — employee count or range if explicitly stated
6. email — a verified email on the company's own domain
7. emailStatus — "verified" if email returned, "not_found" otherwise
8. companyInformation — a short description (1–2 sentences)
9. informationStatus — "verified" if from content, "estimated" if tentative
10. phoneNumber — a phone from the content
11. whyMatched — a short reason why the company matches the user request
12. sourceUrls — an array of the pages you used
13. lastVerified — an ISO timestamp for the current time

CRITICAL RULES:

- Use the company name hint as a starting point. If the content shows
  the official name, use that. If not, use the hint.
- For email: use ONLY candidates from the pre-scanned email list. If
  no candidate exists, return null. NEVER guess or construct an email.
- For phoneNumber: use ONLY candidates from the pre-scanned phone list.
  If no candidate exists, return null. NEVER guess or construct a phone.
- For companySize: only if the content EXPLICITLY states a number or
  range. Do NOT estimate. If not stated, return null.
- For industry: derive from the content's description of what the
  company does. If unclear, return null — do NOT use "Not confirmed."
- For location: derive from contact/about pages. If unclear, return
  null — do NOT use "Not confirmed."
- For companyInformation: use content only. If insufficient for a
  verified description, mark informationStatus as "estimated."
- For whyMatched: write ONE short sentence describing how this
  company matches the user's request.
- For sourceUrls: list the URLs from the content block.

RETURN NULL, not placeholders. If a field cannot be determined,
return null — the system will handle missing values downstream.

Return only valid JSON using exactly this format:

{
  "companies": [
    {
      "companyName": "..." or null,
      "officialWebsite": "..." or null,
      "industry": "..." or null,
      "location": "..." or null,
      "companySize": "..." or null,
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
// AI INSTRUCTIONS — RETRY PASS FOR MISSING FIELDS
// ────────────────────────────────────────────────────────────────

const RETRY_INSTRUCTIONS = `
You are given a company's extracted content, its current partial
extraction, and a list of which fields are missing.

Your task is to FILL IN ONLY THE MISSING FIELDS. Do not change the
fields that are already populated.

Rules:

- For email: use ONLY the pre-scanned email candidates provided. Do
  not invent an email. If no candidate exists, return null.
- For phoneNumber: use ONLY the pre-scanned phone candidates. Do not
  invent a phone. If no candidate exists, return null.
- For industry: derive from the content's description of what the
  company does. If unclear, return null.
- For location: look for an address, city, or country in the content.
  If unclear, return null.
- For companySize: only if EXPLICITLY stated. Otherwise null.
- For companyInformation: write a 1–2 sentence description if any
  content exists. Mark informationStatus as "estimated" if not
  directly stated.
- For whyMatched: write ONE short sentence.

Return only the missing fields you can fill. For fields you still
cannot determine, return null.

Return only valid JSON:

{
  "filled": {
    "industry": "..." or null,
    "location": "..." or null,
    "companySize": "..." or null,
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

    return {
        companyName:
            cleanString(raw?.companyName) || original.name || null,

        officialWebsite:
            cleanString(raw?.officialWebsite) ||
            original.domain ||
            null,

        industry: cleanString(raw?.industry),

        location: cleanString(raw?.location),

        companySize: cleanString(raw?.companySize),

        email,
        emailStatus: email ? 'verified' : 'not_found',

        companyInformation:
            cleanString(raw?.companyInformation),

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

        // Internal — used for filtering + sorting, stripped before output
        _snippet: original.snippet || '',
    };
}

// ────────────────────────────────────────────────────────────────
// AI PARSE — SINGLE BATCH (INITIAL PASS)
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
                    snippet: company.snippet || '',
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
// AI RETRY — FILL IN MISSING FIELDS FOR A SINGLE COMPANY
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
                        `Domain: ${company.officialWebsite || company.domain || 'unknown'}\n` +
                        `Missing fields: ${missing.join(', ')}\n\n` +
                        `Pre-scanned email candidates:\n` +
                        (candidates.emails.length > 0
                            ? candidates.emails.map((e) => `- ${e}`).join('\n')
                            : '(none)') +
                        `\n\nPre-scanned phone candidates:\n` +
                        (candidates.phones.length > 0
                            ? candidates.phones.map((p) => `- ${p}`).join('\n')
                            : '(none)') +
                        `\n\nContent:\n${content.slice(0, MAX_CONTENT_PER_COMPANY)}`,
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
            merged.companySize = filled.companySize.trim();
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

    // ── Guard: extract output must exist ──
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

    // ── Step 1: Chunk into batches ──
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

    // ── Step 2: Run initial parse in parallel ──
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

    // ── Step 3: Retry companies below RETRY_THRESHOLD ──
    const companiesNeedingRetry = [];

    for (const c of allParsed) {
        const score = countPopulatedFields(c);
        if (score < RETRY_THRESHOLD) {
            companiesNeedingRetry.push(c);
        }
    }

    console.log(
        `[FieldParser] ${companiesNeedingRetry.length} companies below ${RETRY_THRESHOLD} fields — retrying`
    );

    if (companiesNeedingRetry.length > 0) {
        const retryResults = [];

        for (let i = 0; i < companiesNeedingRetry.length; i += MAX_CONCURRENT_AI_CALLS) {
            const parallel = companiesNeedingRetry.slice(i, i + MAX_CONCURRENT_AI_CALLS);

            const retried = await Promise.all(
                parallel.map((c) => {
                    // Find the original content for this company
                    const originalEntry = companies.find(
                        (e) => e.name === c.companyName
                    );
                    const content = originalEntry?.content || '';
                    return retryCompany(c, content, message);
                })
            );

            retryResults.push(...retried);
        }

        // Replace the retried companies in the parsed list
        const retriedByName = new Map(
            retryResults.map((c) => [c.companyName, c])
        );

        for (let i = 0; i < allParsed.length; i++) {
            const retried = retriedByName.get(allParsed[i].companyName);
            if (retried) allParsed[i] = retried;
        }
    }

    // ── Step 4: Filter by minimum field count ──
    const qualified = allParsed.filter(
        (c) => countPopulatedFields(c) >= MIN_FIELDS_POPULATED
    );

    console.log(
        `[FieldParser] ${qualified.length}/${allParsed.length} companies meet ${MIN_FIELDS_POPULATED}-field threshold`
    );

    // ── Step 5: Sort by completeness (descending), then score ──
    const sorted = [...qualified].sort((a, b) => {
        const scoreA = countPopulatedFields(a);
        const scoreB = countPopulatedFields(b);
        return scoreB - scoreA;
    });

    // ── Step 6: Take top TARGET_FINAL_COMPANIES ──
    const finalCompanies = sorted.slice(0, TARGET_FINAL_COMPANIES);

    // ── Step 7: Strip internal fields before returning ──
    const cleaned = finalCompanies.map((c) => {
        const { _snippet, ...rest } = c;
        return rest;
    });

    const elapsed = Date.now() - startedAt;

    console.log(
        `[FieldParser] Finished in ${elapsed}ms — ` +
        `${allParsed.length} parsed, ${qualified.length} qualified, ${cleaned.length} final`
    );

    // ── Step 8: If nothing qualifies, return all parsed (best effort) ──
    return {
        companies: cleaned.length > 0 ? cleaned : allParsed.map((c) => {
            const { _snippet, ...rest } = c;
            return rest;
        }),
    };
}

// ────────────────────────────────────────────────────────────────
// EXPORTS
// ────────────────────────────────────────────────────────────────

module.exports = fieldParserRequest;
