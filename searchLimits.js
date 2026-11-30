// searchLimits.js — search quota enforcement middleware
'use strict';

const User = require('./User');
const { resolveUserId } = require('./auth');

/**
 * Pre-flight quota check. Rejects with 429 + a structured payload
 * the frontend can render directly.
 *
 * NOTE: this does NOT increment usage. Increment must happen where
 * a search is confirmed successful (searchController).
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

    const state = user.getSearchState();

    // Persist a lazy month rollover so the counter is accurate
    if (state.used !== user.searchesUsed ||
        String(state.periodStart) !== String(user.searchPeriodStart)) {
      user.searchesUsed = state.used;
      user.searchPeriodStart = state.periodStart;
      await user.save();
    }

    if (state.totalRemaining > 0) {
      req.searchUser = user;
      req.searchState = state;
      return next();
    }

    // ── Blocked ──
    let message;
    if (state.tier === 'free') {
      message = 'Your free search is used up. Upgrade to continue researching.';
    } else if (state.packExpired) {
      message = 'Your credit pack has expired. Buy a new pack or upgrade your plan.';
    } else {
      const resetText = state.resetsAt
        ? ` Resets ${state.resetsAt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}.`
        : '';
      message = `You've used all ${state.limit} searches this month.${resetText}`;
    }

    return res.status(429).json({
      ok: false,
      error: 'SEARCH_LIMIT_REACHED',
      message,
      tier: state.tier,
      searchesUsed: state.used,
      searchLimit: state.limit,
      bonusSearches: state.packRemaining,
      resetsAt: state.resetsAt,
      upgradeUrl: '/Plan.html'
    });

  } catch (err) {
    console.error('[searchLimits] error:', err?.message || err);
    return res.status(500).json({ ok: false, error: 'Could not verify your search allowance. Please try again.' });
  }
}

module.exports = { enforceSearchLimit };
