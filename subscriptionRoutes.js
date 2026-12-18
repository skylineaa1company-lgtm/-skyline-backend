// ============================================================
// subscriptionRoutes.js
// Exposes current user's subscription info + CREDIT usage
// ============================================================

const express = require('express');
const jwt = require('jsonwebtoken');
const { USER_COOKIE, ADMIN_COOKIE } = require('./auth');
const router = express.Router();
const User = require('./User');
const { REPORT_PRICING } = require('./reportPricing');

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

        // ✅ Credit usage — same shape the SSE stream sends
        const state = user.getCreditState();

        // Persist a lazy month rollover so the counter stays accurate
        if (state.used !== user.creditsUsed ||
            String(state.periodStart) !== String(user.creditPeriodStart)) {
            user.creditsUsed = state.used;
            user.creditPeriodStart = state.periodStart;
            await user.save();
        }

        res.json({
            ok: true,
            tier: user.subscriptionTier || 'free',
            endDate: user.subscriptionEndDate || null,
            isActive,
            // Report pricing — single source of truth is reportPricing.js
            reportPricing: { ...REPORT_PRICING, standardEnabled: true, whiteLabelEnabled: true, quoted: true },
            payments: {
                flutterwave: {
                    enabled: String(process.env.FLW_ENABLED || 'true').toLowerCase() !== 'false' && !!process.env.FLW_SECRET_KEY,
                    mode: String(process.env.FLW_MODE || 'test').toLowerCase() === 'live' ? 'live' : 'test',
                    currencies: ['NGN', 'USD']
                },
                paddle: false
            },
            onboarding: {
                goal: (user.onboarding && user.onboarding.goal) || '',
                step: (user.onboarding && user.onboarding.step) || '',
                doneAt: (user.onboarding && user.onboarding.doneAt) || null,
                skippedAt: (user.onboarding && user.onboarding.skippedAt) || null,
                dismissedAt: (user.onboarding && user.onboarding.dismissedAt) || null
            },
            paddleCustomerId: user.paddleCustomerId || null,
            paddleSubscriptionId: user.paddleSubscriptionId || null,
            paymentHistory: Array.isArray(user.paymentHistory)
                ? user.paymentHistory.slice(-10).reverse()
                : [],
            usage: {
                tier: state.tier,
                creditsUsed: state.used,       // Renamed from searchesUsed
                creditLimit: state.limit,      // Renamed from searchLimit
                remaining: state.totalRemaining,
                bonusCredits: state.packRemaining, // Renamed from bonusSearches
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

// ─── POST /api/subscription/onboarding ─── (Feature 1: onboarding wizard state)
router.post('/onboarding', async (req, res) => {
    try {
        const userId = extractUserId(req);
        if (!userId) return res.status(401).json({ ok: false, error: 'Not authenticated' });
        const user = await User.findById(userId);
        if (!user) return res.status(404).json({ ok: false, error: 'User not found' });

        const { goal, step, done, skipped, dismissed } = req.body || {};
        const GOALS = ['find_leads', 'templates', 'report'];
        if (goal !== undefined) {
            if (!GOALS.includes(goal)) return res.status(400).json({ ok: false, error: 'INVALID_GOAL' });
            user.onboarding = Object.assign({}, user.onboarding && user.onboarding.toObject ? user.onboarding.toObject() : {}, { goal });
        }
        if (typeof step === 'string' && step) user.onboarding.step = step.slice(0, 40);
        if (done === true) user.onboarding.doneAt = new Date();
        if (skipped === true) user.onboarding.skippedAt = new Date();
        if (dismissed === true) user.onboarding.dismissedAt = new Date();
        await user.save();
        const ob = user.onboarding || {};
        return res.json({ ok: true, onboarding: { goal: ob.goal || '', step: ob.step || '', doneAt: ob.doneAt || null, skippedAt: ob.skippedAt || null, dismissedAt: ob.dismissedAt || null } });
    } catch (err) {
        console.error('❌ [SUBSCRIPTION] POST /onboarding error:', err.message);
        return res.status(500).json({ ok: false, error: 'Server error' });
    }
});

module.exports = router;
