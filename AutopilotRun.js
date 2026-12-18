'use strict';

const mongoose = require('mongoose');

// One document per Skyline Autopilot cycle (scheduled or manual). The log is an
// operator-facing breadcrumb trail; discarded[] explains why candidates were dropped.
const AutopilotRunSchema = new mongoose.Schema({
  trigger: { type: String, enum: ['schedule', 'manual'], default: 'schedule' },
  status: { type: String, enum: ['running', 'completed', 'failed', 'skipped'], default: 'running', index: true },
  startedAt: { type: Date, default: Date.now },
  finishedAt: { type: Date, default: null },
  candidates: { type: Number, default: 0, min: 0 },
  validationRuns: { type: Number, default: 0, min: 0 },
  validated: { type: Number, default: 0, min: 0 },
  published: { type: Number, default: 0, min: 0 },
  discarded: { type: [{ title: String, reason: String }], default: [] },
  log: { type: [String], default: [] },
  error: { type: String, default: '' }
}, { timestamps: false, versionKey: false });

AutopilotRunSchema.index({ startedAt: -1 });

module.exports = mongoose.models.AutopilotRun || mongoose.model('AutopilotRun', AutopilotRunSchema);
