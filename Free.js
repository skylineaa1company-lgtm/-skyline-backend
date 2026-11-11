// ────────────────────────────────────────────────────────────────
// Free.js — Orchestrator (fires all stage events + saves Lead + history)
// ────────────────────────────────────────────────────────────────
'use strict';

const seekerRequest = require('./Seeker');
const finderRequest = require('./Finder');
const contactPagesRequest = require('./ContactPages');
const searchingRequest = require('./Searching');
const Lead = require('./Lead');                     // ✅ for lead persistence
const SearchHistory = require('./SearchHistory');   // ✅ for history tracking

const TTL_MS = 90 * 24 * 60 * 60 * 1000;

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
// FORMAT REPLY
// ────────────────────────────────────────────────────────────────
//
// Renders 11 fields per company:
//   1.  Company name
//   2.  Official website
//   3.  Industry
//   4.  Location
//   5.  Company size
//   6.  Company email
//   7.  Company phone number
//   8.  Company information
//   9.  Why it matched
//   10. Source URL(s)
//   11. Last verified

function formatReply(searchingOutput) {
    if (
        searchingOutput &&
        typeof searchingOutput.message === 'string' &&
        searchingOutput.message.trim().length > 0
    ) {
        return `💬 ${searchingOutput.message}`;
    }

    const companies = Array.isArray(searchingOutput?.companies)
        ? searchingOutput.companies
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

        // ── Official website ──
        const websiteDisplay =
            typeof c.officialWebsite === 'string' && c.officialWebsite.trim()
                ? c.officialWebsite.trim()
                : 'Not confirmed.';

        // ── Industry ──
        const industryDisplay =
            typeof c.industry === 'string' && c.industry.trim()
                ? c.industry.trim()
                : 'Not confirmed.';

        // ── Location ──
        const locationDisplay =
            typeof c.location === 'string' && c.location.trim()
                ? c.location.trim()
                : 'Not confirmed.';

        // ── Company size ──
        const companySizeDisplay =
            typeof c.companySize === 'string' && c.companySize.trim()
                ? c.companySize.trim()
                : 'Not confirmed.';

        // ── Email ──
        let emailDisplay = 'Not found';
        if (c.email) {
            if (c.emailStatus === 'predicted') {
                emailDisplay = `${c.email} (predicted — not verified)`;
            } else {
                emailDisplay = c.email;
            }
        }

        // ── Company information ──
        let infoDisplay = 'Not available';
        if (typeof c.companyInformation === 'string' && c.companyInformation.trim()) {
            infoDisplay =
                c.informationStatus === 'estimated'
                    ? `${c.companyInformation.trim()} (AI estimate)`
                    : c.companyInformation.trim();
        }

        // ── Phone ──
        const phoneDisplay =
            typeof c.phoneNumber === 'string' && c.phoneNumber.trim()
                ? c.phoneNumber.trim()
                : 'Not found';

        // ── Why it matched ──
        const whyMatchedDisplay =
            typeof c.whyMatched === 'string' && c.whyMatched.trim()
                ? c.whyMatched.trim()
                : 'No explanation was provided.';

        // ── Source URL(s) ──
        let sourceUrlsDisplay = 'No sources recorded.';
        if (Array.isArray(c.sourceUrls) && c.sourceUrls.length > 0) {
            sourceUrlsDisplay = c.sourceUrls
                .filter((u) => typeof u === 'string' && u.trim().length > 0)
                .map((u) => `  • ${u.trim()}`)
                .join('\n');
        }

        // ── Last verified ──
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
// Called at the START of the pipeline so even failures are logged.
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
        // Non-fatal — search should continue even if history logging fails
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

    log.start('request', { message, userId: userId || 'anonymous' });
    const emit = typeof onStage === 'function' ? onStage : () => {};

    try {
        // ✅ Log the search into the user's history FIRST (before s1).
        // This ensures every search the user typed appears in history,
        // even if the pipeline later fails.
        await saveHistoryBeforePipeline(userId, leadQuery, log);

        // ── s1 — Understanding ──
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

        // ── s2 — Discovery ──
        log.start('s2 discovery');
        emit(STAGE_IDS.DISCOVERY, { status: 'processing' });
        emit(STAGE_IDS.DISCOVERY, {
            status: 'completed',
            data: {
                searches: Array.isArray(seekerOutput?.searches) ? seekerOutput.searches : [],
                results:  Array.isArray(seekerOutput?.results)  ? seekerOutput.results  : [],
            },
        });
        log.done('s2 discovery');

        // ── s3 — Domain Finder ──
        log.start('s3 domain');
        emit(STAGE_IDS.DOMAIN, { status: 'processing' });
        let finderOutput = null;
        try {
            finderOutput = await finderRequest(seekerOutput, message);
            log.done('s3 domain', {
                companies: Array.isArray(finderOutput?.companies) ? finderOutput.companies.length : 0,
            });
        } catch (err) {
            log.fail('s3 domain', err);
            finderOutput = { message: 'Our server is currently experiencing high traffic. Please try again shortly.' };
        }
        emit(STAGE_IDS.DOMAIN, {
            status: 'completed',
            data: {
                companies: Array.isArray(finderOutput?.companies) ? finderOutput.companies : [],
                message: typeof finderOutput?.message === 'string' ? finderOutput.message : null,
            },
        });

        // ── s4 — Contact Pages ──
        log.start('s4 contactPages');
        emit(STAGE_IDS.CONTACT_PAGES, { status: 'processing' });
        let contactPagesOutput = null;
        try {
            contactPagesOutput = await contactPagesRequest(finderOutput);
            log.done('s4 contactPages', {
                pages: Array.isArray(contactPagesOutput?.pages) ? contactPagesOutput.pages.length : 0,
            });
        } catch (err) {
            log.fail('s4 contactPages', err);
            contactPagesOutput = { message: 'Our server is currently experiencing high traffic. Please try again shortly.' };
        }
        emit(STAGE_IDS.CONTACT_PAGES, {
            status: 'completed',
            data: {
                pages: Array.isArray(contactPagesOutput?.pages) ? contactPagesOutput.pages : [],
                message: typeof contactPagesOutput?.message === 'string' ? contactPagesOutput.message : null,
            },
        });

        // ── s5 — Company Data ──
        log.start('s5 companyData');
        emit(STAGE_IDS.COMPANY_DATA, { status: 'processing' });
        let searchingOutput = null;
        try {
            searchingOutput = await searchingRequest(contactPagesOutput);
            log.done('s5 companyData', {
                companies: Array.isArray(searchingOutput?.companies) ? searchingOutput.companies.length : 0,
            });
        } catch (err) {
            log.fail('s5 companyData', err);
            searchingOutput = { message: 'Our server is currently experiencing high traffic. Please try again shortly.' };
        }

        const finalCompanies = Array.isArray(searchingOutput?.companies) ? searchingOutput.companies : [];

        // ✅ SAVE BEFORE EMIT — guarantee: if the frontend sees it, the DB has it
        await saveLeadBeforeEmit(userId, leadQuery, finalCompanies, log);

        emit(STAGE_IDS.COMPANY_DATA, {
            status: 'completed',
            data: {
                companies: finalCompanies,
                message: typeof searchingOutput?.message === 'string' ? searchingOutput.message : null,
            },
        });

        // ── Build reply + meta ──
        const reply = formatReply(searchingOutput);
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
