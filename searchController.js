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
const mongoose = require('mongoose');
const Template = require('./Template');
const TemplateUnlock = require('./TemplateUnlock');
const TemplateUsage = require('./TemplateUsage');
const CreditService = require('./CreditService');
const IcpBuilder = require('./IcpBuilder');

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
async function chargeCredits(req, companyCount, jobId) {
    try {
        if (!Number.isSafeInteger(companyCount) || companyCount <= 0 || !jobId) return null;
        const userId = resolveUserId(req);
        if (!userId) return null;
        const result = await CreditService.debitCredits({
            userId,
            amount: companyCount,
            entryKey: `research:${jobId}`,
            type: 'research_charge',
            note: `Delivered ${companyCount} company profiles`
        });
        if (!result.ok) {
            console.warn('[chargeCredits] atomic debit was not applied:', result.reason, { userId, jobId, companyCount });
            return null;
        }
        console.log(`[chargeCredits] user=${userId} charged=${companyCount} job=${jobId}`);
        return result.usage;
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

async function resolveTemplateSnapshot(userId, rawTemplateId) {
    if (rawTemplateId == null || rawTemplateId === '') return { ok: true, snapshot: null };
    const templateId = String(rawTemplateId);
    if (!mongoose.Types.ObjectId.isValid(templateId)) return { ok: false, status: 400, error: 'INVALID_TEMPLATE_ID' };

    const template = await Template.findById(templateId).select('+structuredIcp');
    if (!template) return { ok: false, status: 404, error: 'TEMPLATE_NOT_FOUND' };
    const isOwner = String(template.ownerId) === String(userId);
    const unlock = await TemplateUnlock.findOne({ userId, templateId: template._id }).lean();
    const canUseArchived = template.status === 'archived' && (isOwner || Boolean(unlock));
    if (template.status !== 'published' && !canUseArchived) return { ok: false, status: 404, error: 'TEMPLATE_NOT_FOUND' };
    if (!isOwner && template.priceCredits > 0 && !unlock) return { ok: false, status: 403, error: 'TEMPLATE_LOCKED' };

    if (!isOwner && template.priceCredits === 0 && !unlock) {
      const freeUnlock = await CreditService.unlockTemplate({ userId, template });
      if (!freeUnlock.ok) return { ok: false, status: 400, error: freeUnlock.reason || 'TEMPLATE_UNLOCK_FAILED' };
    }

    const validation = IcpBuilder.validateIcp(template.structuredIcp);
    if (!validation.isValid) {
      console.error('[TemplateUse] Stored ICP failed validation', { templateId, errors: validation.errors });
      return { ok: false, status: 409, error: 'TEMPLATE_DATA_INVALID' };
    }
    return {
      ok: true,
      snapshot: {
        templateId: template._id,
        templateVersion: Number(template.version || 1),
        structuredIcp: template.structuredIcp
      }
    };
}

async function recordTemplateUsage({ userId, jobId, templateSnapshot }) {
    if (!templateSnapshot?.templateId || !jobId) return;
    try {
        const lead = await Lead.findOne({ userId, jobId }).select('companiesDelivered companies.dataCompletenessPct').lean();
        if (!lead) return;
        const coverageValues = (lead.companies || []).map(c => Number(c.dataCompletenessPct)).filter(n => Number.isFinite(n) && n >= 0 && n <= 100);
        const averageCoveragePct = coverageValues.length
            ? Math.round(coverageValues.reduce((sum, n) => sum + n, 0) / coverageValues.length)
            : null;
        const delivered = Number.isSafeInteger(lead.companiesDelivered) ? lead.companiesDelivered : (lead.companies || []).length;
        try {
            await TemplateUsage.create({
                jobId,
                userId,
                templateId: templateSnapshot.templateId,
                templateVersion: templateSnapshot.templateVersion,
                companiesDelivered: delivered,
                averageCoveragePct
            });
        } catch (err) {
            if (err?.code === 11000) return;
            throw err;
        }
        const increment = { 'metrics.completedRuns': 1, 'metrics.deliveredCompanies': delivered };
        if (averageCoveragePct !== null) {
            increment['metrics.coverageTotal'] = averageCoveragePct;
            increment['metrics.coverageSamples'] = 1;
        }
        await Template.updateOne({ _id: templateSnapshot.templateId }, { $inc: increment });
    } catch (err) {
        // Usage analytics must not turn a completed research job into a failed response.
        console.error('[TemplateUse] Could not record completed run:', err?.message || err);
    }
}

// Standard JSON endpoint
const handleSearch = async (req, res) => {
    try {
        const { q, templateId } = req.body || {};
        const userId = resolveUserId(req);
        const templateAccess = await resolveTemplateSnapshot(userId, templateId);
        if (!templateAccess.ok) return res.status(templateAccess.status).json({ success: false, error: templateAccess.error });

        // Pass creditBudget from middleware to orchestrator. The optional template
        // snapshot was fetched server-side after checking ownership/unlock.
        const creditBudget = req.creditBudget || 10;
        const result = await generateFreeResponse(q, [], {}, () => {}, { templateSnapshot: templateAccess.snapshot }, () => {}, userId, q, creditBudget);

        if (result.meta?.status === 'completed' && result.meta?.jobId) {
            // DeliveryEngine has already applied the final gate. When the
            // stored lead is available, reconcile charging to safe readback;
            // retain the reset orchestration fallback for commit-window reads.
            const lead = await Lead.findOne({ userId, jobId: result.meta.jobId }).lean();
            const safeLead = lead ? CompanyEmailGuard.sanitizeLeadForRead(lead) : null;
            const deliveredCount = safeLead ? (safeLead.companiesDelivered || 0) : (result.meta.companiesDelivered || 0);
            const usage = await chargeCredits(req, deliveredCount, result.meta.jobId);
            await recordTemplateUsage({ userId, jobId: result.meta.jobId, templateSnapshot: templateAccess.snapshot });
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
        res.status(500).json({ success: false, error: 'Search failed unexpectedly. Please try again.' });
    }
};

// Streaming endpoint
const handleSearchStream = async (req, res) => {
    const { q, templateId } = req.body || {};
    const userId = resolveUserId(req);
    let templateAccess;
    try {
        templateAccess = await resolveTemplateSnapshot(userId, templateId);
    } catch (error) {
        console.error('[Stream] Could not resolve template:', error?.message || error);
        return res.status(500).json({ success: false, error: 'TEMPLATE_RESOLUTION_FAILED' });
    }
    if (!templateAccess.ok) return res.status(templateAccess.status).json({ success: false, error: templateAccess.error });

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

    const message = q || 'Find companies';
    const creditBudget = req.creditBudget || 10;
    const onProgress = (event, data) => {
        if (event === 'job_started' && typeof data?.jobId === 'string' && JOB_ID_PATTERN.test(data.jobId)) {
            send('job_started', { jobId: data.jobId });
        }
    };

    try {
        console.log(`[Stream] Starting pipeline for: ${message} | Budget: ${creditBudget}`);
        const result = await generateFreeResponse(message, [], {}, onProgress, { templateSnapshot: templateAccess.snapshot }, () => {}, userId, message, creditBudget);

        if (result.meta?.status === 'completed') {
            const storedLead = result.meta.jobId ? await Lead.findOne({ userId, jobId: result.meta.jobId }).lean() : null;
            const safeLead = storedLead ? CompanyEmailGuard.sanitizeLeadForRead(storedLead) : null;
            const deliveredCount = safeLead ? (safeLead.companiesDelivered || 0) : (result.meta.companiesDelivered || 0);
            const usage = await chargeCredits(req, deliveredCount, result.meta.jobId);
            await recordTemplateUsage({ userId, jobId: result.meta.jobId, templateSnapshot: templateAccess.snapshot });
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
        send('error', { message: 'Something went wrong while running the search.' });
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
        res.status(500).json({ success: false, error: 'Search failed unexpectedly. Please try again.' });
    }
};

module.exports = {
    handleSearch,
    handleSearchStream,
    handleLeadsPaginated
};
