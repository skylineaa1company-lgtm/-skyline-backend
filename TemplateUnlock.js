'use strict';

const mongoose = require('mongoose');

const TemplateUnlockSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  templateId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  templateVersion: { type: Number, required: true, default: 1 },
  creditsCharged: { type: Number, required: true, min: 0, max: 50 },
  unlockedAt: { type: Date, default: Date.now },
  idempotencyKey: { type: String, required: true, maxlength: 100 }
}, { versionKey: false });

TemplateUnlockSchema.index({ userId: 1, templateId: 1 }, { unique: true });
TemplateUnlockSchema.index({ userId: 1, unlockedAt: -1 });

module.exports = mongoose.models.TemplateUnlock || mongoose.model('TemplateUnlock', TemplateUnlockSchema);
