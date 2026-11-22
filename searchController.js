// searchController.js
const { generateFreeResponse } = require('./Free');
const { resolveUserId } = require('./auth');
const Lead = require('./Lead');

function buildSearchMessage(query, locations, industries, sizes) {
    let message = query || "Find companies";
    if (locations && locations.length > 0) {
        message += ` in ${locations.map(l => l.name).join(', ')}`;
    }
    if (industries && industries.length > 0) {
        message += ` in the ${industries.map(i => i.name).join(', ')} industry`;
    }
    if (sizes && sizes.length > 0) {
        message += ` with size ${sizes.join(' or ')}`;
    }
    return message;
}

/* ── Emitter stage name → frontend stage number ── */
const STAGE_MAP = {
    understanding: 1,
    strategy:      2,
    searching:     3,
    researching:   4,
    preparing:     5
};

/* Percent at which each stage is considered finished */
const STAGE_DONE_AT = { 1: 16, 2: 34, 3: 60, 4: 82, 5: 100 };

exports.handleSearch = async (req, res) => {
    try {
        const { q, locations, industries, sizes } = req.body;
        const message = buildSearchMessage(q, locations, industries, sizes);
        const userId = resolveUserId(req);

        console.log(`[Search Controller] Starting search for: "${message}" (userId=${userId || 'anonymous'})`);

        let delivered = [];

        const onProgress = (event, payload) => {
            if (event === 's5' && Array.isArray(payload?.companies)) {
                delivered = payload.companies;
            }
        };

        const result = await generateFreeResponse(
            message, [], {}, onProgress, {}, () => {}, userId, message
        );

        if (result.meta?.status !== 'completed') {
            return res.status(200).json({
                success: false,
                total: 0,
                companies: [],
                hasMore: false,
                message: result.reply
            });
        }

        if (!delivered.length && result.meta?.jobId) {
            const lead = await Lead.findOne({ jobId: result.meta.jobId }).lean();
            delivered = Array.isArray(lead?.companies) ? lead.companies : [];
        }

        const formattedCompanies = delivered.map(company => {
            const name = company.companyName || company.name || "Unknown Company";
            const domain = company.officialWebsite || company.domain || "";
            return {
                id: company.id || Math.random().toString(36).substr(2, 9),
                name,
                logo: company.logo || `https://www.google.com/s2/favicons?domain=${domain}&sz=128`,
                industry: company.industry || "Technology",
                location: company.location || "Global",
                employeeRange: company.companySize || "1-10",
                description: company.companyInformation || company.description || "No description available.",
                email: company.email || null,
                emailQuality: company.emailQuality || "UNKNOWN",
                phone: company.phoneNumber || null,
                website: domain,
                confidenceScore: company.confidenceScore || 0,
                isSaved: false
            };
        });

        res.json({
            success: true,
            total: formattedCompanies.length,
            companies: formattedCompanies,
            hasMore: false,
            creditsUsed: result.meta?.creditsUsed || 0
        });

    } catch (error) {
        console.error("[Search Controller] Error:", error);
        if (error.message.includes('Insufficient credits')) {
            return res.status(402).json({
                success: false,
                error: "Budget Limit Reached",
                message: "You have reached your credit limit for this search. Please try a more specific query."
            });
        }
        res.status(500).json({
            success: false,
            error: "Failed to perform search",
            message: error.message
        });
    }
};

exports.handleSearchStream = async (req, res) => {
    const { q, locations, industries, sizes } = req.body;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    const message = buildSearchMessage(q, locations, industries, sizes);
    const userId = resolveUserId(req);
    console.log(`[Search Stream] Starting stream for: "${message}" (userId=${userId || 'anonymous'})`);

    let closed = false;
    req.on('close', () => { closed = true; });

    const send = (event, data) => {
        if (closed || res.writableEnded) return;
        res.write(`event: ${event}\n`);
        res.write(`data: ${JSON.stringify(data || {})}\n\n`);
    };

    let currentStage = 0;
    let delivered = [];
    let failedMessage = null;

    const onProgress = (event, payload) => {
        // Terminal payload from ProgressEmitter.deliveryComplete()
        if (event === 's5') {
            if (Array.isArray(payload?.companies)) delivered = payload.companies;
            return;
        }

        if (event !== 'progress' || !payload) return;

        const { stage, message: text, progress, details } = payload;

        if (stage === 'failed') {
            failedMessage = text || 'Research could not complete';
            send('error', { message: failedMessage });
            return;
        }

        if (stage === 'complete') {
            for (let i = 1; i <= 5; i++) send(`s${i}`, {});
            send('progress', { percent: 100, message: text });
            return;
        }

        const n = STAGE_MAP[stage];
        if (!n) return;

        // Activate this stage the first time we see it
        if (n > currentStage) {
            currentStage = n;
            send(`s${n}_active`, { message: text });
        }

        send('progress', { percent: progress, message: text, details: details || {} });

        // Mark finished when its threshold is reached
        if (progress >= STAGE_DONE_AT[n]) {
            send(`s${n}`, {});
        }
    };

    try {
        const result = await generateFreeResponse(
            message, [], {}, onProgress, {}, () => {}, userId, message
        );

        const status = result?.meta?.status;

        if (status === 'completed') {
            if (!delivered.length && result.meta?.jobId) {
                const lead = await Lead.findOne({ jobId: result.meta.jobId }).lean();
                delivered = Array.isArray(lead?.companies) ? lead.companies : [];
            }
            for (let i = 1; i <= 5; i++) send(`s${i}`, {});
            send('research_completed', {
                companies: delivered,
                jobId: result.meta.jobId,
                leadId: result.meta.leadId || null,
                companiesDelivered: result.meta.companiesDelivered || delivered.length
            });
        } else if (!failedMessage) {
            send('error', { message: result?.reply || 'Research could not complete' });
        }

        if (!res.writableEnded) res.end();

    } catch (error) {
        console.error("[Search Stream] Error:", error);
        send('error', { message: error.message });
        if (!res.writableEnded) res.end();
    }
};
