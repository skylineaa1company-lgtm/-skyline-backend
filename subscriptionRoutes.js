// ============================================================
// subscriptionRoutes.js
// Exposes the current user's subscription info to the frontend
// ============================================================

const express = require('express');
const router = express.Router();
const User = require('./User');

// ─── Local auth middleware (mirrors your existing pattern) ───
// If your project already exports a verifyToken middleware,
// replace this with: const { verifyToken } = require('./authMiddleware');
function requireAuth(req, res, next) {
    // Assumption: existing middleware elsewhere sets req.userId
    // If not, uncomment the block below to decode from Authorization header:
    //
    // const jwt = require('jsonwebtoken');
    // const auth = req.headers.authorization;
    // if (!auth || !auth.startsWith('Bearer ')) {
    //     return res.status(401).json({ error: 'Unauthorized' });
    // }
    // try {
    //     const decoded = jwt.verify(auth.split(' ')[1], process.env.JWT_SECRET);
    //     req.userId = decoded.userId || decoded.id || decoded._id;
    // } catch (e) {
    //     return res.status(401).json({ error: 'Invalid token' });
    // }
    if (!req.userId) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    next();
}

// ─── GET /api/subscription/me ───
// Returns current plan + Paddle IDs for the logged-in user
router.get('/me', requireAuth, async (req, res) => {
    try {
        const user = await User.findById(req.userId).select(
            'subscriptionTier subscriptionEndDate paddleCustomerId paddleSubscriptionId paymentHistory'
        ).lean();

        if (!user) {
            return res.status(404).json({ error: 'User not found' });
        }

        // Normalize response
        const response = {
            tier: user.subscriptionTier || 'free',
            endDate: user.subscriptionEndDate || null,
            isActive: !!(
                user.subscriptionTier &&
                user.subscriptionTier !== 'free' &&
                (!user.subscriptionEndDate || new Date(user.subscriptionEndDate) > new Date())
            ),
            paddleCustomerId: user.paddleCustomerId || null,
            paddleSubscriptionId: user.paddleSubscriptionId || null,
            paymentHistory: Array.isArray(user.paymentHistory)
                ? user.paymentHistory.slice(-10).reverse() // last 10, newest first
                : []
        };

        res.json(response);
    } catch (err) {
        console.error('❌ [SUBSCRIPTION] GET /me error:', err.message);
        res.status(500).json({ error: 'Server error' });
    }
});

module.exports = router;
