'use strict';

// flwClient.js — minimal Flutterwave v3 API client (checkout + verification).
// Test mode vs live is just which key you provide (FLW_SECRET_KEY) — the API
// endpoint is the same. Nothing here trusts the client: amounts, currency and
// fulfillment always round-trip through Flutterwave's servers.

const FLW_API = 'https://api.flutterwave.com/v3';

function secretKey() { return String(process.env.FLW_SECRET_KEY || ''); }

function flwMode() {
  return String(process.env.FLW_MODE || 'test').toLowerCase() === 'live' ? 'live' : 'test';
}

function flwEnabled() {
  return String(process.env.FLW_ENABLED || 'true').toLowerCase() !== 'false' && !!secretKey();
}

async function flwFetch(path, { method = 'GET', body = null, timeoutMs = 20000 } = {}) {
  const key = secretKey();
  if (!key) {
    const err = new Error('FLW_SECRET_KEY not configured');
    err.code = 'FLW_NOT_CONFIGURED';
    throw err;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(FLW_API + path, {
      method,
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal
    });
    const json = await res.json().catch(() => ({}));
    return { httpStatus: res.status, ...json };
  } finally {
    clearTimeout(timer);
  }
}

// POST /v3/payments — returns the hosted-checkout link the user is redirected to.
async function createPaymentLink({ txRef, amount, currency, email, fullName, redirectUrl, meta }) {
  const res = await flwFetch('/payments', {
    method: 'POST',
    body: {
      tx_ref: txRef,
      amount,
      currency,
      redirect_url: redirectUrl,
      customer: { email, name: fullName || '' },
      customizations: { title: 'Skyline AI', description: 'Skyline plan or company credits' },
      meta: meta || {}
    }
  });
  const link = res && res.data && res.data.link;
  if (!link) {
    const err = new Error((res && res.message) || 'Flutterwave checkout could not be created');
    err.code = 'FLW_CHECKOUT_FAILED';
    err.detail = res;
    throw err;
  }
  return link;
}

// GET /v3/transactions/verify_by_reference — the only source of truth for a payment.
async function verifyByTxRef(txRef) {
  const res = await flwFetch('/transactions/verify_by_reference?tx_ref=' + encodeURIComponent(txRef));
  const data = res && res.data;
  if (!data) return { ok: false, detail: res };
  return { ok: true, data };
}

module.exports = { flwEnabled, flwMode, createPaymentLink, verifyByTxRef };
