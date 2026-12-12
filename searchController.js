// searchController.js
// v5.3 — Credit-Based Charging. Passes req.creditBudget to orchestrator.
// Charges exact number of delivered companies after successful completion.
'use strict';

const { generateFreeResponse } = require('./Free');
const { resolveUserId } = require('./auth');
const Lead = require('./Lead');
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

// Standard JSON endpoint
const handleSearch = async (req, res) => {
    try {
        const { q } = req.body;
        const userId = resolveUserId(req);
        
        // Pass creditBudget from middleware to orchestrator
        const creditBudget = req.creditBudget || 10; 
        
        const result = await generateFreeResponse(q, [], {}, () => {}, {}, () => {}, userId, q, creditBudget);

        if (result.meta?.status === 'completed' && result.meta?.jobId) {
            // ✅ Charge based on ACTUAL DELIVERED COUNT
            const deliveredCount = result.meta.companiesDelivered || 0;
            const usage = await chargeCredits(req, deliveredCount);

            const lead = await Lead.findOne({ jobId: result.meta.jobId }).lean();
            
            return res.json({
                success: true,
                companies: lead?.companies || [],
                usage: usage ? {
                    tier: usage.tier,
                    creditsUsed: usage.used,
                    creditLimit: usage.limit,
                    remaining: usage.totalRemaining,
                    bonusCredits: usage.packRemaining,
                    resetsAt: usage.resetsAt
                } : undefined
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
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    const userId = resolveUserId(req);
    const message = q || "Find companies";
    
    // Pass creditBudget from middleware to orchestrator
    const creditBudget = req.creditBudget || 10;

    const send = (event, data) => {
        res.write(`event: ${event}\n`);
        res.write(`data: ${JSON.stringify(data)}\n\n`);
        if (typeof res.flush === 'function') res.flush();
    };

    try {
        console.log(`[Stream] Starting pipeline for: ${message} | Budget: ${creditBudget}`);

        const result = await generateFreeResponse(message, [], {}, () => {}, {}, () => {}, userId, message, creditBudget);

        if (result.meta?.status === 'completed') {
            // ✅ Charge based on ACTUAL DELIVERED COUNT
            const deliveredCount = result.meta.companiesDelivered || 0;
            const usage = await chargeCredits(req, deliveredCount);

            console.log(`[Stream] Pipeline completed. Signaling frontend.`);
            send('research_completed', {
                success: true,
                usage: usage ? {
                    tier: usage.tier,
                    creditsUsed: usage.used,
                    creditLimit: usage.limit,
                    remaining: usage.totalRemaining,
                    bonusCredits: usage.packRemaining,
                    resetsAt: usage.resetsAt
                } : undefined
            });
        } else {
            // ❌ Failed search — no charge
            send('error', { message: result.reply || 'Failed' });
        }

        res.end();
    } catch (error) {
        // ❌ Exception — no charge
        console.error('[Stream] Error:', error);
        send('error', { message: error.message });
        res.end();
    }
};

// Paginated leads endpoint — READ ONLY, never charges
// GET /api/search/leads/paginated?q=QUERY&page=1&pageSize=10
const handleLeadsPaginated = async (req, res) => {
    try {
        const { q } = req.query;
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const pageSize = Math.min(50, Math.max(1, parseInt(req.query.pageSize, 10) || 10));
        const userId = resolveUserId(req);

        console.log(`[LeadsPaginated] q="${q}" page=${page} pageSize=${pageSize} userId=${userId}`);

        if (!q) {
            return res.status(400).json({ success: false, error: 'Missing q parameter' });
        }

        const lead = await Lead.findOne({ userId, query: q })
            .sort({ createdAt: -1 })
            .lean();

        if (!lead) {
            console.log(`[LeadsPaginated] No lead found for query="${q}" userId=${userId}`);
            return res.json({
                success: true,
                companies: [],
                total: 0,
                page,
                pageSize,
                hasMore: false
            });
        }

        const total = lead.companies.length;
        const start = (page - 1) * pageSize;
        const end = start + pageSize;
        const pageCompanies = lead.companies.slice(start, end);

        console.log(`[LeadsPaginated] total=${total} returning ${pageCompanies.length} (start=${start} end=${end})`);

        return res.json({
            success: true,
            jobId: lead.jobId,
            query: lead.query,
            companies: pageCompanies,
            total,
            page,
            pageSize,
            hasMore: end < total
        });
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
