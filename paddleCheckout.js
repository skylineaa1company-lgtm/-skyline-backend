// ============================================================
// paddleCheckout.js
// Shared Paddle.js checkout logic — Skyline AI
// ============================================================

(function () {
    'use strict';

    // ══════════════════════════════════════════════════════
    //  CONFIG
    // ══════════════════════════════════════════════════════
    const PADDLE_CLIENT_TOKEN = 'test_0fae0416512899df10737baf29d';
    const PADDLE_ENVIRONMENT = 'sandbox'; // change to 'production' when live

    const BACKEND_URL = 'https://skyline-backend-8s0b.onrender.com';

    // ─── Price IDs from Paddle ───
    const PRICE_IDS = {
        go:  'pri_01m787rnfdamhadtnbya53ce9k',
        pro: 'pri_01m787mkwps783s3n7xcnec2nd'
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
            window.Paddle.Initialize({
                token: PADDLE_CLIENT_TOKEN
            });
            paddleReady = true;
            console.log('✅ [PADDLE] Checkout initialized (sandbox)');
        } catch (err) {
            console.error('❌ [PADDLE] Init failed:', err);
        }
    });

    // ══════════════════════════════════════════════════════
    //  FETCH CURRENT USER ID
    // ══════════════════════════════════════════════════════
    async function getCurrentUserId() {
        try {
            const res = await fetch(`${BACKEND_URL}/api/auth/me`, {
                credentials: 'include'
            });
            if (!res.ok) {
                throw new Error(`Auth failed (${res.status})`);
            }
            const data = await res.json();
            const userId = data?.user?._id;
            if (!userId) {
                throw new Error('No user ID in /api/auth/me response');
            }
            return userId;
        } catch (err) {
            console.error('❌ [PADDLE] Could not get user ID:', err.message);
            return null;
        }
    }

    // ══════════════════════════════════════════════════════
    //  SHOW TOAST
    // ══════════════════════════════════════════════════════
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
            position: 'fixed',
            top: '20px',
            left: '50%',
            transform: 'translateX(-50%)',
            padding: '14px 24px',
            borderRadius: '10px',
            background: c.bg,
            border: '1px solid ' + c.border,
            color: c.text,
            fontFamily: 'Inter, sans-serif',
            fontSize: '14px',
            fontWeight: '600',
            zIndex: '9999',
            maxWidth: '90%',
            textAlign: 'center',
            backdropFilter: 'blur(10px)',
            boxShadow: '0 8px 32px rgba(0,0,0,0.5)'
        });
        document.body.appendChild(toast);
        setTimeout(() => toast.remove(), 5000);
    }

    // ══════════════════════════════════════════════════════
    //  OPEN CHECKOUT
    // ══════════════════════════════════════════════════════
    async function openCheckout(tier) {
        const tierLower = String(tier || '').toLowerCase();

        if (!PRICE_IDS[tierLower]) {
            showToast('❌ Invalid plan selected', 'error');
            return;
        }

        if (!paddleReady) {
            showToast('⏳ Checkout loading… please wait a moment', 'info');
            // wait a bit and try again
            await new Promise(r => setTimeout(r, 800));
            if (!paddleReady) {
                showToast('❌ Checkout could not load. Please refresh the page.', 'error');
                return;
            }
        }

        // ─── Get user ID for customData ───
        showToast('⏳ Preparing checkout…', 'info');
        const userId = await getCurrentUserId();

        if (!userId) {
            showToast('❌ Please log in again to upgrade.', 'error');
            setTimeout(() => {
                window.location.href = 'Login.html';
            }, 2000);
            return;
        }

        // ─── Open Paddle checkout overlay ───
        try {
            console.log(`📦 [PADDLE] Opening checkout — tier: ${tierLower}, userId: ${userId}`);

            window.Paddle.Checkout.open({
                items: [
                    {
                        priceId: PRICE_IDS[tierLower],
                        quantity: 1
                    }
                ],
                customData: {
                    userId: userId,
                    tier: tierLower
                },
                settings: {
                    displayMode: 'overlay',
                    theme: 'dark',
                    locale: 'en',
                    successUrl: window.location.origin + '/plan.html?payment=success'
                },
                eventCallback: function (data) {
                    console.log('📣 [PADDLE] Event:', data.name, data);
                    if (data.name === 'checkout.completed') {
                        showToast('✅ Payment successful! Updating your plan…', 'success');
                        // Refresh subscription status after a short delay
                        setTimeout(() => {
                            window.location.href = 'plan.html?payment=success';
                        }, 2000);
                    }
                    if (data.name === 'checkout.error') {
                        showToast('❌ Payment error. Please try again.', 'error');
                    }
                    if (data.name === 'checkout.closed') {
                        console.log('🛒 [PADDLE] Checkout closed by user');
                    }
                }
            });
        } catch (err) {
            console.error('❌ [PADDLE] Checkout open failed:', err);
            showToast('❌ Could not open checkout: ' + err.message, 'error');
        }
    }

    // ══════════════════════════════════════════════════════
    //  FETCH CURRENT SUBSCRIPTION (for page display)
    // ══════════════════════════════════════════════════════
    async function getSubscription() {
        try {
            const res = await fetch(`${BACKEND_URL}/api/subscription/me`, {
                credentials: 'include'
            });
            if (!res.ok) return null;
            return await res.json();
        } catch (err) {
            console.error('❌ [PADDLE] Could not fetch subscription:', err);
            return null;
        }
    }

    // ══════════════════════════════════════════════════════
    //  EXPOSE GLOBALLY
    // ══════════════════════════════════════════════════════
    window.SkylinePaddle = {
        openCheckout,
        getSubscription,
        showToast
    };

    console.log('✅ [PADDLE] paddleCheckout.js loaded');
})();
