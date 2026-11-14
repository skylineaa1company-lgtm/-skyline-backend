// ────────────────────────────────────────────────────────────────
// Free.js — Orchestrator (6-stage pipeline + completion loop)
// ────────────────────────────────────────────────────────────────
'use strict';

const seekerRequest           = require('./Seeker');
const candidateBuilderRequest = require('./CandidateBuilder');
const resolverRequest         = require('./Resolver');
const contactFinderRequest    = require('./ContactFinder');
const batchExtractRequest     = require('./BatchExtract');
const fieldParserRequest      = require('./FieldParser');
const Lead                    = require('./Lead');
const SearchHistory           = require('./SearchHistory');

const TTL_MS = 90 * 24 * 60 * 60 * 1000;

// ────────────────────────────────────────────────────────────────
// PIPELINE TARGETS
// ────────────────────────────────────────────────────────────────

const TARGET_COMPLETE = 10;
const MIN_ACCEPTABLE_COMPLETE = 9;
const MAX_TAVILY_SEARCHES = 90;       // hard ceiling
const MAX_EXTRA_ROUNDS = 3;
const ROUND_BUDGET_FLOOR = 15;        // do not start a round below this
const EXTRA_BATCH_SIZE = 15;

// Must match MAX_URLS_PER_COMPANY in ContactFinder.js.
const URLS_PER_COMPANY_ESTIMATE = 5;
const URLS_PER_EXTRACT_CALL = 20;

// ────────────────────────────────────────────────────────────────
// STAGE IDs
// ────────────────────────────────────────────────────────────────

const STAGE_IDS = {
    UNDERSTANDING:  's1',
    DISCOVERY:      's2',
    DOMAIN:         's3',
    CONTACT_PAGES:  's4',
    COMPANY_DATA:   's5',
    DONE:           'done',
    ERROR:          'error',
};

// ────────────────────────────────────────────────────────────────
// TIMING LOGGER
// ────────────────────────────────────────────────────────────────

function makeLogger(context) {
    const start = Date.now();
    return {
        start(msg, extra = {}) {
            console.log(`[${context}] ${msg} START  t=+${Date.now() - start}ms`, extra);
        },
        progress(msg, extra = {}) {
            console.log(`[${context}] ${msg} PROGRESS t=+${Date.now() - start}ms`, extra);
        },
        done(msg, extra = {}) {
            const dur = Date.now() - start;
            console.log(`[${context}] ${msg} DONE  dur=${dur}ms`, extra);
            return dur;
        },
        fail(msg, err) {
            console.error(`[${context}] ${msg} FAILED t=+${Date.now() - start}ms`, err?.message || err);
        },
    };
}

// ────────────────────────────────────────────────────────────────
// CITY EXTRACTION
// ────────────────────────────────────────────────────────────────

function extractCity(message) {
    if (typeof message !== 'string') return '';

    const match = message.match(
        /\b(?:in|at|near)\s+([A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+)*)/
    );

    return match ? match[1].trim() : '';
}

// ────────────────────────────────────────────────────────────────
// NAME NORMALIZER (for matching candidates to processed companies)
// ────────────────────────────────────────────────────────────────

function normName(v) {
    return typeof v === 'string' ? v.trim().toLowerCase() : '';
}

// ────────────────────────────────────────────────────────────────
// COMPLETE-COMPANY CHECK
// ────────────────────────────────────────────────────────────────
//
// A company is "complete" when all 13 fields are present AND the
// critical fields (email, phone) are real:
//   - email must be verified (found in the page content)
//   - phone must be present (found in the page content)
//   - companySize may be verified OR estimated, but not unknown
//   - companyInformation may be verified OR estimated (snippet-based)

function hasVerifiedEmailAndPhone(c) {
    if (!c || typeof c !== 'object') return false;

    const hasVerifiedEmail =
        typeof c.email === 'string' &&
        c.email.trim().length > 0 &&
        c.emailStatus === 'verified';

    const hasRealPhone =
        typeof c.phoneNumber === 'string' &&
        c.phoneNumber.trim().length > 0;

    return hasVerifiedEmail && hasRealPhone;
}

function hasAll13Fields(c) {
    if (!c || typeof c !== 'object') return false;

    // ── Critical fields: must be REAL ──
    if (!hasVerifiedEmailAndPhone(c)) return false;

    // ── Structural fields: must be present ──
    const hasName =
        typeof c.companyName === 'string' &&
        c.companyName.trim().length > 0 &&
        c.companyName !== 'Unknown Company';

    const hasDomain =
        typeof c.officialWebsite === 'string' &&
        c.officialWebsite.trim().length > 0;

    const hasWhyMatched =
        typeof c.whyMatched === 'string' &&
        c.whyMatched.trim().length > 0;

    const hasSources =
        Array.isArray(c.sourceUrls) && c.sourceUrls.length > 0;

    const hasLastVerified =
        typeof c.lastVerified === 'string' && c.lastVerified.length > 0;

    if (!hasName || !hasDomain || !hasWhyMatched || !hasSources || !hasLastVerified) {
        return false;
    }

    // ── Descriptive fields ──
    const hasIndustry =
        typeof c.industry === 'string' &&
        c.industry.trim().length > 0 &&
        c.industry !== 'Not confirmed.';

    const hasLocation =
        typeof c.location === 'string' &&
        c.location.trim().length > 0 &&
        c.location !== 'Not confirmed.';

    const hasCompanySize =
        typeof c.companySize === 'string' &&
        c.companySize.trim().length > 0 &&
        c.companySize !== 'Not confirmed.' &&
        (c.companySizeStatus === 'verified' ||
         c.companySizeStatus === 'estimated');

    const hasInformation =
        typeof c.companyInformation === 'string' &&
        c.companyInformation.trim().length > 0;

    return hasIndustry && hasLocation && hasCompanySize && hasInformation;
}

// A partial company is incomplete but still has a domain, a verified
// email and a real phone number.
function isQualifiedPartial(c) {
    if (!c || typeof c !== 'object') return false;

    const hasDomain =
        typeof c.officialWebsite === 'string' &&
        c.officialWebsite.trim().length > 0;

    return hasDomain && hasVerifiedEmailAndPhone(c);
}

// ────────────────────────────────────────────────────────────────
// FORMAT REPLY
// ────────────────────────────────────────────────────────────────

function formatReply(companies) {
    if (!Array.isArray(companies) || companies.length === 0) {
        return '⚠️ No company data was returned.';
    }

    const blocks = [];

    for (let i = 0; i < companies.length; i++) {
        const c = companies[i] || {};

        const name = (typeof c.companyName === 'string' && c.companyName.trim())
            ? c.companyName.trim() : `Company ${i + 1}`;

        const websiteDisplay = (typeof c.officialWebsite === 'string' && c.officialWebsite.trim())
            ? c.officialWebsite.trim() : 'Not confirmed.';

        const industryDisplay = (typeof c.industry === 'string' && c.industry.trim())
            ? c.industry.trim() : 'Not confirmed.';

        const locationDisplay = (typeof c.location === 'string' && c.location.trim())
            ? c.location.trim() : 'Not confirmed.';

        // companySize — FieldParser already stores the "(estimated)"
        // label inside the value, so it is shown exactly as stored.
        const companySizeDisplay =
            (typeof c.companySize === 'string' && c.companySize.trim())
                ? c.companySize.trim()
                : 'Not confirmed.';

        let emailDisplay = 'Not found';
        if (c.email) {
            if (c.emailStatus === 'predicted') {
                emailDisplay = `${c.email} (predicted — not verified)`;
            } else {
                emailDisplay = c.email;
            }
        }

        let infoDisplay = 'Not available';
        if (typeof c.companyInformation === 'string' && c.companyInformation.trim()) {
            infoDisplay = c.informationStatus === 'estimated'
                ? `${c.companyInformation.trim()} (AI estimate)`
                : c.companyInformation.trim();
        }

        const phoneDisplay = (typeof c.phoneNumber === 'string' && c.phoneNumber.trim())
            ? c.phoneNumber.trim() : 'Not found';

        const whyMatchedDisplay = (typeof c.whyMatched === 'string' && c.whyMatched.trim())
            ? c.whyMatched.trim() : 'No explanation was provided.';

        let sourceUrlsDisplay = 'No sources recorded.';
        if (Array.isArray(c.sourceUrls) && c.sourceUrls.length > 0) {
            sourceUrlsDisplay = c.sourceUrls
                .filter((u) => typeof u === 'string' && u.trim().length > 0)
                .map((u) => `  • ${u.trim()}`)
                .join('\n');
        }

        let lastVerifiedDisplay = 'Not recorded.';
        if (typeof c.lastVerified === 'string' && c.lastVerified.trim().length > 0) {
            try {
                const d = new Date(c.lastVerified);
                lastVerifiedDisplay = isNaN(d.getTime())
                    ? c.lastVerified.trim()
                    : d.toUTCString();
            } catch (_) {
                lastVerifiedDisplay = c.lastVerified.trim();
            }
        }

        blocks.push([
            `**Company ${i + 1}**`,
            '',
            `Company name: ${name}`,
            `Official website: ${websiteDisplay}`,
            `Industry: ${industryDisplay}`,
            `Location: ${locationDisplay}`,
            `Company size: ${companySizeDisplay}`,
            `Company email: ${emailDisplay}`,
            `Company phone number: ${phoneDisplay}`,
            `Company information: ${infoDisplay}`,
            `Why it matched: ${whyMatchedDisplay}`,
            `Source URL(s):\n${sourceUrlsDisplay}`,
            `Last verified: ${lastVerifiedDisplay}`,
        ].join('\n'));
    }

    return blocks.join('\n\n');
}

// ────────────────────────────────────────────────────────────────
// PERSISTENCE
// ────────────────────────────────────────────────────────────────

async function saveLeadBeforeEmit(userId, query, companies, log) {
    if (!userId) return null;
    if (!Array.isArray(companies) || companies.length === 0) return null;

    try {
        const expiresAt = new Date(Date.now() + TTL_MS);
        const doc = await Lead.findOneAndUpdate(
            { userId, query: query.trim() },
            {
                $set: { companies, createdAt: new Date(), expiresAt },
                $setOnInsert: { userId, query: query.trim() },
            },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );
        log?.done?.('s5 save', { id: String(doc._id), count: companies.length });
        return doc;
    } catch (err) {
        log?.fail?.('s5 save', err);
        return null;
    }
}

async function saveHistoryBeforePipeline(userId, query, log) {
    if (!userId) return null;
    const cleanQuery = (query || '').trim();
    if (!cleanQuery || cleanQuery.length > 500) return null;

    try {
        const doc = await SearchHistory.findOneAndUpdate(
            { userId, query: cleanQuery },
            { $set: { createdAt: new Date() } },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );
        log?.done?.('history save', { id: String(doc._id) });
        return doc;
    } catch (err) {
        log?.fail?.('history save', err);
        return null;
    }
}

// ────────────────────────────────────────────────────────────────
// SEARCH COUNTER
// ────────────────────────────────────────────────────────────────

function makeSearchCounter() {
    let used = 0;
    return {
        add(n = 1) { used += n; return used; },
        get() { return used; },
        remaining() { return MAX_TAVILY_SEARCHES - used; },
        canAfford(n) { return used + n <= MAX_TAVILY_SEARCHES; },
    };
}

// Estimated Tavily cost of running one extra round on a batch:
//   Resolver  — 1 search per candidate without a known domain
//   Extract   — 1 call per 20 URLs (ContactFinder is free)
function estimateRoundCost(batch) {
    const resolverCost = batch.filter((c) => !c.likelyDomain).length;
    const extractCost = Math.ceil(
        (batch.length * URLS_PER_COMPANY_ESTIMATE) / URLS_PER_EXTRACT_CALL
    );
    return resolverCost + extractCost;
}

// ────────────────────────────────────────────────────────────────
// ORCHESTRATOR
// ────────────────────────────────────────────────────────────────

async function generateFreeResponse(
    message,
    history,
    userProfile,
    onProgress,
    options = {},
    onStage = () => {},
    userId = null,
    query = null
) {
    const searchId = Math.random().toString(36).slice(2, 10);
    const log = makeLogger(`search:${searchId}`);
    const leadQuery = (query || message || '').trim();
    const city = extractCity(message);
    const counter = makeSearchCounter();

    log.start('request', { message, userId: userId || 'anonymous', city });
    const emit = typeof onStage === 'function' ? onStage : () => {};

    try {
        await saveHistoryBeforePipeline(userId, leadQuery, log);

        // ══════════════════════════════════════════════════════════
        // s1 — Seeker (6 parallel searches)
        // ══════════════════════════════════════════════════════════
        log.start('s1 understanding');
        emit(STAGE_IDS.UNDERSTANDING, { status: 'processing' });

        let seekerOutput = null;
        try {
            seekerOutput = await seekerRequest(message);
            counter.add(
                Array.isArray(seekerOutput?.searches) ? seekerOutput.searches.length : 0
            );
            log.done('s1 understanding', {
                searches: Array.isArray(seekerOutput?.searches) ? seekerOutput.searches.length : 0,
                searchesUsed: counter.get(),
            });
        } catch (err) {
            log.fail('s1 understanding', err);
            seekerOutput = { message: 'Our server is currently experiencing high traffic. Please try again shortly.' };
        }
        emit(STAGE_IDS.UNDERSTANDING, { status: 'completed', data: { message } });

        // ══════════════════════════════════════════════════════════
        // s2 — CandidateBuilder (extract 45 companies)
        // ══════════════════════════════════════════════════════════
        log.start('s2 candidates');
        emit(STAGE_IDS.DISCOVERY, { status: 'processing' });

        let candidateOutput = null;
        try {
            candidateOutput = await candidateBuilderRequest(seekerOutput, message);
            log.done('s2 candidates', {
                count: Array.isArray(candidateOutput?.companies) ? candidateOutput.companies.length : 0,
            });
        } catch (err) {
            log.fail('s2 candidates', err);
            candidateOutput = { message: 'Our server is currently experiencing high traffic. Please try again shortly.' };
        }
        emit(STAGE_IDS.DISCOVERY, {
            status: 'completed',
            data: { count: Array.isArray(candidateOutput?.companies) ? candidateOutput.companies.length : 0 },
        });

        // ══════════════════════════════════════════════════════════
        // s3 — Resolver + ContactFinder
        // ══════════════════════════════════════════════════════════
        log.start('s3 resolver+contacts');
        emit(STAGE_IDS.DOMAIN, { status: 'processing' });

        const allCandidates = Array.isArray(candidateOutput?.companies)
            ? candidateOutput.companies
            : [];

        const candidatesWithDomain = allCandidates.filter((c) => c.likelyDomain).length;
        const candidatesWithoutDomain = allCandidates.length - candidatesWithDomain;

        log.progress('s3 budget check', {
            candidatesWithoutDomain,
            remainingBeforeResolver: counter.remaining(),
        });

        let resolverOutput = null;
        try {
            resolverOutput = await resolverRequest(candidateOutput, city);
            counter.add(candidatesWithoutDomain);
            log.done('s3a resolver', {
                resolved: Array.isArray(resolverOutput?.companies) ? resolverOutput.companies.length : 0,
                searchesUsed: counter.get(),
            });
        } catch (err) {
            log.fail('s3a resolver', err);
            resolverOutput = { message: 'Our server is currently experiencing high traffic. Please try again shortly.' };
        }

        const resolvedCompanies = Array.isArray(resolverOutput?.companies)
            ? resolverOutput.companies.length
            : 0;

        // ContactFinder builds URLs locally — it costs 0 Tavily credits.
        let contactOutput = null;
        try {
            contactOutput = await contactFinderRequest(resolverOutput);
            log.done('s3b contacts', {
                withUrls: Array.isArray(contactOutput?.companies) ? contactOutput.companies.length : 0,
                searchesUsed: counter.get(),
            });
        } catch (err) {
            log.fail('s3b contacts', err);
            contactOutput = { message: 'Our server is currently experiencing high traffic. Please try again shortly.' };
        }

        emit(STAGE_IDS.DOMAIN, {
            status: 'completed',
            data: {
                resolved: resolvedCompanies,
                withUrls: Array.isArray(contactOutput?.companies) ? contactOutput.companies.length : 0,
                searchesUsed: counter.get(),
            },
        });

        // ══════════════════════════════════════════════════════════
        // s4 — BatchExtract
        // ══════════════════════════════════════════════════════════
        log.start('s4 extract');
        emit(STAGE_IDS.CONTACT_PAGES, { status: 'processing' });

        let extractOutput = null;
        try {
            extractOutput = await batchExtractRequest(contactOutput);

            let totalUrls = 0;
            if (Array.isArray(contactOutput?.companies)) {
                for (const c of contactOutput.companies) {
                    if (Array.isArray(c.contactUrls)) totalUrls += c.contactUrls.length;
                }
            }
            const extractCalls = Math.ceil(totalUrls / URLS_PER_EXTRACT_CALL);
            counter.add(extractCalls);

            log.done('s4 extract', {
                extracted: Array.isArray(extractOutput?.companies) ? extractOutput.companies.length : 0,
                extractCalls,
                searchesUsed: counter.get(),
            });
        } catch (err) {
            log.fail('s4 extract', err);
            extractOutput = { message: 'Our server is currently experiencing high traffic. Please try again shortly.' };
        }
        emit(STAGE_IDS.CONTACT_PAGES, {
            status: 'completed',
            data: {
                extracted: Array.isArray(extractOutput?.companies) ? extractOutput.companies.length : 0,
                searchesUsed: counter.get(),
            },
        });

        // ══════════════════════════════════════════════════════════
        // s5 — FieldParser (Round 1)
        // ══════════════════════════════════════════════════════════
        log.start('s5 parser round 1');
        emit(STAGE_IDS.COMPANY_DATA, { status: 'processing' });

        let parserOutput = null;
        try {
            parserOutput = await fieldParserRequest(extractOutput, message);
            log.done('s5 parser round 1', {
                companies: Array.isArray(parserOutput?.companies) ? parserOutput.companies.length : 0,
            });
        } catch (err) {
            log.fail('s5 parser round 1', err);
            parserOutput = { message: 'Our server is currently experiencing high traffic. Please try again shortly.' };
        }

        const allParsed = Array.isArray(parserOutput?.companies) ? parserOutput.companies : [];

        let complete = allParsed.filter(hasAll13Fields);
        let incomplete = allParsed.filter((c) => !hasAll13Fields(c));

        log.progress('s5 round 1 tally', {
            parsed: allParsed.length,
            complete: complete.length,
            incomplete: incomplete.length,
            searchesUsed: counter.get(),
        });

        // ══════════════════════════════════════════════════════════
        // COMPLETION LOOP — up to MAX_EXTRA_ROUNDS extra rounds
        // Stops when:
        //   - complete >= TARGET_COMPLETE (10)
        //   - budget remaining < ROUND_BUDGET_FLOOR (15)
        //   - candidate pool is exhausted
        //   - MAX_EXTRA_ROUNDS reached
        // ══════════════════════════════════════════════════════════

        // A candidate counts as "already processed" if round 1's
        // Resolver returned it, or if a parsed company carries its name.
        const processedNames = new Set();

        if (Array.isArray(resolverOutput?.companies)) {
            for (const c of resolverOutput.companies) {
                processedNames.add(normName(c?.name));
            }
        }
        for (const c of allParsed) {
            processedNames.add(normName(c?.companyName));
        }

        let remainingCandidates = allCandidates.filter(
            (c) => !processedNames.has(normName(c?.name))
        );

        let round = 0;

        while (
            complete.length < TARGET_COMPLETE &&
            remainingCandidates.length > 0 &&
            round < MAX_EXTRA_ROUNDS &&
            counter.remaining() >= ROUND_BUDGET_FLOOR
        ) {
            // Take the next batch, then shrink it until its estimated
            // cost fits inside the remaining budget (hard ceiling).
            const batch = remainingCandidates.slice(0, EXTRA_BATCH_SIZE);
            while (batch.length > 0 && estimateRoundCost(batch) > counter.remaining()) {
                batch.pop();
            }

            if (batch.length === 0) {
                log.progress('s5 completion loop stopped — batch does not fit budget', {
                    remaining: counter.remaining(),
                });
                break;
            }

            round++;
            remainingCandidates = remainingCandidates.slice(batch.length);

            log.progress(`s5 completion round ${round} — starting`, {
                complete: complete.length,
                batchSize: batch.length,
                estimatedCost: estimateRoundCost(batch),
                remainingCandidates: remainingCandidates.length,
                searchesRemaining: counter.remaining(),
            });

            // ── Resolver ──
            let extraResolverOutput = null;
            try {
                extraResolverOutput = await resolverRequest(
                    { companies: batch },
                    city
                );
                counter.add(batch.filter((c) => !c.likelyDomain).length);
            } catch (err) {
                log.fail(`s5 extra resolver round ${round}`, err);
            }

            // ── ContactFinder (0 Tavily credits) ──
            let extraContactOutput = null;
            try {
                extraContactOutput = await contactFinderRequest(extraResolverOutput);
            } catch (err) {
                log.fail(`s5 extra contacts round ${round}`, err);
            }

            // ── BatchExtract ──
            let extraExtractOutput = null;
            try {
                extraExtractOutput = await batchExtractRequest(extraContactOutput);

                let totalUrls = 0;
                if (Array.isArray(extraContactOutput?.companies)) {
                    for (const c of extraContactOutput.companies) {
                        if (Array.isArray(c.contactUrls)) totalUrls += c.contactUrls.length;
                    }
                }
                counter.add(Math.ceil(totalUrls / URLS_PER_EXTRACT_CALL));
            } catch (err) {
                log.fail(`s5 extra extract round ${round}`, err);
            }

            // ── FieldParser ──
            let extraParserOutput = null;
            try {
                extraParserOutput = await fieldParserRequest(extraExtractOutput, message);
            } catch (err) {
                log.fail(`s5 extra parser round ${round}`, err);
            }

            const extraParsed = Array.isArray(extraParserOutput?.companies)
                ? extraParserOutput.companies
                : [];

            const extraComplete = extraParsed.filter(hasAll13Fields);
            const extraIncomplete = extraParsed.filter((c) => !hasAll13Fields(c));

            complete = complete.concat(extraComplete);
            incomplete = incomplete.concat(extraIncomplete);

            log.done(`s5 completion round ${round}`, {
                extraComplete: extraComplete.length,
                totalComplete: complete.length,
                searchesUsed: counter.get(),
            });
        }

        // ══════════════════════════════════════════════════════════
        // FINAL ASSEMBLY
        //   1. Take complete companies, up to 10.
        //   2. If fewer than 10, fill with partials that still have
        //      a domain + verified email + real phone.
        //   3. Return what is available — never invent companies.
        // ══════════════════════════════════════════════════════════
        const finalCompanies = [];

        for (const c of complete) {
            if (finalCompanies.length >= TARGET_COMPLETE) break;
            finalCompanies.push(c);
        }

        const completeCount = finalCompanies.length;

        for (const c of incomplete) {
            if (finalCompanies.length >= TARGET_COMPLETE) break;
            if (isQualifiedPartial(c)) finalCompanies.push(c);
        }

        const incompleteCount = finalCompanies.length - completeCount;

        log.progress('final assembly', {
            complete: completeCount,
            partial: incompleteCount,
            finalTotal: finalCompanies.length,
            metTarget: completeCount >= MIN_ACCEPTABLE_COMPLETE,
            searchesUsed: counter.get(),
            searchesRemaining: counter.remaining(),
        });

        // Save BEFORE emit
        await saveLeadBeforeEmit(userId, leadQuery, finalCompanies, log);

        emit(STAGE_IDS.COMPANY_DATA, {
            status: 'completed',
            data: {
                companies: finalCompanies,
                completeCount,
                incompleteCount,
            },
        });

        const reply = formatReply(finalCompanies);
        const meta = {
            companies: finalCompanies,
            completeCount,
            incompleteCount,
            searchesUsed: counter.get(),
        };

        emit(STAGE_IDS.DONE, { completed: true });
        log.done('request', {
            companies: meta.companies.length,
            complete: meta.completeCount,
            searchesUsed: meta.searchesUsed,
        });

        return { reply, meta };
    } catch (error) {
        log.fail('request', error);
        emit(STAGE_IDS.ERROR, { message: error?.message || 'Pipeline failed' });
        throw error;
    }
}

// ────────────────────────────────────────────────────────────────
// EXPORTS
// ────────────────────────────────────────────────────────────────

module.exports = {
    generateFreeResponse,
    STAGE_IDS,
};
