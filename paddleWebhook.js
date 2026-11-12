// ============================================================
// paddleWebhook.js
// Handles Paddle webhooks — verifies signature, updates user
// Adapted for skyline-backend (no nylasIntegration, no preset tier)
// ============================================================

const { Paddle, Environment, EventName } = require('@paddle/paddle-node-sdk');
const User = require('./User');

// ─── Initialize Paddle with your API Key ───
const paddle = new Paddle(process.env.PADDLE_API_KEY, {
    environment: process.env.PADDLE_ENVIRONMENT === 'production'
        ? Environment.production
        : Environment.sandbox
});

/**
 * Paddle Webhook Handler
 *
 * IMPORTANT: This route MUST use express.raw({ type: 'application/json' }),
 * NOT express.json(), because signature verification needs the raw body.
 */
async function handlePaddleWebhook(req, res) {
    const signature = req.headers['paddle-signature'];
    const secretKey = process.env.PADDLE_WEBHOOK_SECRET;

    // ─── Validate prerequisites ───
    if (!signature) {
        console.error('❌ [PADDLE] Missing paddle-signature header');
        return res.status(400).send('Missing signature');
    }
    if (!secretKey) {
        console.error('❌ [PADDLE] PADDLE_WEBHOOK_SECRET not configured');
        return res.status(500).send('Webhook secret not configured');
    }

    // ─── Verify signature and parse event ───
    let event;
    try {
        const rawBody = req.body.toString('utf8');
        event = await paddle.webhooks.unmarshal(rawBody, secretKey, signature);
        console.log(`✅ [PADDLE] Signature verified: ${event.eventType} (${event.eventId})`);
    } catch (err) {
        console.error('❌ [PADDLE] Signature verification failed:', err.message);
        return res.status(401).send('Invalid signature');
    }

    // ─── Handle the event ───
    try {
        switch (event.eventType) {

            // ═══════════════════════════════════════════
            // SUBSCRIPTION CREATED — first successful payment
            // ═══════════════════════════════════════════
            case EventName.SubscriptionCreated: {
                const data = event.data;
                const customData = data.customData || {};
                const userId = customData.userId;

                if (!userId) {
                    console.error('❌ [PADDLE] subscription.created: No userId in customData');
                    break;
                }

                const user = await User.findById(userId);
                if (!user) {
                    console.error('❌ [PADDLE] subscription.created: User not found:', userId);
                    break;
                }

                // Tier comes from customData (we pass it during checkout)
                const newTier = customData.tier || 'go';

                // End date from billing period
                const endDate = data.currentBillingPeriod?.endsAt
                    ? new Date(data.currentBillingPeriod.endsAt)
                    : null;

                // Amount from first item's unit price
                let amount = 0;
                try {
                    const unit = data.items?.[0]?.price?.unitPrice?.amount;
                    if (unit) amount = parseFloat(unit) / 100;
                } catch (_) { /* ignore */ }

                // Update user
                user.subscriptionTier = newTier;
                user.subscriptionEndDate = endDate;
                user.paddleCustomerId = data.customerId || null;
                user.paddleSubscriptionId = data.id || null;

                if (!Array.isArray(user.paymentHistory)) user.paymentHistory = [];
                user.paymentHistory.push({
                    txRef: data.id,
                    amount: amount,
                    currency: data.currencyCode || 'USD',
                    status: 'successful',
                    paidAt: new Date(),
                    subscriptionEndDate: endDate
                });

                await user.save();
                console.log(`✅ [PADDLE] User ${user.email} → ${newTier} (subId: ${data.id})`);
                break;
            }

            // ═══════════════════════════════════════════
            // SUBSCRIPTION UPDATED — renewal, upgrade, downgrade, pause
            // ═══════════════════════════════════════════
            case EventName.SubscriptionUpdated: {
                const data = event.data;
                const customData = data.customData || {};
                const userId = customData.userId;

                if (!userId) {
                    console.error('❌ [PADDLE] subscription.updated: No userId in customData');
                    break;
                }

                const user = await User.findById(userId);
                if (!user) {
                    console.error('❌ [PADDLE] subscription.updated: User not found:', userId);
                    break;
                }

                const status = data.status;
                const isActive = status === 'active' || status === 'trialing';

                if (isActive) {
                    // Renewal / upgrade
                    const newTier = customData.tier || user.subscriptionTier || 'go';
                    user.subscriptionTier = newTier;
                    user.paddleSubscriptionId = data.id || user.paddleSubscriptionId;
                    user.paddleCustomerId = data.customerId || user.paddleCustomerId;

                    if (data.currentBillingPeriod?.endsAt) {
                        user.subscriptionEndDate = new Date(data.currentBillingPeriod.endsAt);
                    }

                    console.log(`✅ [PADDLE] User ${user.email} renewed → ${newTier}`);
                } else {
                    // Past due / paused / canceled → downgrade
                    user.subscriptionTier = 'free';
                    user.subscriptionEndDate = null;
                    console.log(`⚠️ [PADDLE] User ${user.email} downgraded (status: ${status})`);
                }

                await user.save();
                break;
            }

            // ═══════════════════════════════════════════
            // SUBSCRIPTION CANCELED — explicit cancel
            // ═══════════════════════════════════════════
            case EventName.SubscriptionCanceled: {
                const data = event.data;
                const customData = data.customData || {};
                const userId = customData.userId;

                let user = null;
                if (userId) {
                    user = await User.findById(userId);
                } else {
                    // Fallback: find by subscription id
                    user = await User.findOne({ paddleSubscriptionId: data.id });
                }

                if (!user) {
                    console.error('❌ [PADDLE] subscription.canceled: User not found');
                    break;
                }

                user.subscriptionTier = 'free';
                user.subscriptionEndDate = null;
                user.paddleSubscriptionId = null;

                await user.save();
                console.log(`✅ [PADDLE] User ${user.email} canceled → downgraded to free`);
                break;
            }

            // ═══════════════════════════════════════════
            // PAST DUE — payment failed, Paddle will retry
            // ═══════════════════════════════════════════
            case EventName.SubscriptionPastDue: {
                const data = event.data;
                const customData = data.customData || {};
                const userId = customData.userId;

                if (userId) {
                    const user = await User.findById(userId);
                    if (user) {
                        console.log(`⚠️ [PADDLE] User ${user.email} is past due — Paddle will retry`);
                    }
                }
                break;
            }

            default:
                console.log(`ℹ️ [PADDLE] Unhandled event type: ${event.eventType}`);
        }

        // Always return 200 to acknowledge receipt (Paddle will retry on non-2xx)
        return res.status(200).send('OK');

    } catch (error) {
        console.error('❌ [PADDLE] Error processing webhook:', error.message);
        console.error('❌ [PADDLE] Stack:', error.stack);
        // Still 200 to avoid endless retries — the error is logged
        return res.status(200).send('OK');
    }
}

module.exports = { handlePaddleWebhook };
