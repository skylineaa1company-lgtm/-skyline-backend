const { generateFreeResponse } = require('./Free');
const { resolveUserId } = require('./auth');
const Lead = require('./Lead');

exports.handleSearchStream = async (req, res) => {
    const { q } = req.body;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    
    const userId = resolveUserId(req);
    
    const send = (event, data) => {
        res.write(`event: ${event}\n`);
        res.write(`data: ${JSON.stringify(data)}\n\n`);
        if (typeof res.flush === 'function') res.flush();
    };

    try {
        // 1. Run Pipeline
        const result = await generateFreeResponse(q || "Find companies", [], {}, () => {}, {}, () => {}, userId, q);
        
        // 2. Get Data from DB
        if (result.meta?.status === 'completed' && result.meta?.jobId) {
            const lead = await Lead.findOne({ jobId: result.meta.jobId }).lean();
            send('research_completed', { companies: lead?.companies || [] });
        } else {
            send('error', { message: 'Failed' });
        }
        res.end();
    } catch (e) {
        send('error', { message: e.message });
        res.end();
    }
};
