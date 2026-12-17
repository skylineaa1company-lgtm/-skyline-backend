'use strict';

const mongoose = require('mongoose');
const User = require('./User');
const TemplateUnlock = require('./TemplateUnlock');
const MarketplaceLedger = require('./MarketplaceLedger');
const Template = require('./Template');

const MILLI_PER_CREDIT = 1000;
const REWARD_VALIDITY_DAYS = User.PACK_VALIDITY_DAYS || 90;
// Creator share of paid template unlocks, in basis points (7000 = 70% creator /
// 30% platform — marketplace standard, chosen for the launch). Operators can
// override with MARKETPLACE_CREATOR_REWARD_BPS; set it to 0 to disable paid
// unlocks entirely (fail closed).
const CREATOR_REWARD_BPS = process.env.MARKETPLACE_CREATOR_REWARD_BPS === undefined
  ? 7000
  : Number(process.env.MARKETPLACE_CREATOR_REWARD_BPS);
if (!Number.isInteger(CREATOR_REWARD_BPS) || CREATOR_REWARD_BPS < 0 || CREATOR_REWARD_BPS > 10000) {
  throw new Error('MARKETPLACE_CREATOR_REWARD_BPS must be an integer from 0 to 10000.');
}

async function inTransaction(work) {
  const session = await mongoose.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      result = await work(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}

function publicUsage(user) {
  const state = user.getCreditState();
  return {
    tier: state.tier,
    used: state.used,
    limit: state.limit,
    totalRemaining: state.totalRemaining,
    packRemaining: state.packRemaining,
    resetsAt: state.resetsAt,
    creditsUsed: state.used,
    creditLimit: state.limit,
    remaining: state.totalRemaining,
    bonusCredits: state.packRemaining,
    creatorRewardRemainderMilli: Number(user.marketplaceRewardMilliCredits || 0)
  };
}

async function debitCredits({ userId, amount, entryKey, type = 'research_charge', templateId = null, note = '' }) {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new TypeError('Credit amount must be a positive integer.');
  if (typeof entryKey !== 'string' || !entryKey || entryKey.length > 180) throw new TypeError('A valid idempotency key is required.');

  try {
    return await inTransaction(async session => {
    const prior = await MarketplaceLedger.findOne({ entryKey }).session(session).lean();
    if (prior) {
      const user = await User.findById(userId).session(session);
      return { ok: true, alreadyApplied: true, usage: user ? publicUsage(user) : null };
    }

    const user = await User.findById(userId).session(session);
    if (!user) return { ok: false, reason: 'user_not_found' };
    const state = user.getCreditState();
    if (state.totalRemaining < amount) {
      return { ok: false, reason: 'insufficient_credits', usage: publicUsage(user) };
    }

    user.consumeCredits(amount);
    await user.save({ session });
    await MarketplaceLedger.create([{
      entryKey,
      userId,
      beneficiary: 'buyer',
      templateId,
      type,
      creditsMilli: -amount * MILLI_PER_CREDIT,
      note: String(note || '').slice(0, 240)
    }], { session });

    return { ok: true, usage: publicUsage(user) };
    });
  } catch (err) {
    if (err?.code === 11000) {
      const prior = await MarketplaceLedger.findOne({ entryKey }).lean();
      if (prior) {
        const user = await User.findById(userId);
        return { ok: true, alreadyApplied: true, usage: user ? publicUsage(user) : null };
      }
    }
    throw err;
  }
}

/**
 * Unlock + debit + creator reward + platform accounting are one Mongo transaction.
 * Published templates are immutable; the unlock therefore points to a stable template version.
 */
async function unlockTemplate({ userId, template }) {
  const templateId = String(template._id);
  const entryKey = `template-unlock:${userId}:${templateId}`;

  try {
    return await inTransaction(async session => {
    const existing = await TemplateUnlock.findOne({ userId, templateId }).session(session).lean();
    if (existing) {
      const user = await User.findById(userId).session(session);
      return { ok: true, alreadyUnlocked: true, unlock: existing, usage: user ? publicUsage(user) : null };
    }

    if (String(template.ownerId) === String(userId)) {
      return { ok: false, reason: 'cannot_unlock_own_template' };
    }

    const buyer = await User.findById(userId).session(session);
    if (!buyer) return { ok: false, reason: 'user_not_found' };

    const cost = Number(template.priceCredits || 0);
    if (!Number.isSafeInteger(cost) || cost < 0 || cost > 50) {
      return { ok: false, reason: 'invalid_template_price' };
    }

    if (cost > 0 && CREATOR_REWARD_BPS <= 0) {
      return { ok: false, reason: 'paid_unlocks_not_configured' };
    }

    if (cost > 0) {
      const state = buyer.getCreditState();
      if (state.totalRemaining < cost) {
        return { ok: false, reason: 'insufficient_credits', usage: publicUsage(buyer) };
      }
      buyer.consumeCredits(cost);
      await buyer.save({ session });
    }

    const [unlock] = await TemplateUnlock.create([{
      userId,
      templateId,
      templateVersion: Number(template.version || 1),
      creditsCharged: cost,
      idempotencyKey: entryKey
    }], { session });

    if (cost > 0) {
      const creatorShareMilli = Math.floor(cost * MILLI_PER_CREDIT * CREATOR_REWARD_BPS / 10000);
      const platformShareMilli = cost * MILLI_PER_CREDIT - creatorShareMilli;

      await MarketplaceLedger.create([{
        entryKey: `${entryKey}:buyer`, userId, beneficiary: 'buyer', templateId, unlockId: unlock._id,
        type: 'buyer_unlock_debit', creditsMilli: -cost * MILLI_PER_CREDIT, note: 'Paid template unlock'
      }], { session });

      await MarketplaceLedger.create([{
        entryKey: `${entryKey}:platform`, userId: null, beneficiary: 'platform', templateId, unlockId: unlock._id,
        type: 'platform_share', creditsMilli: platformShareMilli, note: 'Marketplace platform share'
      }], { session });

      const creator = await User.findById(template.ownerId).session(session);
      if (!creator) throw new Error('Template creator account no longer exists.');
      const accumulated = Number(creator.marketplaceRewardMilliCredits || 0) + creatorShareMilli;
      const wholeCredits = Math.floor(accumulated / MILLI_PER_CREDIT);
      creator.marketplaceRewardMilliCredits = accumulated % MILLI_PER_CREDIT;
      if (wholeCredits > 0) {
        const now = new Date();
        creator.bonusCredits = Number(creator.bonusCredits || 0) + wholeCredits;
        const rewardExpiry = new Date(now.getTime() + REWARD_VALIDITY_DAYS * 24 * 60 * 60 * 1000);
        if (!creator.bonusExpiresAt || creator.bonusExpiresAt < rewardExpiry) creator.bonusExpiresAt = rewardExpiry;
      }
      await creator.save({ session });

      await MarketplaceLedger.create([{
        entryKey: `${entryKey}:creator`, userId: creator._id, beneficiary: 'creator', templateId, unlockId: unlock._id,
        type: 'creator_reward_accrual', creditsMilli: creatorShareMilli, note: 'Creator reward accrued as Skyline credits'
      }], { session });
    }

    await Template.updateOne({ _id: templateId }, { $inc: { 'metrics.unlocks': 1 } }, { session });
    const refreshedBuyer = await User.findById(userId).session(session);
    return { ok: true, alreadyUnlocked: false, unlock: unlock.toObject(), usage: refreshedBuyer ? publicUsage(refreshedBuyer) : null };
    });
  } catch (err) {
    if (err?.code === 11000) {
      const existing = await TemplateUnlock.findOne({ userId, templateId }).lean();
      if (existing) {
        const buyer = await User.findById(userId);
        return { ok: true, alreadyUnlocked: true, unlock: existing, usage: buyer ? publicUsage(buyer) : null };
      }
    }
    throw err;
  }
}

async function getUsage(userId) {
  const user = await User.findById(userId);
  return user ? publicUsage(user) : null;
}

/**
 * Buyer protection: refunds every paid unlock of a template that was taken
 * down (unpublished / archived / rejected after publication). Idempotent via
 * ledger entry keys — safe to call more than once.
 */
async function refundTemplateUnlocks({ templateId, reason = 'template_taken_down' }) {
  const unlocks = await TemplateUnlock.find({ templateId, creditsCharged: { $gt: 0 } }).lean();
  let refunded = 0;
  for (const unlock of unlocks) {
    const entryKey = `template-refund:${String(unlock._id)}`;
    try {
      await inTransaction(async session => {
        const prior = await MarketplaceLedger.findOne({ entryKey }).session(session).lean();
        if (prior) return;

        const buyer = await User.findById(unlock.userId).session(session);
        if (!buyer) return;
        buyer.refundCredits(Number(unlock.creditsCharged));
        await buyer.save({ session });
        await MarketplaceLedger.create([{
          entryKey,
          userId: buyer._id,
          beneficiary: 'buyer',
          templateId,
          unlockId: unlock._id,
          type: 'buyer_unlock_refund',
          creditsMilli: Number(unlock.creditsCharged) * MILLI_PER_CREDIT,
          note: `Buyer protection refund — ${String(reason).slice(0, 120)}`
        }], { session });

        // Reverse any creator reward accrual tied to this unlock.
        const accrual = await MarketplaceLedger.findOne({
          entryKey: `template-unlock:${String(unlock.userId)}:${String(templateId)}:creator`,
          type: 'creator_reward_accrual'
        }).session(session).lean();
        if (accrual && Number(accrual.creditsMilli) > 0) {
          const creator = await User.findById(accrual.userId).session(session);
          if (creator) {
            let left = Number(accrual.creditsMilli);
            const fromMilli = Math.min(Number(creator.marketplaceRewardMilliCredits || 0), left);
            creator.marketplaceRewardMilliCredits = Number(creator.marketplaceRewardMilliCredits || 0) - fromMilli;
            left -= fromMilli;
            if (left > 0) {
              const whole = Math.ceil(left / MILLI_PER_CREDIT);
              creator.bonusCredits = Math.max(0, Number(creator.bonusCredits || 0) - whole);
            }
            await creator.save({ session });
            await MarketplaceLedger.create([{
              entryKey: `${entryKey}:creator-clawback`,
              userId: creator._id,
              beneficiary: 'creator',
              templateId,
              unlockId: unlock._id,
              type: 'creator_reward_clawback',
              creditsMilli: -Number(accrual.creditsMilli),
              note: `Creator reward reversed — ${String(reason).slice(0, 100)}`
            }], { session });
          }
        }
      });
      refunded += 1;
    } catch (err) {
      console.error('[RefundTemplateUnlocks]', err?.message || err);
    }
  }
  return { ok: true, refunded, total: unlocks.length };
}

module.exports = { debitCredits, unlockTemplate, getUsage, refundTemplateUnlocks, MILLI_PER_CREDIT };
