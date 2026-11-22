// searchController.js
const { generateFreeResponse } = require('./Free');
const { resolveUserId } = require('./auth');
const Lead = require('./Lead');

exports.handleSearchStream = async (req, res) => {
    const { q } = req.body;
    
    // Standard SSE Headers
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
        
        // 1. Run the full pipeline and wait for it to finish
        const result = await generateFreeResponse(message, [], {}, () => {}, {}, () => {}, userId, message);
        
        // 2. Check if it succeeded
        if (result.meta?.status === 'completed' && result.meta?.jobId) {
            console.log(`[Stream] Pipeline completed. Fetching from DB for job: ${result.meta.jobId}`);
            
            // 3. GRAB DATA FROM DATABASE (This is the robust part)
            const lead = await Lead.findOne({ jobId: result.meta.jobId }).lean();
            const companies = lead?.companies || [];
            
            console.log(`[Stream] Found ${companies.length} companies in DB. Sending to frontend.`);
            
            // 4. Send ONE final event with all the data
            send('research_completed', { companies });
        } else {
            console.log(`[Stream] Pipeline failed or incomplete: ${result.meta?.status}`);
            send('error', { message: result.reply || 'Research could not complete' });
        }
        
        res.end();
    } catch (error) {
        console.error('[Stream] Critical Error:', error);
        send('error', { message: error.message });
        res.end();
    }
};
