// SearchHistory.js
'use strict';

const mongoose = require('mongoose');

const SearchHistorySchema = new mongoose.Schema(
  {
  userId: { type: String, default: null, index: true },
    job_id: {
      type: String,
      required: true,
      unique: true,
      index: true
    },

    user_id: {
      type: String,
      required: true,
      index: true
    },

    plan_id: {
      type: String,
      default: 'free'
    },

    status: {
      type: String,
      enum: [
        'queued',
        'processing',
        'completed',
        'failed',
        'rejected'
      ],
      default: 'queued'
    },

    raw_brief: {
      type: String,
      required: true,
      trim: true
    },

    parsed_brief: {
      industry: String,

      location: {
        city: String,
        country: String
      },

      company_size: {
        min_employees: Number,
        max_employees: Number
      },

      target_count: Number,

      exclusions: [String]
    },

    extraction_method: {
      type: String,
      enum: ['rules', 'ai']
    },

    extraction_confidence: String,

    matched_terms: {
      type: mongoose.Schema.Types.Mixed,
      default: {}
    },

    safety: {
      decision: String,
      reason: String
    },

    pipeline_version: String,

    schema_version: String,

    created_at: {
      type: Date,
      default: Date.now
    },

    updated_at: {
      type: Date,
      default: Date.now
    }
  },
  {
    versionKey: false
  }
);

SearchHistorySchema.index(
  { job_id: 1 },
  { unique: true }
);

SearchHistorySchema.index(
  { user_id: 1, created_at: -1 }
);

module.exports = mongoose.model(
  'SearchHistory',
  SearchHistorySchema
);
