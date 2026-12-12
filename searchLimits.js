// searchLimits.js — Credit quota enforcement middleware
// v5.3 — Calculates dynamic budget per search to prevent API waste.
'use strict';

const User = require('./User');
const { resolveUserId } = require('./auth');

const MAX_COMPANIES_PER_SEARCH = 10;

/**
 * Pre-flight check. Rejects with 429 if no credits remain.
 * Attaches req.searchUser, req.searchState, and req.creditBudget.
 */
async function enforceSearchLimit(req, res, next) {
  try {
    const uid = resolveUserId(req);
    if (!uid) {
      return res.status(401).json({ ok: false, error: 'Not authenticated' });
    }

    const user = await User.findById(uid);
    if (!user) {
      return res.status(401).json({ ok: false, error: 'User not found' });
    }

    const state = user.getCreditState();

    // Persist a lazy month rollover so the counter is accurate
    if (state.used !== user.creditsUsed ||
        String(state.periodStart) !== String(user.creditPeriodStart)) {
      user.creditsUsed = state.used;
      user.creditPeriodStart = state.periodStart;
      await user.save();
    }

    if (state.totalRemaining <= 0) {
      // ── Blocked ──
      let message;
      if (state.tier === 'free') {
        message = 'Your free credits are used up. Upgrade to continue researching.';
      } else if (state.packExpired) {
        message = 'Your credit pack has expired. Buy a new pack or upgrade your plan.';
      } else {
        const resetText = state.resetsAt
          ? ` Resets ${state.resetsAt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}.`
          : '';
        message = `You've used all ${state.limit} credits this month.${resetText}`;
      }

      return res.status(429).json({
        ok: false,
        error: 'CREDIT_LIMIT_REACHED',
        message,
        tier: state.tier,
        creditsUsed: state.used,
        creditLimit: state.limit,
        bonusCredits: state.packRemaining,
        resetsAt: state.resetsAt,
        upgradeUrl: '/Plan.html'
      });
    }

    // ── Calculate Effective Budget for THIS Search ──
    // Rule: Min(User Balance, Hard Cap 10)
    const availableCredits = state.totalRemaining;
    const effectiveTarget = Math.min(availableCredits, MAX_COMPANIES_PER_SEARCH);

    req.searchUser = user;
    req.searchState = state;
    req.creditBudget = effectiveTarget; 
    
    console.log(`[searchLimits] User ${uid} budget set: Available=${availableCredits}, Target=${effectiveTarget}`);
    return next();

  } catch (err) {
    console.error('[searchLimits] error:', err?.message || err);
    return res.status(500).json({ ok: false, error: 'Could not verify your credit allowance. Please try again.' });
  }
}

module.exports = { enforceSearchLimit };
