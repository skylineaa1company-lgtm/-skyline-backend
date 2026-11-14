// Lead.js — Mongoose model for saved search results
'use strict';

const mongoose = require('mongoose');

const TTL_DAYS = 90;
const TTL_SECONDS = TTL_DAYS * 24 * 60 * 60;

const CompanySchema = new mongoose.Schema({
    companyName:        { type: String, default: '', trim: true },
    companyInformation: { type: String, default: '' },
    email:              { type: String, default: null },
    emailStatus:        { type: String, default: null },
    phoneNumber:        { type: String, default: null },
    informationStatus:  { type: String, default: null },
    domain:             { type: String, default: null },

    // Existing fields
    industry:           { type: String, default: '' },
    officialWebsite:    { type: String, default: null },
    location:           { type: String, default: '' },
    companySize:        { type: String, default: '' },

    // Size source: "verified" (from Tavily record or explicit content)
    //              "estimated" (inferred by AI)
    sizeStatus:         { type: String, default: null },

    // ✅ NEW FIELDS MATCHING BACKEND
    whyMatched:         { type: String, default: '' },
    sourceUrls:         { type: [String], default: [] },
    lastVerified:       { type: String, default: null },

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
    expiresAt: {
        type: Date,
        default: () => new Date(Date.now() + TTL_SECONDS * 1000),
    },
});

LeadSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
LeadSchema.index({ userId: 1, createdAt: -1 });

LeadSchema.statics.TTL_DAYS = TTL_DAYS;

module.exports = mongoose.model('Lead', LeadSchema);
