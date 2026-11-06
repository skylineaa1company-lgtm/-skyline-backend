// searchController.js
const { generateFreeResponse, STAGE_IDS } = require('./Free');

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
        
        console.log(`[Search Controller] Starting search for: "${message}"`);

        const result = await generateFreeResponse(
            message, 
            [], 
            {}, 
            () => {}, 
            {}, 
            () => {} 
        );

        const rawCompanies = result.meta?.companies || [];

        const formattedCompanies = rawCompanies.map(company => {
            const name = company.companyName || company.name || "Unknown Company";
            const domain = company.domain || "";
            const logo = company.logo || `https://www.google.com/s2/favicons?domain=${domain}&sz=128`;
            
            return {
                id: company.id || Math.random().toString(36).substr(2, 9),
                name: name,
                logo: logo,
                industry: company.industry || "Technology",
                location: company.location || "Global",
                employeeRange: company.employeeRange || "1-10",
                description: company.companyInformation || company.description || "No description available.",
                email: company.email || null,
                phone: company.phoneNumber || null,
                website: domain,
                isSaved: false
            };
        });

        res.json({
            success: true,
            total: formattedCompanies.length,
            companies: formattedCompanies,
            hasMore: false
        });

    } catch (error) {
        console.error("[Search Controller] Error:", error);
        res.status(500).json({
            success: false,
            error: "Failed to perform search",
            message: error.message
        });
    }
};

// ✅ REWRITTEN: SSE handler now emits proper `event:` frames,
// only fires on 'completed', and maps backend stage IDs → frontend stage events.
exports.handleSearchStream = async (req, res) => {
    const { q, locations, industries, sizes } = req.body;

    // SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');   // prevent Render/nginx buffering

    const message = buildSearchMessage(q, locations, industries, sizes);
    console.log(`[Search Stream] Starting stream for: "${message}"`);

    // ✅ Map backend stage payloads → frontend events.
    // Backend stages (Free.js): s1 Understanding, s2 Discovery, s3 Domain,
    //                           s4 ContactPages, s5 CompanyData, done, error.
    // Frontend events (Results.js): s1..s5, research_completed, error.
    // Backend emits {status:'processing'} then {status:'completed'} per stage.
    // Frontend only wants ONE event per stage → filter to 'completed'.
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

        // For s1..s5 — only forward when the backend marks the stage completed
        if (status !== 'completed') return null;

        if (stageId === STAGE_IDS.COMPANY_DATA) {
            // s5 carries the companies; ship them with the event
            return {
                event: 's5',
                data: { companies: Array.isArray(data.companies) ? data.companies : [] },
            };
        }

        // s1..s4 — frontend just needs "this stage is done"
        return { event: stageId, data: {} };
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
            onStage
        );
        // 'done' → 'research_completed' already emitted by onStage.
        res.end();
    } catch (error) {
        console.error("[Search Stream] Error:", error);
        res.write(`event: error\n`);
        res.write(`data: ${JSON.stringify({ message: error.message })}\n\n`);
        res.end();
    }
};
