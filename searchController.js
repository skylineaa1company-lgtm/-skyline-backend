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
        // Sizes are in format "(Min-Max)"
        message += ` with size ${sizes.join(' or ')}`;
    }
    
    return message;
}

exports.handleSearch = async (req, res) => {
    try {
        const { q, locations, industries, sizes, page } = req.body;
        
        // Construct the natural language message for the Orchestrator
        const message = buildSearchMessage(q, locations, industries, sizes);
        
        console.log(`[Search Controller] Starting search for: "${message}"`);

        // Call the Orchestrator
        const result = await generateFreeResponse(
            message, 
            [], 
            {}, 
            () => {}, 
            {}, 
            () => {} 
        );

        const rawCompanies = result.meta?.companies || [];

        // Format companies for the Frontend Results Page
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

// ✅ NEW: Handle Search Stream (SSE)
exports.handleSearchStream = async (req, res) => {
    const { q, locations, industries, sizes } = req.body;
    
    // Set headers for SSE
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const message = buildSearchMessage(q, locations, industries, sizes);
    
    console.log(`[Search Stream] Starting stream for: "${message}"`);

    // Define the callback to send updates to the client
    const onStage = (stageId, data) => {
        // Send data in SSE format: "data: {...}\n\n"
        res.write(`data: ${JSON.stringify({ stage: stageId, data })}\n\n`);
    };

    try {
        const result = await generateFreeResponse(
            message, 
            [], 
            {}, 
            () => {}, 
            {}, 
            onStage // Pass the callback here
        );

        // Send final result meta data
        res.write(`data: ${JSON.stringify({ stage: STAGE_IDS.DONE, data: result.meta })}\n\n`);
        res.end();

    } catch (error) {
        console.error("[Search Stream] Error:", error);
        res.write(`data: ${JSON.stringify({ stage: STAGE_IDS.ERROR, error: error.message })}\n\n`);
        res.end();
    }
};
