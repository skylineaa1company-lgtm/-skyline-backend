// ============================================================
// paddleWebhook.js
// Skyline AA-1 — Paddle Webhook Handler
// Verifies signature and updates user subscription tier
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
 * IMPORTANT: This route MUST use express.raw({ type: 'application/json' })
 * NOT express.json(). The signature verification needs the raw body.
 */
const handlePaddleWebhook = async (req, res) => {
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
        // req.body is a Buffer (from express.raw) — must convert to string
        const rawRequestBody = req.body.toString('utf8');
        event = await paddle.webhooks.unmarshal(rawRequestBody, secretKey, signature);
        console.log(`✅ [PADDLE] Signature verified: ${event.eventType} (${event.eventId})`);
    } catch (err) {
        console.error('❌ [PADDLE] Signature verification failed:', err.message);
        return res.status(401).send('Invalid signature');
    }

    // ─── Handle the event ───
    try {
        switch (event.eventType) {

            // ═══════════════════════════════════════════
            // SUBSCRIPTION CREATED — user first subscribes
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

                // Determine tier from customData or Paddle price ID
                const newTier = customData.tier || 'go';

                // Save Paddle IDs
                user.paddleCustomerId = data.customerId;
                user.paddleSubscriptionId = data.id;
                user.subscriptionTier = newTier;

                // Set end date from billing period
                if (data.currentBillingPeriod && data.currentBillingPeriod.endsAt) {
                    user.subscriptionEndDate = new Date(data.currentBillingPeriod.endsAt);
                }

                // Add to payment history (optional but useful)
                if (!user.paymentHistory) user.paymentHistory = [];
                user.paymentHistory.push({
                    txRef: data.id,
                    amount: data.items?.[0]?.price?.unitPrice?.amount
                        ? parseFloat(data.items[0].price.unitPrice.amount) / 100
                        : 0,
                    currency: data.currencyCode || 'USD',
                    status: 'successful',
                    paidAt: new Date(),
                    subscriptionEndDate: user.subscriptionEndDate
                });

                await user.save();
                console.log(`✅ [PADDLE] User ${user.email} → upgraded to ${newTier} (subId: ${data.id})`);
                break;
            }

            // ═══════════════════════════════════════════
            // SUBSCRIPTION UPDATED — renewal, upgrade, downgrade, cancel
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

                // ─── Handle different statuses ───
                const status = data.status;
                const isActive = ['active', 'trialing'].includes(status);

                if (isActive) {
                    // Renewal or upgrade
                    const newTier = customData.tier || user.subscriptionTier || 'go';
                    user.subscriptionTier = newTier;
                    user.paddleSubscriptionId = data.id;
                    user.paddleCustomerId = data.customerId;

                    if (data.currentBillingPeriod && data.currentBillingPeriod.endsAt) {
                        user.subscriptionEndDate = new Date(data.currentBillingPeriod.endsAt);
                    }

                    console.log(`✅ [PADDLE] User ${user.email} renewed → ${newTier}`);
                } else {
                    // Canceled, past_due, paused → downgrade
                    user.subscriptionTier = 'free';
                    user.subscriptionEndDate = null;

                    console.log(`⚠️ [PADDLE] User ${user.email} downgraded to free (status: ${status})`);
                }

                await user.save();
                break;
            }

            // ═══════════════════════════════════════════
            // SUBSCRIPTION CANCELED — explicit cancel event
            // ═══════════════════════════════════════════
            case EventName.SubscriptionCanceled: {
                const data = event.data;
                const customData = data.customData || {};
                const userId = customData.userId;

                // Also try to find by subscription ID if userId missing
                let user;
                if (userId) {
                    user = await User.findById(userId);
                } else {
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
            // PAST DUE — payment failed, keep access but warn
            // ═══════════════════════════════════════════
            case EventName.SubscriptionPastDue: {
                const data = event.data;
                const customData = data.customData || {};
                const userId = customData.userId;

                if (!userId) break;

                const user = await User.findById(userId);
                if (!user) break;

                // Keep current tier for grace period (Paddle retries)
                console.log(`⚠️ [PADDLE] User ${user.email} is past due — Paddle will retry`);
                break;
            }

            // ═══════════════════════════════════════════
            // DEFAULT — log unhandled events
            // ═══════════════════════════════════════════
            default:
                console.log(`ℹ️ [PADDLE] Unhandled event type: ${event.eventType}`);
        }

        // ─── Always return 200 to acknowledge receipt ───
        return res.status(200).send('OK');

    } catch (error) {
        console.error('❌ [PADDLE] Error processing webhook:', error.message);
        console.error('❌ [PADDLE] Stack:', error.stack);

        // Still return 200 to prevent Paddle from retrying endlessly
        // (the error is logged so you can investigate)
        return res.status(200).send('OK');
    }
};

module.exports = { handlePaddleWebhook };
