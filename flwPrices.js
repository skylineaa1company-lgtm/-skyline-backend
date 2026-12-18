'use strict';

// ── Skyline × Flutterwave price tables (ACCEPTED) ────────────────────────────
// USD is the price of record. NGN amounts are pegged at NGN_PER_USD (buffered
// above market to absorb devaluation) and rounded to clean figures.
// To re-peg later: update the NGN column to USD x the new rate.

const CURRENCIES = ['NGN', 'USD'];
const NGN_PER_USD = 1500;

// One-time 30-day plan purchases (v1 — no auto-renew; renewal is an explicit buy).
const PLANS = {
  starter: { label: 'Starter', USD: 39, NGN: 59000, monthlyCredits: 50 },
  growth: { label: 'Growth', USD: 99, NGN: 149000, monthlyCredits: 150 },
  agency: { label: 'Agency', USD: 249, NGN: 375000, monthlyCredits: 430 }
};

// Credit packs — bonus credits, valid 90 days, stack on any unexpired balance.
const PACKS = {
  small: { label: 'Small pack', credits: 30, USD: 25, NGN: 38000 },
  classic: { label: 'Classic pack', credits: 75, USD: 59, NGN: 89000 },
  pro: { label: 'Pro pack', credits: 200, USD: 139, NGN: 209000 },
  max: { label: 'Max pack', credits: 500, USD: 329, NGN: 495000 }
};

function planPrice(tier, currency) {
  const key = String(tier || '').toLowerCase();
  const cur = String(currency || '').toUpperCase();
  const plan = PLANS[key];
  if (!plan || !CURRENCIES.includes(cur)) return null;
  return { amount: plan[cur], currency: cur, label: plan.label, monthlyCredits: plan.monthlyCredits };
}

function packPrice(packId, currency) {
  const key = String(packId || '').toLowerCase();
  const cur = String(currency || '').toUpperCase();
  const pack = PACKS[key];
  if (!pack || !CURRENCIES.includes(cur)) return null;
  return { amount: pack[cur], currency: cur, label: pack.label, credits: pack.credits };
}

module.exports = { CURRENCIES, NGN_PER_USD, PLANS, PACKS, planPrice, packPrice };
