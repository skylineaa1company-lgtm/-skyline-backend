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

// FIX 4: lowered thresholds.
// MIN_FIELDS_POPULATED dropped from 10 → 9.
// RETRY_THRESHOLD dropped from 11 → 10.
const TARGET_FINAL_COMPANIES = 10;
const MIN_FIELDS_POPULATED = 9;
const RETRY_THRESHOLD = 10;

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

- Use the company name hint as a starting point.
- For email: use ONLY candidates from the pre-scanned email list. NEVER guess.
- For phoneNumber: use ONLY candidates from the pre-scanned phone list. NEVER guess.
- For companySize: only if the content EXPLICITLY states a number or range.
- For industry: derive from the content's description. If unclear, use the snippet as context.
- For location: derive from contact/about pages. Use the snippet as context if needed.
- For companyInformation: use content first, snippet as backup. If from snippet only, mark informationStatus as "estimated".
- For whyMatched: write ONE short sentence.
- For sourceUrls: list the URLs from the content block.

RETURN NULL for fields you cannot determine. Do not use "Not confirmed."
or "Not found."

Return only valid JSON:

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
// AI INSTRUCTIONS — RETRY PASS (FIX 3: snippet as backup)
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
- For companySize: only if EXPLICITLY stated in the content or snippet.
- For industry: derive from the content's description OR the snippet.
- For location: look for address, city, or country in content OR snippet.
- For companyInformation: write 1–2 sentences. If only the snippet
  provides information, mark informationStatus as "estimated".
- For whyMatched: write ONE short sentence based on the user request.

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
// AI RETRY — FILL IN MISSING FIELDS (FIX 3: snippet in prompt)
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

    // ── Guard ──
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

    // ── Step 2: Initial parse in parallel ──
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

    // ── Step 3: Retry weak companies (FIX 3) ──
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

    // ── Step 4: Filter by MIN_FIELDS_POPULATED (FIX 4: now 9) ──
    const qualified = allParsed.filter(
        (c) => countPopulatedFields(c) >= MIN_FIELDS_POPULATED
    );

    console.log(
        `[FieldParser] ${qualified.length}/${allParsed.length} companies meet ${MIN_FIELDS_POPULATED}-field threshold`
    );

    // ── Step 5: Sort by completeness ──
    const sorted = [...qualified].sort(
        (a, b) => countPopulatedFields(b) - countPopulatedFields(a)
    );

    // ── Step 6: Take top 10 ──
    const finalCompanies = sorted.slice(0, TARGET_FINAL_COMPANIES);

    // ── Step 7: Strip internal fields ──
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
