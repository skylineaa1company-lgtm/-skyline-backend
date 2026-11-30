// ============================================================
// subscriptionRoutes.js
// Exposes current user's subscription info + search usage
// ============================================================

const express = require('express');
const jwt = require('jsonwebtoken');
const { USER_COOKIE, ADMIN_COOKIE } = require('./auth');
const router = express.Router();
const User = require('./User');

function extractUserId(req) {
    const token =
        req.cookies?.[USER_COOKIE] ||
        req.cookies?.[ADMIN_COOKIE] ||
        (typeof req.headers.authorization === 'string' &&
         req.headers.authorization.startsWith('Bearer ')
            ? req.headers.authorization.slice(7)
            : null);

    if (!token) return null;

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        return decoded.userId ? String(decoded.userId) : null;
    } catch {
        return null;
    }
}

// ─── GET /api/subscription/me ───
router.get('/me', async (req, res) => {
    try {
        const userId = extractUserId(req);
        if (!userId) {
            return res.status(401).json({ ok: false, error: 'Not authenticated' });
        }

        // ✅ Full doc (not .lean()) so instance methods are available
        const user = await User.findById(userId);
        if (!user) {
            return res.status(404).json({ ok: false, error: 'User not found' });
        }

        const isActive = !!(
            user.subscriptionTier &&
            user.subscriptionTier !== 'free' &&
            (!user.subscriptionEndDate || new Date(user.subscriptionEndDate) > new Date())
        );

        // ✅ Search usage — same shape the SSE stream sends
        const state = user.getSearchState();

        // Persist a lazy month rollover so the counter stays accurate
        if (state.used !== user.searchesUsed ||
            String(state.periodStart) !== String(user.searchPeriodStart)) {
            user.searchesUsed = state.used;
            user.searchPeriodStart = state.periodStart;
            await user.save();
        }

        res.json({
            ok: true,
            tier: user.subscriptionTier || 'free',
            endDate: user.subscriptionEndDate || null,
            isActive,
            paddleCustomerId: user.paddleCustomerId || null,
            paddleSubscriptionId: user.paddleSubscriptionId || null,
            paymentHistory: Array.isArray(user.paymentHistory)
                ? user.paymentHistory.slice(-10).reverse()
                : [],
            usage: {
                tier: state.tier,
                searchesUsed: state.used,
                searchLimit: state.limit,
                remaining: state.totalRemaining,
                bonusSearches: state.packRemaining,
                resetsAt: state.resetsAt,
                packExpired: state.packExpired,
                bonusExpiresAt: state.bonusExpiresAt
            }
        });

    } catch (err) {
        console.error('❌ [SUBSCRIPTION] GET /me error:', err.message);
        res.status(500).json({ ok: false, error: 'Server error' });
    }
});

module.exports = router;
