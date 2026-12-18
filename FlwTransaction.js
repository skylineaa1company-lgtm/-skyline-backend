'use strict';

const mongoose = require('mongoose');

// One document per Flutterwave checkout attempt. txRef is the idempotency key:
// fulfillment flips status pending -> fulfilled exactly once, no matter how many
// verify calls or webhook retries arrive.
const FlwTransactionSchema = new mongoose.Schema({
  txRef: { type: String, required: true, unique: true, index: true },
  userId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  type: { type: String, enum: ['plan', 'pack'], required: true },
  tier: { type: String, default: '' },
  packId: { type: String, default: '' },
  credits: { type: Number, default: 0, min: 0 },
  amount: { type: Number, required: true, min: 0 },
  currency: { type: String, enum: ['NGN', 'USD'], required: true },
  status: { type: String, enum: ['pending', 'fulfilled', 'failed', 'mismatch'], default: 'pending', index: true },
  flwId: { type: String, default: '' },
  rawStatus: { type: String, default: '' },
  fulfilledAt: { type: Date, default: null }
}, { timestamps: true, versionKey: false });

module.exports = mongoose.models.FlwTransaction || mongoose.model('FlwTransaction', FlwTransactionSchema);
