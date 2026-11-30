// ============================================================
// paddleCheckout.js
// Shared Paddle.js checkout logic — Skyline AI
// ============================================================

(function () {
    'use strict';

    // ══════════════════════════════════════════════════════
    //  CONFIG
    // ══════════════════════════════════════════════════════
    // ⚠️ REPLACE WITH YOUR PRODUCTION TOKEN WHEN LIVE
    const PADDLE_CLIENT_TOKEN = 'test_0fae0416512899df10737baf29d';
    const PADDLE_ENVIRONMENT = 'sandbox'; 

    const BACKEND_URL = 'https://skyline-backend-8s0b.onrender.com';

    // ✅ UPDATED: 5 Plans with their Paddle Price IDs
    const PRICE_IDS = {
        starter:      'pri_01m8np1cmcs2djtmx1xk80aygw',       // $39/mo
        growth:       'pri_01m8np6mnmx4qxvn29ftxmr0w2',        // $99/mo
        agency:       'pri_01m8npbp16cevq7p0c945qqybr',        // $249/mo
        agencyCredit: 'pri_01m8npgmtn9591c6bbw81rbq3y'         // $59 one-time
    };

    // ══════════════════════════════════════════════════════
    //  INIT PADDLE.JS
    // ══════════════════════════════════════════════════════
    let paddleReady = false;

    function waitForPaddle(callback) {
        if (typeof window.Paddle !== 'undefined') {
            callback();
        } else {
            setTimeout(() => waitForPaddle(callback), 100);
        }
    }

    waitForPaddle(function () {
        try {
            if (PADDLE_ENVIRONMENT === 'sandbox') {
                window.Paddle.Environment.set('sandbox');
            }
            window.Paddle.Initialize({ token: PADDLE_CLIENT_TOKEN });
            paddleReady = true;
            console.log('✅ [PADDLE] Checkout initialized');
        } catch (err) {
            console.error('❌ [PADDLE] Init failed:', err);
        }
    });

    async function getCurrentUserId() {
        try {
            const res = await fetch(`${BACKEND_URL}/api/auth/me`, { credentials: 'include' });
            if (!res.ok) throw new Error(`Auth failed (${res.status})`);
            const data = await res.json();
            return data?.user?._id || null;
        } catch (err) {
            console.error('❌ [PADDLE] Could not get user ID:', err.message);
            return null;
        }
    }

    function showToast(message, type) {
        type = type || 'info';
        const colors = {
            success: { bg: 'rgba(34,197,94,0.15)', border: '#22C55E', text: '#22C55E' },
            error:   { bg: 'rgba(255,85,85,0.15)', border: '#ff5555', text: '#ff5555' },
            info:    { bg: 'rgba(0,229,255,0.15)', border: '#00E5FF', text: '#00E5FF' }
        };
        const c = colors[type] || colors.info;
        const toast = document.createElement('div');
        toast.textContent = message;
        Object.assign(toast.style, {
            position: 'fixed', top: '20px', left: '50%', transform: 'translateX(-50%)',
            padding: '14px 24px', borderRadius: '10px', background: c.bg,
            border: '1px solid ' + c.border, color: c.text, fontFamily: 'Inter, sans-serif',
            fontSize: '14px', fontWeight: '600', zIndex: '9999', maxWidth: '90%',
            textAlign: 'center', backdropFilter: 'blur(10px)', boxShadow: '0 8px 32px rgba(0,0,0,0.5)'
        });
        document.body.appendChild(toast);
        setTimeout(() => toast.remove(), 5000);
    }

    // ══════════════════════════════════════════════════════
    //  OPEN CHECKOUT
    // ══════════════════════════════════════════════════════
    async function openCheckout(tier) {
        const tierLower = String(tier || '').toLowerCase();
        
        // Handle Free Trial directly without Paddle
        if (tierLower === 'free' || tierLower === 'trial') {
            showToast('🚀 Starting your free trial...', 'success');
            // You might want to call a backend endpoint here to activate the trial
            return;
        }

        if (!PRICE_IDS[tierLower]) {
            showToast('❌ Invalid plan selected', 'error');
            return;
        }

        if (!paddleReady) {
            showToast('⏳ Checkout loading… please wait', 'info');
            await new Promise(r => setTimeout(r, 800));
            if (!paddleReady) {
                showToast('❌ Checkout could not load. Refresh page.', 'error');
                return;
            }
        }

        showToast('⏳ Preparing checkout…', 'info');
        const userId = await getCurrentUserId();

        if (!userId) {
            showToast('❌ Please log in to upgrade.', 'error');
            setTimeout(() => window.location.href = 'Login.html', 2000);
            return;
        }

        try {
            window.Paddle.Checkout.open({
                items: [{ priceId: PRICE_IDS[tierLower], quantity: 1 }],
                customData: { userId: userId, tier: tierLower },
                settings: {
                    displayMode: 'overlay',
                    theme: 'dark',
                    locale: 'en',
                    successUrl: `${window.location.origin}/plan.html?payment=success`
                },
                eventCallback: function (data) {
                    if (data.name === 'checkout.completed') {
                        showToast('✅ Payment successful! Updating plan…', 'success');
                        setTimeout(() => window.location.href = 'plan.html?payment=success', 2000);
                    }
                }
            });
        } catch (err) {
            console.error('❌ [PADDLE] Checkout failed:', err);
            showToast('❌ Could not open checkout', 'error');
        }
    }

    window.SkylinePaddle = { openCheckout, showToast };
    console.log('✅ [PADDLE] paddleCheckout.js loaded');
})();
