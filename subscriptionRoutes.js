// ============================================================
// subscriptionRoutes.js
// Exposes current user's subscription info
// Uses cookie-based auth — matches authRoutes.js pattern
// ============================================================

const express = require('express');
const jwt = require('jsonwebtoken');
const { USER_COOKIE, ADMIN_COOKIE } = require('./auth'); // ✅ Import shared cookie names
const router = express.Router();
const User = require('./User');

// ─── Extract user ID from cookie or Authorization header ───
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

        const user = await User.findById(userId)
            .select('subscriptionTier subscriptionEndDate paddleCustomerId paddleSubscriptionId paymentHistory')
            .lean();

        if (!user) {
            return res.status(404).json({ ok: false, error: 'User not found' });
        }

        // ─── Normalize response for frontend ───
        const isActive = !!(
            user.subscriptionTier &&
            user.subscriptionTier !== 'free' &&
            (!user.subscriptionEndDate || new Date(user.subscriptionEndDate) > new Date())
        );

        const response = {
            ok: true,
            tier: user.subscriptionTier || 'free',
            endDate: user.subscriptionEndDate || null,
            isActive: isActive,
            paddleCustomerId: user.paddleCustomerId || null,
            paddleSubscriptionId: user.paddleSubscriptionId || null,
            paymentHistory: Array.isArray(user.paymentHistory)
                ? user.paymentHistory.slice(-10).reverse()   // last 10, newest first
                : []
        };

        res.json(response);

    } catch (err) {
        console.error('❌ [SUBSCRIPTION] GET /me error:', err.message);
        res.status(500).json({ ok: false, error: 'Server error' });
    }
});

module.exports = router;
