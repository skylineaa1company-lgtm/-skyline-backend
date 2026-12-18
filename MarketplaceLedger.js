'use strict';

const mongoose = require('mongoose');

const MarketplaceLedgerSchema = new mongoose.Schema({
  entryKey: { type: String, required: true, unique: true, maxlength: 180 },
  userId: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
  beneficiary: { type: String, enum: ['buyer', 'creator', 'platform'], required: true },
  templateId: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
  unlockId: { type: mongoose.Schema.Types.ObjectId, default: null },
    type: {
    type: String,
    enum: ['buyer_unlock_debit', 'creator_reward_accrual', 'platform_share', 'unlock_refund', 'research_charge', 'buyer_unlock_refund', 'creator_reward_clawback', 'report_generation', 'outreach_generation'],
    required: true
  },
  // Milli-credit units support configurable creator shares without fractional-credit loss.
  creditsMilli: { type: Number, required: true, validate: Number.isSafeInteger },
  note: { type: String, default: '', maxlength: 240 },
  createdAt: { type: Date, default: Date.now, index: true }
}, { versionKey: false });

MarketplaceLedgerSchema.index({ userId: 1, createdAt: -1 });

module.exports = mongoose.models.MarketplaceLedger || mongoose.model('MarketplaceLedger', MarketplaceLedgerSchema);
