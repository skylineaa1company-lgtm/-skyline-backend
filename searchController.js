// searchController.js
const { generateFreeResponse } = require('./Free');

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
        // Note: generateFreeResponse returns { reply, meta }
        // meta.companies contains the raw data from Searching.js
        const result = await generateFreeResponse(
            message, 
            [], // history
            {}, // userProfile
            () => {}, // onProgress (not needed for REST API)
            {}, // options
            () => {} // onStage
        );

        const rawCompanies = result.meta?.companies || [];

        // Format companies for the Frontend Results Page
        const formattedCompanies = rawCompanies.map(company => {
            // Extract data from the complex structure returned by Searching.js
            // Depending on your Searching.js output, fields might vary. 
            // We'll use safe accessors.
            
            const name = company.companyName || company.name || "Unknown Company";
            const domain = company.domain || "";
            const logo = company.logo || `https://www.google.com/s2/favicons?domain=${domain}&sz=128`;
            
            // Attempt to extract industry/location from description or specific fields if available
            // Since Free.js formatReply uses companyName, email, phoneNumber, companyInformation
            // We'll map what we have.
            
            return {
                id: company.id || Math.random().toString(36).substr(2, 9),
                name: name,
                logo: logo,
                industry: company.industry || "Technology", // Default if not found in raw data
                location: company.location || "Global",     // Default if not found
                employeeRange: company.employeeRange || "1-10", // Default
                description: company.companyInformation || company.description || "No description available.",
                email: company.email || null,
                phone: company.phoneNumber || null,
                website: domain,
                isSaved: false // Default to false, frontend will check with backend later
            };
        });

        res.json({
            success: true,
            total: formattedCompanies.length,
            companies: formattedCompanies,
            hasMore: false // For now, assuming single batch from Free.js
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
