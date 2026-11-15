// searchController.js
const { generateFreeResponse, STAGE_IDS } = require('./Free');
const { resolveUserId } = require('./auth');
const SearchHistory = require('./SearchHistory');

// Helper to construct a natural language query from filters
function buildSearchMessage(query, locations, industries, sizes) {
    let message = query || "Find companies";

    if (locations && locations.length > 0) {
        const locNames = locations.map(l => l.name).join(', ');
        message += ` in ${locNames}`;
    }

    if (industries && industries.length > 0) {
        const indNames = industries.map(i => i.name).join(', ');
        message += ` in the ${indNames} industry`;
    }

    if (sizes && sizes.length > 0) {
        message += ` with size ${sizes.join(' or ')}`;
    }

    return message;
}

exports.handleSearch = async (req, res) => {
    try {
        const { q, locations, industries, sizes, page } = req.body;

        const message = buildSearchMessage(q, locations, industries, sizes);
        const userId = resolveUserId(req);

        console.log(`[Search Controller] Starting search for: "${message}" (userId=${userId || 'anonymous'})`);

        const result = await generateFreeResponse(
            message,
            [],
            {},
            () => {},
            {},
            () => {},          // onStage (no-op for non-stream)
            userId,            // ✅ NEW: passed to Free.js for persistence
            message            // ✅ NEW: original query string for Lead.query
        );

        const rawCompanies = result.meta?.companies || [];

        const formattedCompanies = rawCompanies.map(company => {
            const name = company.companyName || company.name || "Unknown Company";
            const domain = company.officialWebsite || company.domain || "";
            const logo = company.logo || `https://www.google.com/s2/favicons?domain=${domain}&sz=128`;

            return {
                id: company.id || Math.random().toString(36).substr(2, 9),
                name: name,
                logo: logo,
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
        
        // Handle Budget Guard Errors specifically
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

    const message = buildSearchMessage(q, locations, industries, sizes);
    const userId = resolveUserId(req);
    console.log(`[Search Stream] Starting stream for: "${message}" (userId=${userId || 'anonymous'})`);

    const mapToFrontendEvent = (stageId, payload) => {
        const status = payload?.status;
        const data   = payload?.data || {};

        if (stageId === STAGE_IDS.ERROR) {
            return {
                event: 'error',
                data: { message: payload?.message || data?.message || 'Pipeline failed' },
            };
        }
        if (stageId === STAGE_IDS.DONE) {
            return { event: 'research_completed', data: {} };
        }

        // Map new State Machine stages to frontend events
        if (status === 'processing') {
            if (stageId === STAGE_IDS.DISCOVERING) return { event: 's1', data: { message: 'Understanding request...' } };
            if (stageId === STAGE_IDS.FILTERING) return { event: 's2', data: { message: 'Filtering candidates...' } };
            if (stageId === STAGE_IDS.CHECK_BUDGET) return { event: 's3', data: { message: 'Checking budget...' } };
            if (stageId === STAGE_IDS.EXTRACTING) return { event: 's4', data: { message: 'Extracting company data...' } };
            if (stageId === STAGE_IDS.VERIFYING) return { event: 's5', data: { message: 'Verifying leads...' } };
        }

        if (status === 'completed') {
            if (stageId === STAGE_IDS.EXTRACTING || stageId === STAGE_IDS.VERIFYING) {
                const companies = Array.isArray(data.companies) ? data.companies : [];
                return { event: 'partial_results', data: { companies } };
            }
        }

        return null;
    };

    const onStage = (stageId, payload) => {
        const frame = mapToFrontendEvent(stageId, payload);
        if (!frame) return;
        res.write(`event: ${frame.event}\n`);
        res.write(`data: ${JSON.stringify(frame.data)}\n\n`);
    };

    try {
        await generateFreeResponse(
            message,
            [],
            {},
            () => {},
            {},
            onStage,
            userId,     // ✅ NEW: passed to Free.js for persistence
            message     // ✅ NEW: original query string for Lead.query
        );

        res.end();
    } catch (error) {
        console.error("[Search Stream] Error:", error);
        res.write(`event: error\n`);
        res.write(`data: ${JSON.stringify({ message: error.message })}\n\n`);
        res.end();
    }
};
