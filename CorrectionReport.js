// CorrectionReport.js — user-submitted data corrections for company records
// ✅ v2: whitelist extended for the 24-field contract intelligence fields.
'use strict';

const mongoose = require('mongoose');

// Fields a user is allowed to report as incorrect.
// Matches exactly what the View Details modal renders.
// ✅ v2: legacy modal fields + new contract intelligence fields.
// Legacy names are KEPT so old pending reports remain valid and
// existing admin-dashboard filters keep working.
const REPORTABLE_FIELDS = [
    // ── Legacy fields (unchanged) ──
    'companyName',
    'industry',
    'location',
    'officialWebsite',
    'email',
    'phoneNumber',
    'companySize',
    'companyInformation',
    'other',

    // ── ✅ New v2 contract fields ──
    'city',
    'country',
    'employeeCount',
    'employeeCountRange',
    'annualRevenueRange',
    'decisionMakerName',
    'decisionMakerTitle',
    'decisionMakerSeniority',
    'decisionMakerLinkedin'
];

const REPORT_STATUSES = ['pending', 'applied', 'rejected'];

const CorrectionReportSchema = new mongoose.Schema({
    // Company identity — same string used by SavedCompany.companyId
    companyId: {
        type: String,
        required: true,
        trim: true,
        index: true
    },

    companyName: {
        type: String,
        default: '',
        trim: true
    },

    // Who reported it
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
        index: true
    },

    // Which field is wrong
    field: {
        type: String,
        required: true,
        enum: REPORTABLE_FIELDS
    },

    // What the system currently shows (snapshot from the modal)
    currentValue: {
        type: String,
        default: '',
        trim: true,
        maxlength: 2000
    },

    // What the user says it should be
    correction: {
        type: String,
        required: true,
        trim: true,
        maxlength: 500
    },

    status: {
        type: String,
        enum: REPORT_STATUSES,
        default: 'pending',
        index: true
    },

    reportedAt: {
        type: Date,
        default: Date.now,
        index: true
    },

    resolvedAt: {
        type: Date,
        default: null
    },

    resolvedBy: {
        type: String,
        default: null
    }
}, {
    timestamps: false,
    versionKey: false
});

// Dashboard list: newest pending first
CorrectionReportSchema.index({ status: 1, reportedAt: -1 });

// Rate-limit lookup: how many reports has this user made recently
CorrectionReportSchema.index({ userId: 1, reportedAt: -1 });

// Prevent the same user spamming the identical correction
CorrectionReportSchema.index(
    { userId: 1, companyId: 1, field: 1, status: 1 }
);

CorrectionReportSchema.statics.REPORTABLE_FIELDS = REPORTABLE_FIELDS;
CorrectionReportSchema.statics.REPORT_STATUSES = REPORT_STATUSES;

module.exports = mongoose.model('CorrectionReport', CorrectionReportSchema);
