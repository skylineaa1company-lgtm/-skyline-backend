// ============================================================
// paddleWebhook.js
// Handles Paddle webhooks — verifies signature, updates user,
// resets monthly search allowance, grants credit packs.
// ============================================================

const { Paddle, Environment, EventName } = require('@paddle/paddle-node-sdk');
const User = require('./User');

const paddle = new Paddle(process.env.PADDLE_API_KEY, {
    environment: process.env.PADDLE_ENVIRONMENT === 'production'
        ? Environment.production
        : Environment.sandbox
});

const VALID_TIERS = ['starter', 'growth', 'agency'];

/** Resolve the user from customData, falling back to stored Paddle IDs. */
async function resolveUser(customData, data) {
    const userId = customData?.userId;
    if (userId) {
        const byId = await User.findById(userId);
        if (byId) return byId;
    }
    if (data?.id) {
        const bySub = await User.findOne({ paddleSubscriptionId: data.id });
        if (bySub) return bySub;
    }
    if (data?.customerId) {
        const byCust = await User.findOne({ paddleCustomerId: data.customerId });
        if (byCust) return byCust;
    }
    return null;
}

/** Only reset when the billing period actually advances (first activation or renewal). */
function periodAdvanced(storedEnd, incomingEnd) {
    if (!incomingEnd) return false;
    if (!storedEnd) return true;
    return incomingEnd.getTime() > storedEnd.getTime();
}

async function handlePaddleWebhook(req, res) {
    const signature = req.headers['paddle-signature'];
    const secretKey = process.env.PADDLE_WEBHOOK_SECRET;

    if (!signature || !secretKey) {
        return res.status(400).send('Missing signature or secret');
    }

    let event;
    try {
        const rawBody = req.body.toString('utf8');
        event = await paddle.webhooks.unmarshal(rawBody, secretKey, signature);
    } catch (err) {
        console.error('❌ [PADDLE] Signature verification failed:', err.message);
        return res.status(401).send('Invalid signature');
    }

    try {
        switch (event.eventType) {

            // ═══════════════════════════════════════════
            // SUBSCRIPTION EVENTS (Starter, Growth, Agency)
            // ═══════════════════════════════════════════
            case EventName.SubscriptionCreated:
            case EventName.SubscriptionUpdated: {
                const data = event.data;
                const customData = data.customData || {};

                const user = await resolveUser(customData, data);
                if (!user) {
                    console.error(`❌ [PADDLE] ${event.eventType}: user not found — retryable`);
                    return res.status(500).send('User not found — retry later');
                }

                const status = data.status;
                const isActive = ['active', 'trialing'].includes(status);

                user.paddleCustomerId = data.customerId || user.paddleCustomerId;
                user.paddleSubscriptionId = data.id || user.paddleSubscriptionId;

                if (isActive) {
                    // Tier from customData, else keep existing, else infer from price
                    let tier = customData.tier;
                    if (!VALID_TIERS.includes(tier)) {
                        tier = VALID_TIERS.includes(user.subscriptionTier)
                            ? user.subscriptionTier
                            : 'starter';
                    }
                    user.subscriptionTier = tier;

                    const incomingEnd = data.currentBillingPeriod?.endsAt
                        ? new Date(data.currentBillingPeriod.endsAt)
                        : null;

                    // ✅ Reset monthly allowance on first activation or renewal
                    if (periodAdvanced(user.subscriptionEndDate, incomingEnd)) {
                        user.resetCreditPeriod();
                        console.log(`🔄 [PADDLE] Search allowance reset for ${user.email}`);
                    }

                    if (incomingEnd) user.subscriptionEndDate = incomingEnd;

                    // Payment history (deduped)
                    let amount = 0;
                    try {
                        const unit = data.items?.[0]?.price?.unitPrice?.amount;
                        if (unit) amount = parseFloat(unit) / 100;
                    } catch (_) { /* ignore */ }

                    if (!Array.isArray(user.paymentHistory)) user.paymentHistory = [];
                    const exists = user.paymentHistory.some(h => h.txRef === data.id);
                    if (!exists) {
                        user.paymentHistory.push({
                            txRef: data.id,
                            amount,
                            currency: data.currencyCode || 'USD',
                            status: 'successful',
                            paidAt: new Date(),
                            subscriptionEndDate: user.subscriptionEndDate,
                            type: 'subscription'
                        });
                    }

                    console.log(`✅ [PADDLE] ${user.email} active on ${tier}`);
                } else {
                    user.subscriptionTier = 'free';
                    user.subscriptionEndDate = null;
                    console.log(`⚠️ [PADDLE] ${user.email} inactive (status: ${status})`);
                }

                await user.save();
                break;
            }

            // ═══════════════════════════════════════════
            // ONE-TIME PURCHASE (Agency Credit Pack)
            // ✅ Now actually grants 60 searches, idempotent
            // ═══════════════════════════════════════════
            case EventName.TransactionPaymentCompleted: {
                const data = event.data;
                const customData = data.customData || {};

                if (customData.tier !== 'agencyCredit') break;

                const user = await resolveUser(customData, data);
                if (!user) {
                    console.error('❌ [PADDLE] credit pack: user not found — retryable');
                    return res.status(500).send('User not found — retry later');
                }

                if (!Array.isArray(user.paymentHistory)) user.paymentHistory = [];

                // ✅ Duplicate guard — Paddle retries must not double-grant
                const already = user.paymentHistory.some(h => h.txRef === data.id);
                if (already) {
                    console.log(`ℹ️ [PADDLE] credit pack ${data.id} already processed — skipping`);
                    break;
                }

                let amount = 0;
                try {
                    const unit = data.details?.totals?.total;
                    if (unit) amount = parseFloat(unit) / 100;
                } catch (_) { /* ignore */ }

                // ✅ Grant the searches
                user.grantCreditPack();

                user.paymentHistory.push({
                    txRef: data.id,
                    amount,
                    currency: data.currencyCode || 'USD',
                    status: 'successful',
                    paidAt: new Date(),
                    type: 'one-time-credit'
                });

                await user.save();
                console.log(`✅ [PADDLE] ${user.email} granted ${User.PACK_SEARCHES} pack searches, expires ${user.bonusExpiresAt.toISOString()}`);
                break;
            }

            // ═══════════════════════════════════════════
            // CANCELED
            // ═══════════════════════════════════════════
            case EventName.SubscriptionCanceled: {
                const data = event.data;
                const user = await resolveUser(data.customData || {}, data);

                if (user) {
                    user.subscriptionTier = 'free';
                    user.subscriptionEndDate = null;
                    user.paddleSubscriptionId = null;
                    // Note: bonusSearches intentionally preserved — they were paid for separately
                    await user.save();
                    console.log(`✅ [PADDLE] ${user.email} canceled → free`);
                }
                break;
            }

            default:
                console.log(`ℹ️ [PADDLE] Unhandled event: ${event.eventType}`);
        }

        return res.status(200).send('OK');

    } catch (error) {
        console.error('❌ [PADDLE] Processing error:', error.message);
        return res.status(500).send('Processing error');
    }
}

module.exports = { handlePaddleWebhook };
