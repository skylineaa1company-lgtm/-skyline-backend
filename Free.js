// ────────────────────────────────────────────────────────────────
// Free.js — Orchestrator (fires all stage events + saves Lead + history)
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
// STAGE IDs
// ────────────────────────────────────────────────────────────────
//
//  s1 — Understanding       → Seeker
//  s2 — Applying filters    → CandidateBuilder
//  s3 — Discovering cos.    → Resolver + ContactFinder
//  s4 — Checking info       → BatchExtract
//  s5 — Preparing results   → FieldParser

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

// Best-effort extraction of a city from the natural-language query.
// Handles patterns like:
//   "... in London"
//   "... in London, UK"
//   "... located in London."
function extractCity(message) {
    if (typeof message !== 'string') return '';

    const match = message.match(
        /\b(?:in|at|near)\s+([A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+)*)/
    );

    return match ? match[1].trim() : '';
}

// ────────────────────────────────────────────────────────────────
// FORMAT REPLY
// ────────────────────────────────────────────────────────────────
//
// Renders 11 fields per company from the FieldParser output.

function formatReply(fieldParserOutput) {
    if (
        fieldParserOutput &&
        typeof fieldParserOutput.message === 'string' &&
        fieldParserOutput.message.trim().length > 0
    ) {
        return `💬 ${fieldParserOutput.message}`;
    }

    const companies = Array.isArray(fieldParserOutput?.companies)
        ? fieldParserOutput.companies
        : [];

    if (companies.length === 0) {
        return '⚠️ No company data was returned.';
    }

    const blocks = [];

    for (let i = 0; i < companies.length; i++) {
        const c = companies[i] || {};

        const name =
            typeof c.companyName === 'string' && c.companyName.trim()
                ? c.companyName.trim()
                : `Company ${i + 1}`;

        const websiteDisplay =
            typeof c.officialWebsite === 'string' && c.officialWebsite.trim()
                ? c.officialWebsite.trim()
                : 'Not confirmed.';

        const industryDisplay =
            typeof c.industry === 'string' && c.industry.trim()
                ? c.industry.trim()
                : 'Not confirmed.';

        const locationDisplay =
            typeof c.location === 'string' && c.location.trim()
                ? c.location.trim()
                : 'Not confirmed.';

        const companySizeDisplay =
            typeof c.companySize === 'string' && c.companySize.trim()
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
            infoDisplay =
                c.informationStatus === 'estimated'
                    ? `${c.companyInformation.trim()} (AI estimate)`
                    : c.companyInformation.trim();
        }

        const phoneDisplay =
            typeof c.phoneNumber === 'string' && c.phoneNumber.trim()
                ? c.phoneNumber.trim()
                : 'Not found';

        const whyMatchedDisplay =
            typeof c.whyMatched === 'string' && c.whyMatched.trim()
                ? c.whyMatched.trim()
                : 'No explanation was provided.';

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

        const block = [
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
        ].join('\n');

        blocks.push(block);
    }

    return blocks.join('\n\n');
}

// ────────────────────────────────────────────────────────────────
// PERSISTENCE — save the Lead doc BEFORE emitting s5 to the frontend
// ────────────────────────────────────────────────────────────────

async function saveLeadBeforeEmit(userId, query, companies, log) {
    if (!userId) {
        log?.progress?.('s5 save SKIPPED — no userId resolved');
        return null;
    }
    if (!Array.isArray(companies) || companies.length === 0) {
        log?.progress?.('s5 save SKIPPED — no companies');
        return null;
    }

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

// ────────────────────────────────────────────────────────────────
// HISTORY — record this search in the user's history (upsert by query)
// ────────────────────────────────────────────────────────────────

async function saveHistoryBeforePipeline(userId, query, log) {
    if (!userId) {
        log?.progress?.('history save SKIPPED — no userId');
        return null;
    }
    const cleanQuery = (query || '').trim();
    if (!cleanQuery) {
        log?.progress?.('history save SKIPPED — empty query');
        return null;
    }
    if (cleanQuery.length > 500) {
        log?.progress?.('history save SKIPPED — query too long');
        return null;
    }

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

    log.start('request', { message, userId: userId || 'anonymous', city });
    const emit = typeof onStage === 'function' ? onStage : () => {};

    try {
        // ── History save — BEFORE s1 (failures still get logged) ──
        await saveHistoryBeforePipeline(userId, leadQuery, log);

        // ══════════════════════════════════════════════════════════════
        // s1 — Seeker (Understanding + Search Generation + Execution)
        // ══════════════════════════════════════════════════════════════
        log.start('s1 understanding');
        emit(STAGE_IDS.UNDERSTANDING, { status: 'processing' });

        let seekerOutput = null;
        try {
            seekerOutput = await seekerRequest(message);
            log.done('s1 understanding', {
                searches: Array.isArray(seekerOutput?.searches) ? seekerOutput.searches.length : 0,
            });
        } catch (err) {
            log.fail('s1 understanding', err);
            seekerOutput = { message: 'Our server is currently experiencing high traffic. Please try again shortly.' };
        }
        emit(STAGE_IDS.UNDERSTANDING, { status: 'completed', data: { message } });

        // ══════════════════════════════════════════════════════════════
        // s2 — CandidateBuilder (extract + dedupe + score companies)
        // ══════════════════════════════════════════════════════════════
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
            data: {
                count: Array.isArray(candidateOutput?.companies) ? candidateOutput.companies.length : 0,
            },
        });

        // ══════════════════════════════════════════════════════════════
        // s3 — Resolver + ContactFinder (domains + contact page URLs)
        // ══════════════════════════════════════════════════════════════
        log.start('s3 resolver+contacts');
        emit(STAGE_IDS.DOMAIN, { status: 'processing' });

        let resolverOutput = null;
        try {
            resolverOutput = await resolverRequest(candidateOutput, city);
            log.done('s3a resolver', {
                resolved: Array.isArray(resolverOutput?.companies) ? resolverOutput.companies.length : 0,
                unresolved: Array.isArray(resolverOutput?.unresolved) ? resolverOutput.unresolved.length : 0,
            });
        } catch (err) {
            log.fail('s3a resolver', err);
            resolverOutput = { message: 'Our server is currently experiencing high traffic. Please try again shortly.' };
        }

        let contactOutput = null;
        try {
            contactOutput = await contactFinderRequest(resolverOutput);
            log.done('s3b contacts', {
                withUrls: Array.isArray(contactOutput?.companies) ? contactOutput.companies.length : 0,
            });
        } catch (err) {
            log.fail('s3b contacts', err);
            contactOutput = { message: 'Our server is currently experiencing high traffic. Please try again shortly.' };
        }

        emit(STAGE_IDS.DOMAIN, {
            status: 'completed',
            data: {
                resolved: Array.isArray(resolverOutput?.companies) ? resolverOutput.companies.length : 0,
                withUrls: Array.isArray(contactOutput?.companies) ? contactOutput.companies.length : 0,
            },
        });

        // ══════════════════════════════════════════════════════════════
        // s4 — BatchExtract (batched page-content extraction)
        // ══════════════════════════════════════════════════════════════
        log.start('s4 extract');
        emit(STAGE_IDS.CONTACT_PAGES, { status: 'processing' });

        let extractOutput = null;
        try {
            extractOutput = await batchExtractRequest(contactOutput);
            log.done('s4 extract', {
                extracted: Array.isArray(extractOutput?.companies) ? extractOutput.companies.length : 0,
            });
        } catch (err) {
            log.fail('s4 extract', err);
            extractOutput = { message: 'Our server is currently experiencing high traffic. Please try again shortly.' };
        }
        emit(STAGE_IDS.CONTACT_PAGES, {
            status: 'completed',
            data: {
                extracted: Array.isArray(extractOutput?.companies) ? extractOutput.companies.length : 0,
            },
        });

        // ══════════════════════════════════════════════════════════════
        // s5 — FieldParser (batched AI parse of 13 fields per company)
        // ══════════════════════════════════════════════════════════════
        log.start('s5 parser');
        emit(STAGE_IDS.COMPANY_DATA, { status: 'processing' });

        let parserOutput = null;
        try {
            parserOutput = await fieldParserRequest(extractOutput, message);
            log.done('s5 parser', {
                companies: Array.isArray(parserOutput?.companies) ? parserOutput.companies.length : 0,
            });
        } catch (err) {
            log.fail('s5 parser', err);
            parserOutput = { message: 'Our server is currently experiencing high traffic. Please try again shortly.' };
        }

        const finalCompanies = Array.isArray(parserOutput?.companies) ? parserOutput.companies : [];

        // ── Save BEFORE emit — DB has it before frontend sees it ──
        await saveLeadBeforeEmit(userId, leadQuery, finalCompanies, log);

        emit(STAGE_IDS.COMPANY_DATA, {
            status: 'completed',
            data: {
                companies: finalCompanies,
                message: typeof parserOutput?.message === 'string' ? parserOutput.message : null,
            },
        });

        // ── Build reply + meta ──
        const reply = formatReply(parserOutput);
        const meta = { companies: finalCompanies };

        emit(STAGE_IDS.DONE, { completed: true });
        log.done('request', { companies: meta.companies.length });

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
