// ============================================================
// paddleWebhook.js
// Handles Paddle webhooks — verifies signature, updates user
// ============================================================

const { Paddle, Environment, EventName } = require('@paddle/paddle-node-sdk');
const User = require('./User');

const paddle = new Paddle(process.env.PADDLE_API_KEY, {
    environment: process.env.PADDLE_ENVIRONMENT === 'production'
        ? Environment.production
        : Environment.sandbox
});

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
                const userId = customData.userId;
                const tier = customData.tier; // e.g., 'starter', 'growth', 'agency'

                if (!userId || !tier) break;

                const user = await User.findById(userId);
                if (!user) break;

                const status = data.status;
                const isActive = ['active', 'trialing'].includes(status);

                user.paddleCustomerId = data.customerId || user.paddleCustomerId;
                user.paddleSubscriptionId = data.id || user.paddleSubscriptionId;

                if (isActive) {
                    user.subscriptionTier = tier;
                    if (data.currentBillingPeriod?.endsAt) {
                        user.subscriptionEndDate = new Date(data.currentBillingPeriod.endsAt);
                    }
                    
                    // Record payment history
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
                            amount: amount,
                            currency: data.currencyCode || 'USD',
                            status: 'successful',
                            paidAt: new Date(),
                            subscriptionEndDate: user.subscriptionEndDate
                        });
                    }
                } else {
                    user.subscriptionTier = 'free';
                    user.subscriptionEndDate = null;
                }
                await user.save();
                break;
            }

            // ═══════════════════════════════════════════
            // ONE-TIME PURCHASE (Agency Credit Pack)
            // ═══════════════════════════════════════════
            case EventName.TransactionPaymentCompleted: {
                const data = event.data;
                const customData = data.customData || {};
                const userId = customData.userId;
                const tier = customData.tier; // should be 'agencyCredit'

                if (!userId || tier !== 'agencyCredit') break;

                const user = await User.findById(userId);
                if (!user) break;

                // For one-time packs, you might want to add "credits" to a balance
                // For now, we'll just record it in history and keep their current tier
                let amount = 0;
                try {
                    const unit = data.details?.totals?.total; // Paddle transaction totals are different
                    if (unit) amount = parseFloat(unit) / 100;
                } catch (_) { /* ignore */ }

                if (!Array.isArray(user.paymentHistory)) user.paymentHistory = [];
                user.paymentHistory.push({
                    txRef: data.id,
                    amount: amount,
                    currency: data.currencyCode || 'USD',
                    status: 'successful',
                    paidAt: new Date(),
                    type: 'one-time-credit'
                });

                await user.save();
                console.log(`✅ [PADDLE] One-time credit purchased by ${user.email}`);
                break;
            }

            case EventName.SubscriptionCanceled: {
                const data = event.data;
                const customData = data.customData || {};
                const userId = customData.userId;
                
                let user = userId ? await User.findById(userId) : await User.findOne({ paddleSubscriptionId: data.id });
                
                if (user) {
                    user.subscriptionTier = 'free';
                    user.subscriptionEndDate = null;
                    user.paddleSubscriptionId = null;
                    await user.save();
                }
                break;
            }
        }

        return res.status(200).send('OK');

    } catch (error) {
        console.error('❌ [PADDLE] Processing error:', error.message);
        return res.status(500).send('Processing error');
    }
}

module.exports = { handlePaddleWebhook };
