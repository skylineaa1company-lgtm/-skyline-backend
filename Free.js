// ────────────────────────────────────────────────────────────────
// Free.js — Orchestrator (6-stage pipeline + completion + restarts + top-up)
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

const TARGET_VALID = 10;
const MAX_TAVILY_SEARCHES = 90;       // ceiling for the main pipeline

// Round 1 only processes this many candidates, so budget is left
// for extra rounds and fresh restarts.
const ROUND1_MAX_CANDIDATES = 25;

// Extra rounds = leftover-candidate rounds + fresh-search restarts.
const MAX_EXTRA_ROUNDS = 4;
const MAX_RESTARTS = 2;               // fresh searches from Seeker
const ROUND_BUDGET_FLOOR = 15;        // min budget to run a leftover round
const RESTART_BUDGET_FLOOR = 25;      // min budget to start a fresh search
const EXTRA_BATCH_SIZE = 15;

// ── Top-up pass ──
// Runs ONLY when the main pipeline ends with fewer than TARGET_VALID
// valid companies. It gets its own budget, counted from the moment it
// starts, so a search that reaches 10 costs nothing extra.
// Worst case total = credits used by the main pipeline + TOPUP_BUDGET.
const TOPUP_BUDGET = 30;
const TOPUP_MIN_BUDGET = 15;          // min budget to start a top-up step
const MAX_TOPUP_ROUNDS = 2;
const MAX_TOPUP_RESTARTS = 2;         // fresh searches allowed in top-up
const TOPUP_CANDIDATES_PER_MISSING = 4; // candidates to try per missing slot

// Must match MAX_URLS_PER_COMPANY in ContactFinder.js.
const URLS_PER_COMPANY_ESTIMATE = 5;
const URLS_PER_EXTRACT_CALL = 20;

// Max rejected companies logged per batch (keeps logs readable).
const MAX_REJECT_LOG_LINES = 15;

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
// NAME + DOMAIN NORMALIZERS (used for de-duplication)
// ────────────────────────────────────────────────────────────────

function normName(v) {
    return typeof v === 'string' ? v.trim().toLowerCase() : '';
}

function normDomain(v) {
    if (typeof v !== 'string') return '';
    return v
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/^www\./, '')
        .split('/')[0];
}

// ────────────────────────────────────────────────────────────────
// VALID-LEAD CHECK
// ────────────────────────────────────────────────────────────────
//
// REQUIRED (all 9 must be present, otherwise the company is dropped):
//   companyName, officialWebsite, companyInformation, industry,
//   location, email (verified), whyMatched, sourceUrls, lastVerified
//
// OPTIONAL (never blocks a company):
//   phoneNumber, companySize

function hasText(v) {
    return typeof v === 'string' && v.trim().length > 0;
}

function hasRealText(v) {
    return hasText(v) && v.trim() !== 'Not confirmed.' && v.trim() !== 'Not found.';
}

// Returns the list of required fields that are missing. Empty = valid.
function missingRequiredFields(c) {
    if (!c || typeof c !== 'object') return ['everything'];

    const missing = [];

    if (!hasText(c.companyName) || c.companyName === 'Unknown Company') {
        missing.push('companyName');
    }
    if (!hasText(c.officialWebsite)) missing.push('officialWebsite');
    if (!hasRealText(c.companyInformation)) missing.push('companyInformation');
    if (!hasRealText(c.industry)) missing.push('industry');
    if (!hasRealText(c.location)) missing.push('location');
    if (!hasText(c.email) || c.emailStatus !== 'verified') missing.push('email');
    if (!hasText(c.whyMatched)) missing.push('whyMatched');
    if (!Array.isArray(c.sourceUrls) || c.sourceUrls.length === 0) {
        missing.push('sourceUrls');
    }
    if (!hasText(c.lastVerified)) missing.push('lastVerified');

    return missing;
}

function isValidLead(c) {
    return missingRequiredFields(c).length === 0;
}

// Removes duplicate companies (same domain, or same name when there
// is no domain). Keeps the first occurrence.
function dedupeCompanies(list) {
    const seen = new Set();
    const out = [];

    for (const c of list) {
        const key =
            normDomain(c?.officialWebsite) || normName(c?.companyName);

        if (key && seen.has(key)) continue;
        if (key) seen.add(key);
        out.push(c);
    }

    return out;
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
//
// The ceiling can be raised once, for the top-up pass, so the top-up
// has its own budget counted from the moment it starts.

function makeSearchCounter() {
    let used = 0;
    let ceiling = MAX_TAVILY_SEARCHES;

    return {
        add(n = 1) { used += n; return used; },
        get() { return used; },
        remaining() { return ceiling - used; },
        canAfford(n) { return used + n <= ceiling; },
        setCeiling(n) { ceiling = n; },
        getCeiling() { return ceiling; },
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

    // ── Seen-company tracking (de-duplication across ALL rounds) ──
    // Includes rejected companies, so no credits are ever spent on a
    // company that was already tried.
    const seenNames = new Set();
    const seenDomains = new Set();
    const usedQueries = [];

    function markSeen(c) {
        const n = normName(c?.name || c?.companyName);
        const d = normDomain(c?.likelyDomain || c?.domain || c?.officialWebsite);
        if (n) seenNames.add(n);
        if (d) seenDomains.add(d);
    }

    function isNewCandidate(c) {
        const n = normName(c?.name);
        const d = normDomain(c?.likelyDomain || c?.domain);
        if (!n && !d) return false;
        if (n && seenNames.has(n)) return false;
        if (d && seenDomains.has(d)) return false;
        return true;
    }

    // Logs exactly which required fields each rejected company is missing.
    function logRejected(label, rejectedList) {
        if (!Array.isArray(rejectedList) || rejectedList.length === 0) return;

        const lines = rejectedList
            .slice(0, MAX_REJECT_LOG_LINES)
            .map((c) => `${c?.companyName || 'unknown'}: missing ${missingRequiredFields(c).join(', ')}`);

        log.progress(`${label} rejected`, {
            count: rejectedList.length,
            details: lines,
        });
    }

    // Runs one batch through Resolver → ContactFinder → Extract →
    // FieldParser, counting Tavily credits as it goes.
    async function runBatch(batch, label) {
        let resolverOut = null;
        try {
            resolverOut = await resolverRequest({ companies: batch }, city);
            counter.add(batch.filter((c) => !c.likelyDomain).length);
        } catch (err) {
            log.fail(`${label} resolver`, err);
        }

        // ContactFinder builds URLs locally — 0 Tavily credits.
        let contactOut = null;
        try {
            contactOut = await contactFinderRequest(resolverOut);
        } catch (err) {
            log.fail(`${label} contacts`, err);
        }

        let extractOut = null;
        try {
            extractOut = await batchExtractRequest(contactOut);

            let totalUrls = 0;
            if (Array.isArray(contactOut?.companies)) {
                for (const c of contactOut.companies) {
                    if (Array.isArray(c.contactUrls)) totalUrls += c.contactUrls.length;
                }
            }
            counter.add(Math.ceil(totalUrls / URLS_PER_EXTRACT_CALL));
        } catch (err) {
            log.fail(`${label} extract`, err);
        }

        let parserOut = null;
        try {
            parserOut = await fieldParserRequest(extractOut, message);
        } catch (err) {
            log.fail(`${label} parser`, err);
        }

        const parsed = Array.isArray(parserOut?.companies)
            ? parserOut.companies
            : [];

        for (const c of parsed) markSeen(c);

        return parsed;
    }

    // Runs a FRESH SEARCH: Seeker (new queries, excluding everything
    // seen so far) → CandidateBuilder → de-duplicate.
    // Returns an array of new candidates (possibly empty), or null if
    // the search itself failed.
    async function fetchFreshCandidates(label, roundNumber) {
        let freshSeeker = null;
        try {
            freshSeeker = await seekerRequest(message, {
                round: roundNumber,
                excludeCompanies: Array.from(seenNames),
                previousQueries: usedQueries,
            });
            counter.add(
                Array.isArray(freshSeeker?.searches) ? freshSeeker.searches.length : 0
            );
            if (Array.isArray(freshSeeker?.searches)) {
                usedQueries.push(...freshSeeker.searches);
            }
        } catch (err) {
            log.fail(`${label} seeker`, err);
            return null;
        }

        if (!Array.isArray(freshSeeker?.searches)) {
            log.progress(`${label} — seeker returned no searches`);
            return null;
        }

        let freshCandidateOutput = null;
        try {
            freshCandidateOutput = await candidateBuilderRequest(freshSeeker, message);
        } catch (err) {
            log.fail(`${label} candidates`, err);
            return null;
        }

        const freshRaw = Array.isArray(freshCandidateOutput?.companies)
            ? freshCandidateOutput.companies
            : [];

        const freshUnique = [];
        for (const c of freshRaw) {
            if (!isNewCandidate(c)) continue;
            markSeen(c);
            freshUnique.push(c);
        }

        log.progress(`${label} — new candidates`, {
            raw: freshRaw.length,
            newAfterDedupe: freshUnique.length,
            searchesUsed: counter.get(),
        });

        return freshUnique;
    }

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
            if (Array.isArray(seekerOutput?.searches)) {
                usedQueries.push(...seekerOutput.searches);
            }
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
        // s3 — Resolver + ContactFinder (round 1, capped)
        // ══════════════════════════════════════════════════════════
        log.start('s3 resolver+contacts');
        emit(STAGE_IDS.DOMAIN, { status: 'processing' });

        // De-duplicate the pool, then split: first ROUND1_MAX_CANDIDATES
        // go through round 1, the rest wait as leftovers.
        const uniqueCandidates = [];
        const rawCandidates = Array.isArray(candidateOutput?.companies)
            ? candidateOutput.companies
            : [];

        for (const c of rawCandidates) {
            if (!isNewCandidate(c)) continue;
            markSeen(c);
            uniqueCandidates.push(c);
        }

        const round1Candidates = uniqueCandidates.slice(0, ROUND1_MAX_CANDIDATES);
        let remainingCandidates = uniqueCandidates.slice(ROUND1_MAX_CANDIDATES);

        const candidatesWithoutDomain = round1Candidates.filter((c) => !c.likelyDomain).length;

        log.progress('s3 budget check', {
            poolSize: uniqueCandidates.length,
            round1: round1Candidates.length,
            leftovers: remainingCandidates.length,
            candidatesWithoutDomain,
            remainingBeforeResolver: counter.remaining(),
        });

        // If the candidate stage returned a fallback message, pass it
        // through unchanged so the downstream stages handle it as before.
        const resolverInput = Array.isArray(candidateOutput?.companies)
            ? { ...candidateOutput, companies: round1Candidates }
            : candidateOutput;

        let resolverOutput = null;
        try {
            resolverOutput = await resolverRequest(resolverInput, city);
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
        for (const c of allParsed) markSeen(c);

        let valid = allParsed.filter(isValidLead);
        const round1Rejected = allParsed.filter((c) => !isValidLead(c));
        let rejectedCount = round1Rejected.length;

        log.progress('s5 round 1 tally', {
            parsed: allParsed.length,
            valid: valid.length,
            rejected: rejectedCount,
            searchesUsed: counter.get(),
        });
        logRejected('s5 round 1', round1Rejected);

        // ══════════════════════════════════════════════════════════
        // EXTRA ROUNDS — leftover candidates first, then fresh searches
        //
        // Stops when:
        //   - valid >= TARGET_VALID (10)
        //   - MAX_EXTRA_ROUNDS reached
        //   - budget is below the floor for the next step
        //   - no new companies can be found (restarts used up)
        // ══════════════════════════════════════════════════════════
        let extraRounds = 0;
        let restarts = 0;

        while (
            valid.length < TARGET_VALID &&
            extraRounds < MAX_EXTRA_ROUNDS
        ) {
            // ── Need new candidates? Start a fresh search ──
            if (remainingCandidates.length === 0) {
                if (restarts >= MAX_RESTARTS) {
                    log.progress('s5 restarts exhausted', { restarts });
                    break;
                }
                if (counter.remaining() < RESTART_BUDGET_FLOOR) {
                    log.progress('s5 restart skipped — budget below floor', {
                        remaining: counter.remaining(),
                        floor: RESTART_BUDGET_FLOOR,
                    });
                    break;
                }

                restarts++;

                log.progress(`s5 restart ${restarts} — fresh search`, {
                    valid: valid.length,
                    searchesRemaining: counter.remaining(),
                });

                const fresh = await fetchFreshCandidates(
                    `s5 restart ${restarts}`,
                    restarts + 1
                );

                if (!fresh || fresh.length === 0) continue;

                remainingCandidates = fresh;
            } else if (counter.remaining() < ROUND_BUDGET_FLOOR) {
                log.progress('s5 extra round skipped — budget below floor', {
                    remaining: counter.remaining(),
                    floor: ROUND_BUDGET_FLOOR,
                });
                break;
            }

            // ── Take a batch and shrink it to fit the budget ──
            const batch = remainingCandidates.slice(0, EXTRA_BATCH_SIZE);
            while (batch.length > 0 && estimateRoundCost(batch) > counter.remaining()) {
                batch.pop();
            }

            if (batch.length === 0) {
                log.progress('s5 extra rounds stopped — batch does not fit budget', {
                    remaining: counter.remaining(),
                });
                break;
            }

            extraRounds++;
            remainingCandidates = remainingCandidates.slice(batch.length);

            log.progress(`s5 extra round ${extraRounds} — starting`, {
                valid: valid.length,
                batchSize: batch.length,
                estimatedCost: estimateRoundCost(batch),
                remainingCandidates: remainingCandidates.length,
                restartsUsed: restarts,
                searchesRemaining: counter.remaining(),
            });

            const extraParsed = await runBatch(batch, `s5 extra round ${extraRounds}`);

            const extraValid = extraParsed.filter(isValidLead);
            const extraRejected = extraParsed.filter((c) => !isValidLead(c));

            valid = valid.concat(extraValid);
            rejectedCount += extraRejected.length;

            log.done(`s5 extra round ${extraRounds}`, {
                extraValid: extraValid.length,
                totalValid: valid.length,
                searchesUsed: counter.get(),
            });
            logRejected(`s5 extra round ${extraRounds}`, extraRejected);
        }

        // ══════════════════════════════════════════════════════════
        // TOP-UP PASS — only when the main pipeline ended below 10
        //
        //   - Keeps every valid company already found.
        //   - Gets its own TOPUP_BUDGET, counted from this moment.
        //   - Targeted: tries only enough candidates to fill the
        //     missing slots.
        //   - Never retries a company already seen (valid or rejected).
        //   - New valid companies are merged in and capped at 10.
        // ══════════════════════════════════════════════════════════
        let topupRounds = 0;
        let topupRestarts = 0;
        const validBeforeTopup = dedupeCompanies(valid).length;
        const creditsBeforeTopup = counter.get();

        if (dedupeCompanies(valid).length < TARGET_VALID) {
            counter.setCeiling(counter.get() + TOPUP_BUDGET);

            log.progress('s5 top-up — starting', {
                valid: validBeforeTopup,
                missing: TARGET_VALID - validBeforeTopup,
                topupBudget: counter.remaining(),
                leftoverCandidates: remainingCandidates.length,
            });

            while (
                dedupeCompanies(valid).length < TARGET_VALID &&
                topupRounds < MAX_TOPUP_ROUNDS
            ) {
                if (counter.remaining() < TOPUP_MIN_BUDGET) {
                    log.progress('s5 top-up stopped — budget below floor', {
                        remaining: counter.remaining(),
                        floor: TOPUP_MIN_BUDGET,
                    });
                    break;
                }

                // Need candidates? Use leftovers first, then a fresh search.
                if (remainingCandidates.length === 0) {
                    if (topupRestarts >= MAX_TOPUP_RESTARTS) {
                        log.progress('s5 top-up stopped — no more fresh searches', {
                            topupRestarts,
                        });
                        break;
                    }

                    topupRestarts++;

                    log.progress(`s5 top-up fresh search ${topupRestarts}`, {
                        valid: dedupeCompanies(valid).length,
                        topupRemaining: counter.remaining(),
                    });

                    const fresh = await fetchFreshCandidates(
                        `s5 top-up fresh ${topupRestarts}`,
                        restarts + topupRestarts + 1
                    );

                    if (!fresh || fresh.length === 0) continue;

                    remainingCandidates = fresh;
                }

                // Targeted batch: only enough to fill the missing slots.
                const missing = TARGET_VALID - dedupeCompanies(valid).length;
                const targetedSize = Math.min(
                    EXTRA_BATCH_SIZE,
                    Math.max(missing * TOPUP_CANDIDATES_PER_MISSING, 6)
                );

                const batch = remainingCandidates.slice(0, targetedSize);
                while (batch.length > 0 && estimateRoundCost(batch) > counter.remaining()) {
                    batch.pop();
                }

                if (batch.length === 0) {
                    log.progress('s5 top-up stopped — batch does not fit budget', {
                        remaining: counter.remaining(),
                    });
                    break;
                }

                topupRounds++;
                remainingCandidates = remainingCandidates.slice(batch.length);

                log.progress(`s5 top-up round ${topupRounds} — starting`, {
                    valid: dedupeCompanies(valid).length,
                    missing,
                    batchSize: batch.length,
                    estimatedCost: estimateRoundCost(batch),
                    topupRemaining: counter.remaining(),
                });

                const topupParsed = await runBatch(batch, `s5 top-up round ${topupRounds}`);

                const topupValid = topupParsed.filter(isValidLead);
                const topupRejected = topupParsed.filter((c) => !isValidLead(c));

                valid = valid.concat(topupValid);
                rejectedCount += topupRejected.length;

                log.done(`s5 top-up round ${topupRounds}`, {
                    topupValid: topupValid.length,
                    totalValid: dedupeCompanies(valid).length,
                    searchesUsed: counter.get(),
                });
                logRejected(`s5 top-up round ${topupRounds}`, topupRejected);
            }

            log.progress('s5 top-up — finished', {
                validBefore: validBeforeTopup,
                validAfter: dedupeCompanies(valid).length,
                topupRounds,
                topupRestarts,
                topupCreditsUsed: counter.get() - creditsBeforeTopup,
            });
        }

        // ══════════════════════════════════════════════════════════
        // FINAL ASSEMBLY
        //   Only valid leads are output (all 9 required fields present).
        //   Phone and company size are optional. Nothing is padded.
        // ══════════════════════════════════════════════════════════
        const finalCompanies = dedupeCompanies(valid).slice(0, TARGET_VALID);
        const validCount = finalCompanies.length;

        log.progress('final assembly', {
            valid: validCount,
            rejectedTotal: rejectedCount,
            metTarget: validCount >= TARGET_VALID,
            extraRounds,
            restarts,
            topupRounds,
            topupRestarts,
            searchesUsed: counter.get(),
        });

        // Save BEFORE emit
        await saveLeadBeforeEmit(userId, leadQuery, finalCompanies, log);

        // completeCount / incompleteCount are kept for frontend compatibility.
        emit(STAGE_IDS.COMPANY_DATA, {
            status: 'completed',
            data: {
                companies: finalCompanies,
                completeCount: validCount,
                incompleteCount: 0,
            },
        });

        const reply = formatReply(finalCompanies);
        const meta = {
            companies: finalCompanies,
            completeCount: validCount,
            incompleteCount: 0,
            searchesUsed: counter.get(),
        };

        emit(STAGE_IDS.DONE, { completed: true });
        log.done('request', {
            companies: meta.companies.length,
            valid: validCount,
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
