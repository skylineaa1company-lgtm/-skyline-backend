'use strict';

const mongoose = require('mongoose');

const TemplateUsageSchema = new mongoose.Schema({
  jobId: { type: String, required: true, unique: true, index: true },
  userId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  templateId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  templateVersion: { type: Number, required: true, default: 1 },
  companiesDelivered: { type: Number, default: 0, min: 0 },
  averageCoveragePct: { type: Number, default: null, min: 0, max: 100 },
  completedAt: { type: Date, default: Date.now }
}, { versionKey: false });

TemplateUsageSchema.index({ userId: 1, templateId: 1, completedAt: -1 });

module.exports = mongoose.models.TemplateUsage || mongoose.model('TemplateUsage', TemplateUsageSchema);
