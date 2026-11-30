// ============================================================
// paddleWebhook.js
// Handles Paddle webhooks — verifies signature, updates user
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
 */
async function handlePaddleWebhook(req, res) {
    const signature = req.headers['paddle-signature'];
    const secretKey = process.env.PADDLE_WEBHOOK_SECRET;

    if (!signature) {
        console.error('❌ [PADDLE] Missing paddle-signature header');
        return res.status(400).send('Missing signature');
    }
    if (!secretKey) {
        console.error('❌ [PADDLE] PADDLE_WEBHOOK_SECRET not configured');
        return res.status(500).send('Webhook secret not configured');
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

            case EventName.SubscriptionCreated: 
            case EventName.SubscriptionUpdated: {
                const data = event.data;
                const customData = data.customData || {};
                const userId = customData.userId;

                if (!userId) {
                    console.error(`❌ [PADDLE] ${event.eventType}: No userId in customData`);
                    return res.status(400).send('Missing userId');
                }

                const user = await User.findById(userId);
                if (!user) {
                    console.error(`❌ [PADDLE] ${event.eventType}: User not found: ${userId}`);
                    return res.status(404).send('User not found');
                }

                const status = data.status;
                const isActive = ['active', 'trialing'].includes(status);
                
                // Update basic Paddle IDs
                user.paddleCustomerId = data.customerId || user.paddleCustomerId;
                user.paddleSubscriptionId = data.id || user.paddleSubscriptionId;

                if (isActive) {
                    const newTier = customData.tier || user.subscriptionTier || 'go';
                    user.subscriptionTier = newTier;
                    
                    if (data.currentBillingPeriod?.endsAt) {
                        user.subscriptionEndDate = new Date(data.currentBillingPeriod.endsAt);
                    }

                    // Record payment in history if it's a new creation or renewal
                    if (event.eventType === EventName.SubscriptionCreated || data.billingDetails?.nextBilledAt) {
                         let amount = 0;
                         try {
                             const unit = data.items?.[0]?.price?.unitPrice?.amount;
                             if (unit) amount = parseFloat(unit) / 100;
                         } catch (_) { /* ignore */ }

                         if (!Array.isArray(user.paymentHistory)) user.paymentHistory = [];
                         
                         // Avoid duplicate entries for the same transaction
                         const exists = user.paymentHistory.some(h => h.txRef === data.id);
                         if (!exists) {
                             user.paymentHistory.push({
                                 txRef: data.id,
                                 amount: amount,
                                 currency: data.currencyCode || 'USD',
                                 status: 'successful',
                                 paidAt: new Date(),
                                 subscriptionEndDate: user.subscriptionEndDate
                             });
                         }
                    }
                    console.log(`✅ [PADDLE] User ${user.email} active on ${user.subscriptionTier}`);

                } else {
                    // Past due, paused, or canceled
                    user.subscriptionTier = 'free';
                    user.subscriptionEndDate = null;
                    console.log(`⚠️ [PADDLE] User ${user.email} inactive (status: ${status})`);
                }

                await user.save();
                break;
            }

            case EventName.SubscriptionCanceled: {
                const data = event.data;
                const customData = data.customData || {};
                const userId = customData.userId;

                let user = null;
                if (userId) {
                    user = await User.findById(userId);
                } else {
                    user = await User.findOne({ paddleSubscriptionId: data.id });
                }

                if (user) {
                    user.subscriptionTier = 'free';
                    user.subscriptionEndDate = null;
                    user.paddleSubscriptionId = null;
                    await user.save();
                    console.log(`✅ [PADDLE] User ${user.email} canceled subscription`);
                }
                break;
            }

            default:
                console.log(`ℹ️ [PADDLE] Unhandled event: ${event.eventType}`);
        }

        return res.status(200).send('OK');

    } catch (error) {
        console.error('❌ [PADDLE] Processing error:', error.message);
        // Return 500 so Paddle retries the webhook
        return res.status(500).send('Processing error');
    }
}

module.exports = { handlePaddleWebhook };
