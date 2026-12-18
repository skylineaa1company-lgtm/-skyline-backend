'use strict';

// flwRoutes.js — Skyline × Flutterwave payments (v1: one-time plan months + credit packs).
//
// Security model (the "powerful and safe" bar):
//   1. Webhook auth: 'verif-hash' header compared timing-safe against FLW_WEBHOOK_SECRET_HASH.
//   2. The browser redirect is DISPLAY-ONLY — grants happen only after Flutterwave's
//      verify API confirms the payment server-to-server.
//   3. Amount + currency must match the server-side price table (else status 'mismatch').
//   4. Idempotent: unique txRef + status gate — duplicate verifies/webhooks are no-ops.
//   5. Nothing (amounts, currency, userId, pricing) is trusted from the client beyond
//      choosing WHICH product to buy.

const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { resolveUserId } = require('./auth');
const User = require('./User');
const FlwTransaction = require('./FlwTransaction');
const { CURRENCIES, NGN_PER_USD, PLANS, PACKS, planPrice, packPrice } = require('./flwPrices');
const flw = require('./flwClient');

const PACK_VALIDITY_DAYS = 90; // mirrors User.grantCreditPack
const PLAN_DURATION_DAYS = 30;

function requireUser(req, res, next) {
  const userId = resolveUserId(req);
  if (!userId) return res.status(401).json({ ok: false, error: 'Not authenticated' });
  req.authUserId = userId;
  return next();
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ''));
  const bufB = Buffer.from(String(b || ''));
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// ── Fulfillment — the single place money turns into value ────────────────────
async function fulfillTransaction(tx, verified) {
  if (tx.status === 'fulfilled') return { granted: true, already: true };
  if (tx.status === 'mismatch') return { granted: false, reason: 'mismatch' };

  const verifiedStatus = String((verified && verified.status) || '');
  if (verifiedStatus !== 'successful') {
    tx.status = 'failed';
    tx.rawStatus = verifiedStatus;
    await tx.save();
    return { granted: false, reason: 'payment_' + (verifiedStatus || 'unknown') };
  }

  const amountOk = Math.abs(Number(verified.amount) - Number(tx.amount)) < 0.01;
  const currencyOk = String(verified.currency || '').toUpperCase() === tx.currency;
  if (!amountOk || !currencyOk) {
    tx.status = 'mismatch';
    tx.rawStatus = verifiedStatus;
    await tx.save();
    console.error('[FLW] MISMATCH — refusing to grant', {
      txRef: tx.txRef, expected: { amount: tx.amount, currency: tx.currency },
      got: { amount: verified.amount, currency: verified.currency }
    });
    return { granted: false, reason: 'mismatch' };
  }

  const user = await User.findById(tx.userId);
  if (!user) {
    // Keep the transaction pending so a later retry (webhook) can still fulfill.
    console.error('[FLW] user missing for tx', tx.txRef);
    return { granted: false, reason: 'user_missing' };
  }

  const now = new Date();
  if (tx.type === 'plan') {
    const VALID_TIERS = ['starter', 'growth', 'agency'];
    const tier = VALID_TIERS.includes(tx.tier) ? tx.tier : 'starter';

    // Fair-switch: unused monthly credits NEVER vanish. If the new tier's monthly
    // allowance is smaller (downgrade), the leftover moves into the credit-pack
    // balance (90-day validity) so the customer keeps everything they paid for.
    const CREDIT_LIMITS = { free: 10, starter: 50, growth: 150, agency: 430 };
    const state = user.getCreditState(now);
    const newLimit = CREDIT_LIMITS[tier] || CREDIT_LIMITS.starter;
    const oldRemaining = Number(state.monthlyRemaining) || 0;
    const overflow = Math.max(0, oldRemaining - newLimit);
    if (overflow > 0) {
      const stillValid = user.bonusExpiresAt && user.bonusExpiresAt > now;
      user.bonusCredits = (stillValid ? (user.bonusCredits || 0) : 0) + overflow;
      const keepExpiry = stillValid ? new Date(user.bonusExpiresAt) : null;
      const newExpiry = new Date(now.getTime() + PACK_VALIDITY_DAYS * 24 * 60 * 60 * 1000);
      user.bonusExpiresAt = (keepExpiry && keepExpiry > newExpiry) ? keepExpiry : newExpiry;
      console.log(`[FLW] fair-switch: ${overflow} unused monthly credits moved to pack balance for ${user.email}`);
    }

    // One-time 30-day purchase; buying while active stacks on top of remaining time.
    const base = (user.subscriptionEndDate && user.subscriptionEndDate > now)
      ? new Date(user.subscriptionEndDate)
      : now;
    user.subscriptionTier = tier;
    user.subscriptionEndDate = new Date(base.getTime() + PLAN_DURATION_DAYS * 24 * 60 * 60 * 1000);
    user.resetCreditPeriod(now); // fresh monthly allowance with the purchase
  } else if (tx.type === 'pack') {
    const credits = Number(tx.credits) || 0;
    const stillValid = user.bonusExpiresAt && user.bonusExpiresAt > now;
    user.bonusCredits = (stillValid ? (user.bonusCredits || 0) : 0) + credits;
    user.bonusExpiresAt = new Date(now.getTime() + PACK_VALIDITY_DAYS * 24 * 60 * 60 * 1000);
  }

  if (!Array.isArray(user.paymentHistory)) user.paymentHistory = [];
  if (!user.paymentHistory.some(h => h.txRef === tx.txRef)) {
    user.paymentHistory.push({
      txRef: tx.txRef,
      amount: tx.amount,
      currency: tx.currency,
      status: 'successful',
      paidAt: now,
      subscriptionEndDate: user.subscriptionEndDate,
      type: tx.type === 'plan' ? 'subscription' : 'credit_pack'
    });
  }
  await user.save();

  tx.status = 'fulfilled';
  tx.fulfilledAt = now;
  tx.flwId = String((verified && verified.id) || '');
  tx.rawStatus = verifiedStatus;
  await tx.save();

  console.log(`[FLW] fulfilled ${tx.type} ${tx.tier || tx.packId} for ${user.email} (${tx.amount} ${tx.currency})`);
  return { granted: true };
}

// ── POST /api/payments/flw/checkout — create a hosted-checkout session ───────
router.post('/checkout', requireUser, async (req, res) => {
  try {
    if (!flw.flwEnabled()) return res.status(403).json({ ok: false, error: 'PAYMENTS_DISABLED' });

    const { type, tier, packId, currency, redirectUrl } = req.body || {};
    const cur = String(currency || '').toUpperCase();
    if (!CURRENCIES.includes(cur)) return res.status(400).json({ ok: false, error: 'INVALID_CURRENCY' });

    let price = null;
    let credits = 0;
    let metaTier = '';
    let metaPack = '';
    if (type === 'plan') {
      price = planPrice(tier, cur);
      metaTier = String(tier || '').toLowerCase();
      if (!price) return res.status(400).json({ ok: false, error: 'INVALID_PLAN' });
    } else if (type === 'pack') {
      price = packPrice(packId, cur);
      metaPack = String(packId || '').toLowerCase();
      credits = price ? price.credits : 0;
      if (!price) return res.status(400).json({ ok: false, error: 'INVALID_PACK' });
    } else {
      return res.status(400).json({ ok: false, error: 'INVALID_TYPE' });
    }

    const user = await User.findById(req.authUserId).select('_id email fullName username');
    if (!user) return res.status(401).json({ ok: false, error: 'Not authenticated' });

    const txRef = `skyline_${type}_${String(req.authUserId).slice(-8)}_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
    await FlwTransaction.create({
      txRef,
      userId: req.authUserId,
      type,
      tier: metaTier,
      packId: metaPack,
      credits,
      amount: price.amount,
      currency: cur
    });

    // Redirect target: only the app's own origins are honored.
    let base = String(redirectUrl || '');
    const allowed = /^(https?:\/\/)/i.test(base) &&
      (base.includes('localhost') || base.includes('skylinehq.app') || base.includes('vercel.app') || base.includes('skylineai-app'));
    if (!allowed) base = 'https://www.skylinehq.app/Plan.html'; // always return to the site, never the API host
    const sep = base.includes('?') ? '&' : '?';
    const redirect = `${base}${sep}flw=1&tx_ref=${encodeURIComponent(txRef)}`;

    console.log('[FLW] checkout created', { txRef, type, currency: cur, amount: price.amount, redirect });
    const link = await flw.createPaymentLink({
      txRef,
      amount: price.amount,
      currency: cur,
      email: user.email,
      fullName: user.fullName || user.username || '',
      redirectUrl: redirect,
      meta: { userId: String(req.authUserId), type, tier: metaTier, packId: metaPack }
    });

    return res.json({ ok: true, link, txRef, amount: price.amount, currency: cur, credits });
  } catch (err) {
    console.error('[FLW] checkout error:', err && err.message ? err.message : err);
    const notConfigured = err && err.code === 'FLW_NOT_CONFIGURED';
    return res.status(notConfigured ? 503 : 500).json({ ok: false, error: notConfigured ? 'PAYMENTS_NOT_CONFIGURED' : 'CHECKOUT_FAILED' });
  }
});

// ── POST /api/payments/flw/verify — confirm a payment (display path) ─────────
router.post('/verify', requireUser, async (req, res) => {
  try {
    const { txRef } = req.body || {};
    const tx = await FlwTransaction.findOne({ txRef: String(txRef || '') });
    if (!tx) return res.status(404).json({ ok: false, error: 'TRANSACTION_NOT_FOUND' });
    if (String(tx.userId) !== String(req.authUserId)) return res.status(404).json({ ok: false, error: 'TRANSACTION_NOT_FOUND' });

    if (tx.status === 'fulfilled') {
      return res.json({ ok: true, status: 'fulfilled', granted: true, already: true, type: tx.type, tier: tx.tier, packId: tx.packId, credits: tx.credits });
    }

    const v = await flw.verifyByTxRef(tx.txRef);
    if (!v.ok) return res.status(502).json({ ok: false, error: 'VERIFY_FAILED' });

    const outcome = await fulfillTransaction(tx, v.data);
    return res.json({
      ok: true,
      status: tx.status,
      granted: outcome.granted === true,
      already: outcome.already === true,
      reason: outcome.reason || undefined,
      type: tx.type,
      tier: tx.tier,
      packId: tx.packId,
      credits: tx.credits
    });
  } catch (err) {
    console.error('[FLW] verify error:', err && err.message ? err.message : err);
    return res.status(500).json({ ok: false, error: 'VERIFY_FAILED' });
  }
});

// ── POST /api/payments/flw/webhook — the reliable twin (async events) ────────
router.post('/webhook', async (req, res) => {
  try {
    const expected = String(process.env.FLW_WEBHOOK_SECRET_HASH || '');
    const received = req.get('verif-hash') || '';
    if (!expected || !timingSafeEqualStr(received, expected)) {
      return res.status(401).send('Invalid hash');
    }

    const event = req.body || {};
    const data = event.data || {};
    const txRef = String(data.tx_ref || '');
    if (!txRef) return res.status(200).send('ignored');

    const tx = await FlwTransaction.findOne({ txRef });
    if (!tx) return res.status(200).send('unknown tx_ref');
    if (tx.status === 'fulfilled') return res.status(200).send('already fulfilled');

    // Even with a valid webhook signature, Flutterwave's verify API is the source of truth.
    const v = await flw.verifyByTxRef(txRef);
    if (!v.ok) return res.status(500).send('verify failed — retry');

    await fulfillTransaction(tx, v.data);
    return res.status(200).send('ok');
  } catch (err) {
    console.error('[FLW] webhook error:', err && err.message ? err.message : err);
    return res.status(500).send('error — retry');
  }
});

// ── GET /api/payments/flw/status/:txRef — day-one monitoring ─────────────────
router.get('/status/:txRef', requireUser, async (req, res) => {
  try {
    const tx = await FlwTransaction.findOne({ txRef: String(req.params.txRef || '') });
    if (!tx || String(tx.userId) !== String(req.authUserId)) {
      return res.status(404).json({ ok: false, error: 'TRANSACTION_NOT_FOUND' });
    }
    return res.json({
      ok: true,
      txRef: tx.txRef,
      status: tx.status,
      type: tx.type,
      tier: tx.tier,
      packId: tx.packId,
      credits: tx.credits,
      amount: tx.amount,
      currency: tx.currency,
      createdAt: tx.createdAt,
      fulfilledAt: tx.fulfilledAt
    });
  } catch (err) {
    console.error('[FLW] status error:', err && err.message ? err.message : err);
    return res.status(500).json({ ok: false, error: 'STATUS_FAILED' });
  }
});

// ── GET /api/payments/flw/prices — public display prices (single source of truth) ──
router.get('/prices', (req, res) => {
  res.json({ ok: true, currencies: CURRENCIES, ngNPerUsd: NGN_PER_USD, plans: PLANS, packs: PACKS });
});

module.exports = router;
