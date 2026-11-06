// searchController.js
const { generateFreeResponse, STAGE_IDS } = require('./Free');
const mongoose = require('mongoose'); // ✅ NEW: for ObjectId validation
const Lead = require('./Lead');       // ✅ NEW: for persistence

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

// ✅ NEW: Extract authenticated user id, fail-safe across common shapes.
// Mirrors the getUserId() in leadRoutes.js — once we confirm your auth
// shape we can simplify both to a single line.
function getUserId(req) {
    const candidates = [req.user?._id, req.user?.id, req.userId, req.user?.userId];
    for (const c of candidates) {
        if (!c) continue;
        const s = String(c);
        return mongoose.Types.ObjectId.isValid(s) ? s : null;
    }
    return null;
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

// ✅ Persistence helper — writes companies to Lead doc for the user.
// Uses upsert-on-(userId,query) so retries don't stack duplicates.
// Failure here never breaks the response; it's logged only.
async function persistLead(req, query, companies) {
    try {
        const uid = getUserId(req);
        if (!uid) {
            console.log('[Search Stream] No authenticated user — skipping lead save');
            return null;
        }
        if (!Array.isArray(companies) || companies.length === 0) {
            console.log('[Search Stream] No companies to save');
            return null;
        }

        const expiresAt = new Date(Date.now() + Lead.TTL_DAYS * 24 * 60 * 60 * 1000);

        const doc = await Lead.findOneAndUpdate(
            { userId: uid, query: query.trim() },
            {
                $set: {
                    companies,
                    createdAt: new Date(),
                    expiresAt,
                },
                $setOnInsert: { userId: uid, query: query.trim() },
            },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );

        console.log(`[Search Stream] Lead saved id=${doc._id} count=${companies.length} expiresAt=${expiresAt.toISOString()}`);
        return doc;
    } catch (err) {
        console.error('[Search Stream] Lead save FAILED (non-fatal):', err?.message || err);
        return null;
    }
}

exports.handleSearchStream = async (req, res) => {
    const { q, locations, industries, sizes } = req.body;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    const message = buildSearchMessage(q, locations, industries, sizes);
    console.log(`[Search Stream] Starting stream for: "${message}"`);

    // ✅ Capture the companies from the s5 event so we can persist after.
    let capturedCompanies = [];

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

        if (status !== 'completed') return null;

        if (stageId === STAGE_IDS.COMPANY_DATA) {
            const companies = Array.isArray(data.companies) ? data.companies : [];
            capturedCompanies = companies; // ✅ remember for persistence
            return { event: 's5', data: { companies } };
        }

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

        // ✅ Persist AFTER the stream finishes so we never delay the client.
        // Runs in background; errors are non-fatal.
        persistLead(req, message, capturedCompanies).catch(() => {});

        res.end();
    } catch (error) {
        console.error("[Search Stream] Error:", error);
        res.write(`event: error\n`);
        res.write(`data: ${JSON.stringify({ message: error.message })}\n\n`);
        res.end();
    }
};
