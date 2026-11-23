// searchController.js
const { generateFreeResponse } = require('./Free');
const { resolveUserId } = require('./auth');

exports.handleSearchStream = async (req, res) => {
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
        
        // 1. Run pipeline (this saves to DB internally via DeliveryEngine)
        const result = await generateFreeResponse(message, [], {}, () => {}, {}, () => {}, userId, message);
        
        if (result.meta?.status === 'completed') {
            console.log(`[Stream] Pipeline completed and saved. Signaling frontend.`);
            // 2. Send a simple signal that the data is ready in the DB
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
