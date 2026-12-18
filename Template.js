'use strict';

const mongoose = require('mongoose');

const TemplateSchema = new mongoose.Schema({
  ownerId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  // Optional: provenance of a completed search run. Selection-derived templates
  // (created from hand-picked companies) carry no source job and store ''.
  sourceJobId: { type: String, default: '', select: false },
  title: { type: String, required: true, trim: true, maxlength: 100 },
  summary: { type: String, required: true, trim: true, maxlength: 500 },
  creatorDisplayName: { type: String, default: 'Skyline community member', trim: true, maxlength: 40 },
  tags: { type: [String], default: [], validate: v => Array.isArray(v) && v.length <= 8 },
  priceCredits: { type: Number, min: 0, max: 50, validate: Number.isInteger, default: 0 },
  status: {
    type: String,
    enum: ['pending_review', 'published', 'rejected', 'archived'],
    default: 'pending_review',
    index: true
  },
  // Only expose this after a free-template access or paid unlock.
  structuredIcp: { type: mongoose.Schema.Types.Mixed, required: true, select: false },
  criteriaPreview: { type: mongoose.Schema.Types.Mixed, required: true },
  version: { type: Number, default: 1, min: 1 },
  supersedesTemplateId: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
  publishedAt: { type: Date, default: null },
  reviewedAt: { type: Date, default: null },
  reviewerId: { type: mongoose.Schema.Types.ObjectId, default: null },
  reviewedByAi: { type: Boolean, default: false },
  reviewNote: { type: String, default: '', maxlength: 500 },
  // Skyline Autopilot: official "By Skyline" templates, published automatically
  // only after a live validation run delivered companies.
  isOfficial: { type: Boolean, default: false, index: true },
  autopilot: {
    validatedCount: { type: Number, default: 0, min: 0 },
    validatedAt: { type: Date, default: null },
    runId: { type: String, default: '' }
  },
  metrics: {
    unlocks: { type: Number, default: 0, min: 0 },
    completedRuns: { type: Number, default: 0, min: 0 },
    deliveredCompanies: { type: Number, default: 0, min: 0 },
    coverageTotal: { type: Number, default: 0, min: 0 },
    coverageSamples: { type: Number, default: 0, min: 0 },
    ratingTotal: { type: Number, default: 0, min: 0 },
    ratingCount: { type: Number, default: 0, min: 0 }
  }
}, { timestamps: true, versionKey: false });

TemplateSchema.index({ status: 1, publishedAt: -1 });
TemplateSchema.index({ status: 1, priceCredits: 1, 'metrics.completedRuns': -1 });
TemplateSchema.index({ title: 'text', summary: 'text', tags: 'text' });
TemplateSchema.index({ ownerId: 1, createdAt: -1 });
TemplateSchema.index({ status: 1, isOfficial: -1, publishedAt: -1 });

module.exports = mongoose.models.Template || mongoose.model('Template', TemplateSchema);
