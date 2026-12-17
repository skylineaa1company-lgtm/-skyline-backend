'use strict';

const mongoose = require('mongoose');

const TemplateReportSchema = new mongoose.Schema({
  reporterId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  templateId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  reason: {
    type: String,
    enum: ['private_information', 'misleading_claim', 'copyright', 'spam', 'other'],
    required: true
  },
  details: { type: String, default: '', trim: true, maxlength: 1000 },
  status: { type: String, enum: ['open', 'reviewed', 'dismissed', 'actioned'], default: 'open', index: true },
  createdAt: { type: Date, default: Date.now },
  reviewedAt: { type: Date, default: null },
  reviewerId: { type: mongoose.Schema.Types.ObjectId, default: null }
}, { versionKey: false });

TemplateReportSchema.index({ reporterId: 1, templateId: 1 }, { unique: true });

module.exports = mongoose.models.TemplateReport || mongoose.model('TemplateReport', TemplateReportSchema);
