// SearchHistory.js — Mongoose model for user search history
'use strict';

const mongoose = require('mongoose');

const SearchHistorySchema = new mongoose.Schema({
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
        index: true,
    },
    query: {
        type: String,
        required: true,
        trim: true,
        maxlength: 500,
    },
    createdAt: {
        type: Date,
        default: Date.now,
    },
    // ✅ NEW FIELDS FOR PIPELINE TRACKING
    status: {
        type: String,
        enum: ['completed', 'failed', 'budget_limited', 'processing'],
        default: 'processing',
    },
    creditsUsed: {
        type: Number,
        default: 0,
    },
    pipelineStages: {
        type: Map,
        of: Date, // e.g., { "DISCOVERING": Date, "FILTERING": Date }
        default: {},
    },
    resultStats: {
        validLeads: { type: Number, default: 0 },
        totalCandidates: { type: Number, default: 0 },
        roundsExecuted: { type: Number, default: 0 },
    },
});

// Compound index for fast "recent searches for this user" queries
SearchHistorySchema.index({ userId: 1, createdAt: -1 });

// Compound index to upsert by (userId + query) without duplicates
SearchHistorySchema.index({ userId: 1, query: 1 }, { unique: true });

module.exports = mongoose.model('SearchHistory', SearchHistorySchema);
