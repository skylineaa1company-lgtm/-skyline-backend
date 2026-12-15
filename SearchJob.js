// SearchJob.js
// Mongoose model for active search jobs.
// Collection: searchjobs
// ✅ v2: adds searchBudget ledger + intelligence pipeline result slots.

'use strict';

const mongoose = require('mongoose');

const SearchJobSchema = new mongoose.Schema(
  {
    jobId: {
      type: String,
      required: true,
      unique: true,
      index: true
    },

    userId: {
      type: String,
      required: true,
      index: true
    },

    query: {
      type: String,
      required: true,
      trim: true
    },

    planId: {
      type: String,
      default: 'free'
    },

    status: {
      type: String,
      enum: [
        'queued',
        'processing',
        'ready',
        'needs_clarification',
        'needs_location',
        'completed',
        'failed',
        'rejected'
      ],
      default: 'queued'
    },

    pipelineVersion: {
      type: String,
      default: 'v1'
    },

    schemaVersion: {
      type: String,
      default: 'v1'
    },

    icp: {
      type: mongoose.Schema.Types.Mixed,
      default: {}
    },

    searchPlan: {
      type: mongoose.Schema.Types.Mixed,
      default: {}
    },

    discoveryResult: {
      type: mongoose.Schema.Types.Mixed,
      default: {}
    },

    deduplicationResult: {
      type: mongoose.Schema.Types.Mixed,
      default: {}
    },

    screeningResult: {
      type: mongoose.Schema.Types.Mixed,
      default: {}
    },

    researchResult: {
      type: mongoose.Schema.Types.Mixed,
      default: {}
    },

    contactEnrichmentResult: {
      type: mongoose.Schema.Types.Mixed,
      default: {}
    },

    profileBuilderResult: {
      type: mongoose.Schema.Types.Mixed,
      default: {}
    },

    validationResult: {
      type: mongoose.Schema.Types.Mixed,
      default: {}
    },

    // ═══════════════════════════════════════════
    // ✅ NEW v2: Hard search-budget ledger.
    // Written by SearchBudget.toJSON() after every phase
    // and at pipeline end. Lets you verify Tavily spend
    // from your own DB, independent of Tavily's dashboard.
    // ═══════════════════════════════════════════
    searchBudget: {
      type: mongoose.Schema.Types.Mixed,
      default: {}
    },

    // Actual model calls and token usage per stage for this run.
    leadGenUsage: {
      type: mongoose.Schema.Types.Mixed,
      default: null
    },

    // ✅ NEW v2: Smoke test results (zero-cost live-site filter)
    smokeTestResult: {
      type: mongoose.Schema.Types.Mixed,
      default: {}
    },

    // ✅ NEW v2: Contact & decision-maker rescue results
    contactRescueResult: {
      type: mongoose.Schema.Types.Mixed,
      default: {}
    },

    createdAt: {
      type: Date,
      default: Date.now
    },

    updatedAt: {
      type: Date,
      default: Date.now
    }
  },
  {
    versionKey: false,
    collection: 'searchjobs'
  }
);

SearchJobSchema.index(
  { jobId: 1 },
  { unique: true }
);

SearchJobSchema.index(
  { userId: 1, createdAt: -1 }
);

module.exports = mongoose.model(
  'SearchJob',
  SearchJobSchema,
  'searchjobs'
);
