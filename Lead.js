// Lead.js — Mongoose model for saved search results
// Auto-expires 90 days after creation via a MongoDB TTL index.
// No cron jobs needed — MongoDB deletes documents whose `expiresAt` has passed.

'use strict';

const mongoose = require('mongoose');

const TTL_DAYS = 90;
const TTL_SECONDS = TTL_DAYS * 24 * 60 * 60;

const CompanySchema = new mongoose.Schema({
    companyName:        { type: String, default: '', trim: true },
    companyInformation: { type: String, default: '' },
    email:              { type: String, default: null },
    emailStatus:        { type: String, default: null },   // 'verified' | 'predicted' | null
    phoneNumber:        { type: String, default: null },
    informationStatus:  { type: String, default: null },   // 'verified' | 'estimated' | null
    domain:             { type: String, default: null },
}, { _id: false });

const LeadSchema = new mongoose.Schema({
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
        index: true,
    },
    query: {
        type: String,
        required: true,
        trim: true,
    },
    companies: {
        type: [CompanySchema],
        default: [],
    },
    createdAt: {
        type: Date,
        default: Date.now,
        index: true,
    },
    // TTL index → Mongo deletes the doc 90 days after this timestamp.
    // Note: TTL deletion runs roughly every 60s on the primary.
    expiresAt: {
        type: Date,
        default: () => new Date(Date.now() + TTL_SECONDS * 1000),
    },
});

// The TTL index itself. `expireAfterSeconds: 0` means
// "delete when the date in this field has passed."
LeadSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

// Compound index for the common query: user's leads, newest first
LeadSchema.index({ userId: 1, createdAt: -1 });

// ✅ FIX: mongoose freezes compiled models, so `module.exports.TTL_DAYS = ...`
// after `mongoose.model(...)` silently no-ops. Declare it as a schema static
// BEFORE compiling the model so it survives the freeze and is readable
// as `Lead.TTL_DAYS` everywhere.
LeadSchema.statics.TTL_DAYS = TTL_DAYS;

module.exports = mongoose.model('Lead', LeadSchema);
