// searchController.js
const { generateFreeResponse } = require('./Free');
const { resolveUserId } = require('./auth');
const Lead = require('./Lead');

function buildSearchMessage(query, locations, industries, sizes) {
    let message = query || 'Find companies';
    if (locations && locations.length > 0) message += ` in ${locations.map(l => l.name).join(', ')}`;
    if (industries && industries.length > 0) message += ` in the ${industries.map(i => i.name).join(', ')} industry`;
    if (sizes && sizes.length > 0) message += ` with size ${sizes.join(' or ')}`;
    return message;
}

// Standard JSON endpoint
const handleSearch = async (req, res) => {
    try {
        const { q } = req.body;
        const userId = resolveUserId(req);
        const result = await generateFreeResponse(q, [], {}, () => {}, {}, () => {}, userId, q);
        
        if (result.meta?.status === 'completed' && result.meta?.jobId) {
            const lead = await Lead.findOne({ jobId: result.meta.jobId }).lean();
            return res.json({ success: true, companies: lead?.companies || [] });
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
            console.log(`[Stream] Pipeline completed. Signaling frontend.`);
            send('research_completed', { success: true });
        } else {
            send('error', { message: result.reply || 'Failed' });
        }
        
        res.end();
    } catch (error) {
        console.error('[Stream] Error:', error);
        send('error', { message: error.message });
        res.end();
    }
};

// Paginated leads endpoint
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
            jobId: lead.jobId,          // ✅ ADDED — frontend needs this to submit feedback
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
