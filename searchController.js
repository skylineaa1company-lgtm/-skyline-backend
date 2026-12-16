// searchController.js
// v5.3 — Credit-Based Charging. Passes req.creditBudget to orchestrator.
// Charges exact number of delivered companies after successful completion.
'use strict';

const { generateFreeResponse } = require('./Free');
const { resolveUserId, requireUserId } = require('./auth');
const Lead = require('./Lead');
const SearchJob = require('./SearchJob');
const CompanyEmailGuard = require('./CompanyEmailGuard');

const SSE_HEARTBEAT_MS = 15000;
const JOB_ID_PATTERN = /^[A-Za-z0-9_-]{1,160}$/;
const User = require('./User');

function buildSearchMessage(query, locations, industries, sizes) {
    let message = query || 'Find companies';
    if (locations && locations.length > 0) message += ` in ${locations.map(l => l.name).join(', ')}`;
    if (industries && industries.length > 0) message += ` in the ${industries.map(i => i.name).join(', ')} industry`;
    if (sizes && sizes.length > 0) message += ` with size ${sizes.join(' or ')}`;
    return message;
}

/**
 * Charge N credits based on actual companies delivered.
 * Called ONLY after a search is confirmed completed.
 */
async function chargeCredits(req, companyCount) {
    try {
        // No charge for failed/empty searches (saves API cost waste protection)
        if (!companyCount || companyCount <= 0) return null; 

        let user = req.searchUser || null;

        if (!user) {
            const uid = resolveUserId(req);
            if (!uid) return null;
            user = await User.findById(uid);
            if (!user) return null;
        }

        // Deduct exact number of credits
        const consumed = user.consumeCredits(companyCount);
        if (!consumed) {
            console.warn('[chargeCredits] insufficient credits at completion — partial deduction applied');
        }

        await user.save();
        const state = user.getCreditState();
        
        console.log(`[chargeCredits] user=${user._id} tier=${state.tier} used=${state.used}/${state.limit} pack=${state.packRemaining} charged=${companyCount}`);
        return state;
    } catch (err) {
        console.error('[chargeCredits] error:', err?.message || err);
        return null;
    }
}

function usagePayload(usage) {
    if (!usage) return undefined;
    return {
        tier: usage.tier,
        creditsUsed: usage.used,
        creditLimit: usage.limit,
        remaining: usage.totalRemaining,
        bonusCredits: usage.packRemaining,
        resetsAt: usage.resetsAt
    };
}

function deliveryPayload(meta = {}) {
    const count = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    const jobId = typeof meta.jobId === 'string' && JOB_ID_PATTERN.test(meta.jobId) ? meta.jobId : undefined;
    return {
        jobId,
        companiesDelivered: count(meta.companiesDelivered),
        companiesRequested: count(meta.companiesRequested),
        deliveryStatus: typeof meta.deliveryStatus === 'string' ? meta.deliveryStatus.slice(0, 40) : undefined
    };
}

// Standard JSON endpoint
const handleSearch = async (req, res) => {
    try {
        const { q } = req.body;
        const userId = resolveUserId(req);
        
        // Pass creditBudget from middleware to orchestrator
        const creditBudget = req.creditBudget || 10; 
        
        const result = await generateFreeResponse(q, [], {}, () => {}, {}, () => {}, userId, q, creditBudget);

        if (result.meta?.status === 'completed' && result.meta?.jobId) {
            // DeliveryEngine has already applied the final gate. When the
            // stored lead is available, reconcile charging to safe readback;
            // retain the reset orchestration fallback for commit-window reads.
            const lead = await Lead.findOne({ jobId: result.meta.jobId }).lean();
            const safeLead = lead ? CompanyEmailGuard.sanitizeLeadForRead(lead) : null;
            const deliveredCount = safeLead ? (safeLead.companiesDelivered || 0) : (result.meta.companiesDelivered || 0);
            const usage = await chargeCredits(req, deliveredCount);
            const safeMeta = safeLead ? {
                ...result.meta,
                companiesRequested: safeLead.companiesRequested,
                companiesDelivered: safeLead.companiesDelivered,
                deliveryStatus: safeLead.deliveryStatus
            } : result.meta;

            return res.json({
                success: true,
                resultReady: true,
                ...deliveryPayload(safeMeta),
                companies: safeLead?.companies || [],
                usage: usagePayload(usage)
            });
        }
        res.json({ success: false, message: result.reply });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
};

// Streaming endpoint
const handleSearchStream = async (req, res) => {
    const { q } = req.body;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    // Send TTFB immediately. Without this, proxies can drop a silent connection
    // while the multi-minute research pipeline continues successfully server-side.
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    let disconnected = false;
    const writeChunk = chunk => {
        if (disconnected || res.destroyed || res.writableEnded) return false;
        try {
            res.write(chunk);
            if (typeof res.flush === 'function') res.flush();
            return true;
        } catch {
            disconnected = true;
            return false;
        }
    };
    const comment = text => writeChunk(`: ${text}\n\n`);
    const send = (event, data) => {
        try { return writeChunk(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
        catch { return false; }
    };
    const heartbeat = setInterval(() => comment(`keep-alive ${Date.now()}`), SSE_HEARTBEAT_MS);
    if (typeof heartbeat.unref === 'function') heartbeat.unref();
    const markDisconnected = () => { disconnected = true; clearInterval(heartbeat); };
    res.once('close', markDisconnected);
    res.once('error', markDisconnected);
    comment('connected');

    const userId = resolveUserId(req);
    const message = q || 'Find companies';
    const creditBudget = req.creditBudget || 10;
    const onProgress = (event, data) => {
        if (event === 'job_started' && typeof data?.jobId === 'string' && JOB_ID_PATTERN.test(data.jobId)) {
            send('job_started', { jobId: data.jobId });
        }
    };

    try {
        console.log(`[Stream] Starting pipeline for: ${message} | Budget: ${creditBudget}`);
        const result = await generateFreeResponse(message, [], {}, onProgress, {}, () => {}, userId, message, creditBudget);

        if (result.meta?.status === 'completed') {
            const storedLead = result.meta.jobId ? await Lead.findOne({ jobId: result.meta.jobId }).lean() : null;
            const safeLead = storedLead ? CompanyEmailGuard.sanitizeLeadForRead(storedLead) : null;
            const deliveredCount = safeLead ? (safeLead.companiesDelivered || 0) : (result.meta.companiesDelivered || 0);
            const usage = await chargeCredits(req, deliveredCount);
            const safeMeta = safeLead ? {
                ...result.meta,
                companiesRequested: safeLead.companiesRequested,
                companiesDelivered: safeLead.companiesDelivered,
                deliveryStatus: safeLead.deliveryStatus
            } : result.meta;
            console.log(`[Stream] Pipeline completed. Signaling frontend.`);
            send('research_completed', {
                success: true,
                ...deliveryPayload(safeMeta),
                usage: usagePayload(usage)
            });
        } else {
            send('error', {
                message: result.reply || 'Failed',
                ...(result.meta?.jobId && JOB_ID_PATTERN.test(result.meta.jobId) ? { jobId: result.meta.jobId } : {})
            });
        }
    } catch (error) {
        console.error('[Stream] Error:', error);
        send('error', { message: error.message });
    } finally {
        clearInterval(heartbeat);
        res.removeListener('close', markDisconnected);
        res.removeListener('error', markDisconnected);
        if (!res.writableEnded && !res.destroyed) res.end();
    }
};

function paginatedLeadPayload(lead, page, pageSize, jobStatus = null) {
    const safeLead = CompanyEmailGuard.sanitizeLeadForRead(lead);
    const companies = safeLead.companies;
    const total = companies.length;
    const start = (page - 1) * pageSize;
    const end = start + pageSize;
    return {
        success: true,
        resultReady: true,
        jobStatus,
        jobId: lead.jobId,
        query: lead.query,
        companies: companies.slice(start, end),
        total,
        page,
        pageSize,
        hasMore: end < total,
        companiesRequested: Number.isSafeInteger(safeLead.companiesRequested) ? safeLead.companiesRequested : null,
        companiesDelivered: Number.isSafeInteger(safeLead.companiesDelivered) ? safeLead.companiesDelivered : total,
        deliveryStatus: safeLead.deliveryStatus || (total ? 'completed' : 'no_results'),
        completedAt: safeLead.completedAt || safeLead.deliveredAt || null,
        densityTier: safeLead.densityTier || null,
        rejectionLedger: Array.isArray(safeLead.rejectionLedger) ? safeLead.rejectionLedger.slice(0, 50) : [],
        searchCreditsUsed: Number.isSafeInteger(safeLead.searchCreditsUsed) ? safeLead.searchCreditsUsed : 0
    };
}

// Paginated leads endpoint — READ ONLY, never charges.
// Legacy: ?q=QUERY&page=1&pageSize=10
// Recovery: add &jobId=srch_... for an owned, immutable result set.
const handleLeadsPaginated = async (req, res) => {
    try {
        const userId = requireUserId(req, res);
        if (!userId) return;
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const pageSize = Math.min(50, Math.max(1, parseInt(req.query.pageSize, 10) || 10));
        const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
        const jobId = typeof req.query.jobId === 'string' ? req.query.jobId.trim() : '';
        if (jobId && !JOB_ID_PATTERN.test(jobId)) {
            return res.status(400).json({ ok: false, error: 'Invalid jobId parameter' });
        }
        if (!q && !jobId) {
            return res.status(400).json({ success: false, error: 'Missing q parameter' });
        }

        let lead = null, job = null;
        if (jobId) {
            job = await SearchJob.findOne({ userId: String(userId), jobId }).lean();
            if (!job) return res.status(404).json({ ok: false, resultReady: false, error: 'Research job not found or access denied', jobId });
            // Lead persistence intentionally precedes SearchJob completion. Do not
            // expose a mid-commit Lead as a terminal result or stop recovery early.
            if (job.status !== 'completed') {
                if (['failed', 'rejected', 'needs_clarification', 'needs_location'].includes(job.status)) {
                    return res.status(409).json({ ok: false, resultReady: false, jobStatus: job.status, error: 'This research job did not complete.', jobId });
                }
                // IcpBuilder uses `ready` while later layers are still running.
                // Only `completed` is terminal-ready; every other active state is 202.
                return res.status(202).json({
                    success: true, resultReady: false, jobStatus: job.status, deliveryStatus: 'processing',
                    jobId, query: job.query, companies: [], total: 0, page, pageSize, hasMore: false
                });
            }
            lead = await Lead.findOne({ userId, jobId }).lean();
            if (!lead) {
                return res.status(500).json({ ok: false, resultReady: false, jobStatus: job.status, error: 'The job completed but its saved results are unavailable.', jobId });
            }
        } else {
            lead = await Lead.findOne({ userId, query: q }).sort({ createdAt: -1 }).lean();
        }

        if (!lead) {
            return res.json({ success: true, companies: [], total: 0, page, pageSize, hasMore: false });
        }
        return res.json(paginatedLeadPayload(lead, page, pageSize, job?.status || null));
    } catch (error) {
        console.error('[LeadsPaginated] Error:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};

module.exports = {
    handleSearch,
    handleSearchStream,
    handleLeadsPaginated
};
