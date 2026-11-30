// searchController.js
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
 * ✅ NEW: Charge one search against the user's allowance.
 * Called ONLY after a search is confirmed completed.
 * Reuses req.searchUser attached by enforceSearchLimit to avoid a second read.
 * Never throws — a billing hiccup must not break a successful search response.
 */
async function chargeSearch(req) {
    try {
        let user = req.searchUser || null;

        if (!user) {
            const uid = resolveUserId(req);
            if (!uid) return null;
            user = await User.findById(uid);
            if (!user) return null;
        }

        const consumed = user.consumeSearch();
        if (!consumed) {
            console.warn('[chargeSearch] no allowance left at completion — not charging');
            return null;
        }

        await user.save();
        const state = user.getSearchState();
        console.log(`[chargeSearch] user=${user._id} tier=${state.tier} used=${state.used}/${state.limit} pack=${state.packRemaining}`);
        return state;
    } catch (err) {
        console.error('[chargeSearch] error:', err?.message || err);
        return null;
    }
}

// Standard JSON endpoint
const handleSearch = async (req, res) => {
    try {
        const { q } = req.body;
        const userId = resolveUserId(req);
        const result = await generateFreeResponse(q, [], {}, () => {}, {}, () => {}, userId, q);

        if (result.meta?.status === 'completed' && result.meta?.jobId) {
            // ✅ Charge only on confirmed success
            const usage = await chargeSearch(req);

            const lead = await Lead.findOne({ jobId: result.meta.jobId }).lean();
            return res.json({
                success: true,
                companies: lead?.companies || [],
                usage: usage ? {
                    tier: usage.tier,
                    searchesUsed: usage.used,
                    searchLimit: usage.limit,
                    remaining: usage.totalRemaining,
                    bonusSearches: usage.packRemaining,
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

    const send = (event, data) => {
        res.write(`event: ${event}\n`);
        res.write(`data: ${JSON.stringify(data)}\n\n`);
        if (typeof res.flush === 'function') res.flush();
    };

    try {
        console.log(`[Stream] Starting pipeline for: ${message}`);

        const result = await generateFreeResponse(message, [], {}, () => {}, {}, () => {}, userId, message);

        if (result.meta?.status === 'completed') {
            // ✅ Charge only on confirmed success, before signalling the frontend
            const usage = await chargeSearch(req);

            console.log(`[Stream] Pipeline completed. Signaling frontend.`);
            send('research_completed', {
                success: true,
                usage: usage ? {
                    tier: usage.tier,
                    searchesUsed: usage.used,
                    searchLimit: usage.limit,
                    remaining: usage.totalRemaining,
                    bonusSearches: usage.packRemaining,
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
