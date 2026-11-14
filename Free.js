// ────────────────────────────────────────────────────────────────
// Free.js — Orchestrator (gate → paid pipeline → completion → restarts → top-up)
// ────────────────────────────────────────────────────────────────
'use strict';

const OpenAI = require('openai');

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

// ── Pool gate ──
// The paid stages only run once the pre-verified pool reaches this size.
const POOL_TARGET = 20;
const MAX_POOL_RESTARTS = 1;          // deeper fresh searches to fill the pool

// Round 1 only processes this many gated candidates, so budget is left
// for extra rounds and fresh restarts.
const ROUND1_MAX_CANDIDATES = 25;

// Extra rounds = leftover-candidate rounds + fresh-search restarts.
const MAX_EXTRA_ROUNDS = 4;
const MAX_RESTARTS = 2;
const ROUND_BUDGET_FLOOR = 15;
const RESTART_BUDGET_FLOOR = 25;
const EXTRA_BATCH_SIZE = 15;

// ── Top-up pass ──
const TOPUP_BUDGET = 30;
const TOPUP_MIN_BUDGET = 15;
const MAX_TOPUP_ROUNDS = 2;
const MAX_TOPUP_RESTARTS = 2;
const TOPUP_CANDIDATES_PER_MISSING = 4;

// Must match MAX_URLS_PER_COMPANY in ContactFinder.js.
const URLS_PER_COMPANY_ESTIMATE = 5;
const URLS_PER_EXTRACT_CALL = 20;

const MAX_REJECT_LOG_LINES = 15;

// ── Gate settings ──
const GATE_MODEL = 'gpt-4o-mini';
const GATE_BATCH_SIZE = 20;

// Directory, aggregator and social domains. Never a company's own site.
const AGGREGATOR_DOMAINS = [
    'linkedin.com', 'crunchbase.com', 'yelp.com', 'facebook.com',
    'twitter.com', 'x.com', 'instagram.com', 'youtube.com', 'wikipedia.org',
    'glassdoor.com', 'indeed.com', 'bloomberg.com', 'reuters.com',
    'techcrunch.com', 'forbes.com', 'clutch.co', 'g2.com', 'capterra.com',
    'trustpilot.com', 'yellowpages.com', 'bbb.org', 'dnb.com', 'zoominfo.com',
    'tavily.com', 'medium.com', 'reddit.com', 'quora.com', 'pinterest.com',
];

const STAGE_IDS = {
    UNDERSTANDING:  's1',
    DISCOVERY:      's2',
    DOMAIN:         's3',
    CONTACT_PAGES:  's4',
    COMPANY_DATA:   's5',
    DONE:           'done',
    ERROR:          'error',
};

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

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
// CITY + NORMALIZERS
// ────────────────────────────────────────────────────────────────

function extractCity(message) {
    if (typeof message !== 'string') return '';
    const match = message.match(
        /\b(?:in|at|near)\s+([A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+)*)/
    );
    return match ? match[1].trim() : '';
}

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
// GATE — LAYER 1 (free checks)
// ────────────────────────────────────────────────────────────────
//
// Returns null when the candidate passes, or a reason string when it
// should be dropped. Uses only fields already on the candidate.

function isAggregatorDomain(domain) {
    if (!domain) return false;
    return AGGREGATOR_DOMAINS.some(
        (bad) => domain === bad || domain.endsWith(`.${bad}`)
    );
}

function gateLayer1Reason(c, city, industryTerms) {
    const domain = normDomain(c?.likelyDomain || c?.domain || c?.officialWebsite);
    const name = normName(c?.name);
    const snippet = `${c?.snippet || ''} ${c?.reason || ''}`.toLowerCase();

    if (!name && !domain) return 'no name or domain';
    if (domain && isAggregatorDomain(domain)) return 'aggregator/directory domain';

    const cityLower = city.toLowerCase();
    const mentionsCity = !cityLower || name.includes(cityLower) || snippet.includes(cityLower) || domain.includes(cityLower);
    if (!mentionsCity) return `no mention of "${city}"`;

    const mentionsIndustry =
        industryTerms.length === 0 ||
        industryTerms.some((t) => name.includes(t) || snippet.includes(t) || domain.includes(t));
    if (!mentionsIndustry) return 'no industry term in name or snippet';

    return null;
}

// Pulls simple industry terms from the message: words longer than 3
// letters that are not stopwords or the city.
const STOPWORDS = new Set([
    'companies', 'company', 'find', 'show', 'give', 'list', 'with', 'that',
    'have', 'from', 'about', 'their', 'there', 'some', 'best', 'top', 'more',
    'please', 'need', 'want', 'looking', 'sites', 'websites', 'website',
]);

function extractIndustryTerms(message, city) {
    if (typeof message !== 'string') return [];
    const cityLower = city.toLowerCase();
    const words = message.toLowerCase().match(/[a-z][a-z-]{3,}/g) || [];
    const out = [];
    for (const w of words) {
        if (STOPWORDS.has(w) || w === cityLower) continue;
        if (!out.includes(w)) out.push(w);
        if (out.length >= 5) break;
    }
    return out;
}

// ────────────────────────────────────────────────────────────────
// GATE — LAYER 2 (cheap AI check on survivors)
// ────────────────────────────────────────────────────────────────

const GATE_INSTRUCTIONS = `
You are checking candidate companies against a user request.
For each candidate, decide keep or drop. Keep only companies that are
clearly relevant to the request's industry, niche and location, and
that look like a real company's own business. Drop directories,
articles, job boards, and off-topic companies.

Return only valid JSON:
{ "decisions": [ { "index": 0, "keep": true, "reason": "short reason" } ] }
Do not explain outside the JSON.
`;

// Returns a Map of index → { keep, reason }. Falls back to keeping
// everyone if the AI call fails, so the gate never stalls the pipeline.
async function gateLayer2(batch, message) {
    const result = new Map();
    const payload = batch.map((c, i) => ({
        index: i,
        name: c?.name || '',
        domain: c?.likelyDomain || c?.domain || '',
        snippet: (c?.snippet || c?.reason || '').slice(0, 300),
    }));

    try {
        const completion = await openai.chat.completions.create({
            model: GATE_MODEL,
            temperature: 0,
            response_format: { type: 'json_object' },
            messages: [
                { role: 'system', content: GATE_INSTRUCTIONS },
                {
                    role: 'user',
                    content: `User request:\n${message}\n\nCandidates:\n${JSON.stringify(payload)}`,
                },
            ],
        });
        const parsed = JSON.parse(completion.choices?.[0]?.message?.content || '{}');
        for (const d of Array.isArray(parsed?.decisions) ? parsed.decisions : []) {
            if (Number.isInteger(d?.index)) {
                result.set(d.index, {
                    keep: d.keep === true,
                    reason: typeof d.reason === 'string' ? d.reason : '',
                });
            }
        }
    } catch (err) {
        console.error('[Gate] Layer 2 failed, keeping batch:', err?.message || err);
    }

    // Anything the AI did not mention is kept, so a partial answer never
    // silently drops companies.
    batch.forEach((_, i) => {
        if (!result.has(i)) result.set(i, { keep: true, reason: 'not judged' });
    });
    return result;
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
    const industryTerms = extractIndustryTerms(message, city);
    const counter = makeSearchCounter();

    log.start('request', { message, userId: userId || 'anonymous', city, industryTerms });
    const emit = typeof onStage === 'function' ? onStage : () => {};

    // ── Seen tracking (de-duplication across ALL rounds, including rejects) ──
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

    // ── Gate: Layer 1 then Layer 2 on a list of raw candidates ──
    // Returns the candidates that passed both layers. Every drop is logged.
    async function gateCandidates(candidates, label) {
        const layer1Passed = [];
        const layer1Drops = [];

        for (const c of candidates) {
            const reason = gateLayer1Reason(c, city, industryTerms);
            if (reason) layer1Drops.push({ name: c?.name || 'unknown', reason });
            else layer1Passed.push(c);
        }

        const layer2Passed = [];
        const layer2Drops = [];

        for (let i = 0; i < layer1Passed.length; i += GATE_BATCH_SIZE) {
            const batch = layer1Passed.slice(i, i + GATE_BATCH_SIZE);
            const decisions = await gateLayer2(batch, message);

            batch.forEach((c, j) => {
                const d = decisions.get(j);
                if (d && d.keep) layer2Passed.push(c);
                else layer2Drops.push({ name: c?.name || 'unknown', reason: d?.reason || 'dropped' });
            });
        }

        log.progress(`${label} gate`, {
            in: candidates.length,
            layer1Dropped: layer1Drops.length,
            layer2Dropped: layer2Drops.length,
            passed: layer2Passed.length,
            layer1Drops: layer1Drops.slice(0, MAX_REJECT_LOG_LINES),
            layer2Drops: layer2Drops.slice(0, MAX_REJECT_LOG_LINES),
        });

        return layer2Passed;
    }

    // Runs one batch through Resolver → ContactFinder → Extract → FieldParser.
    async function runBatch(batch, label) {
        let resolverOut = null;
        try {
            resolverOut = await resolverRequest({ companies: batch }, city);
            counter.add(batch.filter((c) => !c.likelyDomain).length);
        } catch (err) {
            log.fail(`${label} resolver`, err);
        }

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

    // Runs a FRESH SEARCH: Seeker → CandidateBuilder → de-duplicate.
    // Returns new candidates (possibly empty), or null if the search failed.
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
        // s2 — CandidateBuilder (15–20 candidates, deeper queries)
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
        // POOL GATE — build a pre-verified pool of POOL_TARGET before
        // any paid credits are spent. Deeper fresh search if short.
        // ══════════════════════════════════════════════════════════
        log.start('s2b pool gate');

        const rawCandidates = Array.isArray(candidateOutput?.companies)
            ? candidateOutput.companies
            : [];

        const uniqueRaw = [];
        for (const c of rawCandidates) {
            if (!isNewCandidate(c)) continue;
            markSeen(c);
            uniqueRaw.push(c);
        }

        let pool = await gateCandidates(uniqueRaw, 'pool 1');

        let poolRestarts = 0;
        while (pool.length < POOL_TARGET && poolRestarts < MAX_POOL_RESTARTS) {
            if (counter.remaining() < RESTART_BUDGET_FLOOR) {
                log.progress('pool gate — fresh search skipped, budget below floor', {
                    remaining: counter.remaining(),
                });
                break;
            }
            poolRestarts++;

            const fresh = await fetchFreshCandidates(`pool restart ${poolRestarts}`, poolRestarts + 1);
            if (!fresh || fresh.length === 0) break;

            const freshPassed = await gateCandidates(fresh, `pool restart ${poolRestarts}`);
            pool = pool.concat(freshPassed);
        }

        log.progress('pool gate — finished', {
            pool: pool.length,
            target: POOL_TARGET,
            poolRestarts,
            searchesUsed: counter.get(),
        });

        // Round 1 takes the first ROUND1_MAX_CANDIDATES; the rest wait as leftovers.
        const round1Candidates = pool.slice(0, ROUND1_MAX_CANDIDATES);
        let remainingCandidates = pool.slice(ROUND1_MAX_CANDIDATES);

        // ══════════════════════════════════════════════════════════
        // s3 — Resolver + ContactFinder (round 1, gated pool only)
        // ══════════════════════════════════════════════════════════
        log.start('s3 resolver+contacts');
        emit(STAGE_IDS.DOMAIN, { status: 'processing' });

        const candidatesWithoutDomain = round1Candidates.filter((c) => !c.likelyDomain).length;

        log.progress('s3 budget check', {
            poolSize: pool.length,
            round1: round1Candidates.length,
            leftovers: remainingCandidates.length,
            candidatesWithoutDomain,
            remainingBeforeResolver: counter.remaining(),
        });

        let resolverOutput = null;
        try {
            resolverOutput = await resolverRequest(
                { ...candidateOutput, companies: round1Candidates },
                city
            );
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
        // EXTRA ROUNDS — leftover gated candidates first, then fresh searches
        // ══════════════════════════════════════════════════════════
        let extraRounds = 0;
        let restarts = 0;

        while (
            valid.length < TARGET_VALID &&
            extraRounds < MAX_EXTRA_ROUNDS
        ) {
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

                remainingCandidates = await gateCandidates(fresh, `s5 restart ${restarts}`);
                if (remainingCandidates.length === 0) continue;
            } else if (counter.remaining() < ROUND_BUDGET_FLOOR) {
                log.progress('s5 extra round skipped — budget below floor', {
                    remaining: counter.remaining(),
                    floor: ROUND_BUDGET_FLOOR,
                });
                break;
            }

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

                    remainingCandidates = await gateCandidates(
                        fresh,
                        `s5 top-up fresh ${topupRestarts}`
                    );
                    if (remainingCandidates.length === 0) continue;
                }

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
        // FINAL ASSEMBLY — only valid leads, de-duplicated, capped at 10.
        // ══════════════════════════════════════════════════════════
        const finalCompanies = dedupeCompanies(valid).slice(0, TARGET_VALID);
        const validCount = finalCompanies.length;

        log.progress('final assembly', {
            valid: validCount,
            rejectedTotal: rejectedCount,
            metTarget: validCount >= TARGET_VALID,
            poolRestarts,
            extraRounds,
            restarts,
            topupRounds,
            topupRestarts,
            searchesUsed: counter.get(),
        });

        await saveLeadBeforeEmit(userId, leadQuery, finalCompanies, log);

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
