// Lead.js — Mongoose model for saved search results
'use strict';

const mongoose = require('mongoose');

const TTL_DAYS = 90;
const TTL_SECONDS = TTL_DAYS * 24 * 60 * 60;

const CompanySchema = new mongoose.Schema({
    companyName:        { type: String, default: '', trim: true },
    companyInformation: { type: String, default: '' },
    email:              { type: String, default: null },
    emailStatus:        { type: String, default: 'not_found' }, // verified, not_found, predicted
    emailQuality:       { type: String, default: null },        // HIGH, MEDIUM, LOW (from EmailValidator)
    verificationStatus: { type: String, default: null },        // mx_checked, generic_filtered
    phoneNumber:        { type: String, default: null },
    informationStatus:  { type: String, default: 'estimated' }, // verified, estimated
    
    // Existing fields
    industry:           { type: String, default: '' },
    officialWebsite:    { type: String, default: null },
    location:           { type: String, default: '' },
    companySize:        { type: String, default: 'Not confirmed.' },
    companySizeStatus:  { type: String, default: 'unknown' },   // verified, estimated, unknown

    // ✅ NEW FIELDS MATCHING BACKEND
    whyMatched:         { type: String, default: '' },
    sourceUrls:         { type: [String], default: [] },
    lastVerified:       { type: String, default: null },
    confidenceScore:    { type: Number, default: 0 },           // 0-10 scale based on field completeness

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
