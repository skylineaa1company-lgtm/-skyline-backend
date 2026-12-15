// Lead.js — Mongoose model for saved search results
// ✅ v2: 24-field contract + decision-maker + revenue + budget summary.
'use strict';

const mongoose = require('mongoose');

const TTL_DAYS = 90;
const TTL_SECONDS = TTL_DAYS * 24 * 60 * 60;

// ── One contract field: value + status + source + confidence ──
const ContractFieldSchema = new mongoose.Schema(
  {
    value: { type: mongoose.Schema.Types.Mixed, default: 'Not publicly available' },
    status: {
      type: String,
      enum: [
        'verified',
        'range_only',
        'estimated',
        'generic',
        'not_found',
        'not_publicly_available'
      ],
      default: 'not_publicly_available'
    },
    source_url: { type: String, default: null },
    confidence: { type: Number, default: 0, min: 0, max: 1 }
  },
  { _id: false }
);

const CompanySchema = new mongoose.Schema(
  {
    candidateId: { type: String, default: null },
    companyName: { type: String, default: '', trim: true },
    officialWebsite: { type: String, default: null },
    companyDomain: { type: String, default: null },          // ✅ NEW (field 2)
    companyInformation: { type: String, default: '' },
    description: { type: String, default: '' },
    companyDescription: { type: String, default: '' },
    companySummary: { type: String, default: '' },
    industry: { type: String, default: '' },
    city: { type: String, default: '' },
    country: { type: String, default: '' },
    location: { type: String, default: '' },

    // ── Firmographics (fields 7–9) ──
    employeeCount: { type: mongoose.Schema.Types.Mixed, default: null },   // ✅ NEW
    employeeCountRange: { type: String, default: null },                   // ✅ NEW
    annualRevenueRange: { type: String, default: null },                   // ✅ NEW
    annualRevenueStatus: {
      type: String,
      enum: ['verified', 'range_only', 'estimated', 'not_publicly_available'],
      default: 'not_publicly_available'
    },                                                                      // ✅ NEW

    // ── Contacts (fields 10–17) ──
    email: { type: String, default: null, lowercase: true, trim: true },
    emailStatus: {
      type: String,
      enum: ['verified', 'domain_verified', 'generic', 'unverified', 'not_found', 'invalid'],
      default: 'not_found'
    },
    emailConfidenceScore: { type: Number, default: 0, min: 0, max: 1 },    // ✅ NEW
    emailQuality: { type: String, enum: ['HIGH', 'MEDIUM', 'LOW', null], default: null },
    emailSourceUrl: { type: String, default: null },
    verificationStatus: { type: String, default: null },
    phoneNumber: { type: String, default: null },
    phoneStatus: {
      type: String,
      enum: ['verified', 'unverified', 'found', 'not_found'],
      default: 'not_found'
    },
    phoneConfidenceScore: { type: Number, default: 0, min: 0, max: 1 },    // ✅ NEW
    phoneSourceUrl: { type: String, default: null },

    // ── Decision-maker (fields 18–21) ──
    decisionMakerName: { type: String, default: null },                     // ✅ NEW
    decisionMakerTitle: { type: String, default: null },                    // ✅ NEW
    decisionMakerSeniority: {
      type: String,
      enum: ['c_level', 'founder', 'vp', 'director', 'manager', 'unknown', 'not_publicly_available'],
      default: 'not_publicly_available'
    },                                                                      // ✅ NEW
    decisionMakerLinkedin: { type: String, default: null },                 // ✅ NEW
    decisionMakerStatus: {
      type: String,
      enum: ['verified', 'estimated', 'not_publicly_available'],
      default: 'not_publicly_available'
    },                                                                      // ✅ NEW
    decisionMakerSourceUrl: { type: String, default: null },                // ✅ NEW

    companySize: { type: String, default: 'Not publicly available.' },
    companySizeStatus: {
      type: String,
      enum: ['verified', 'range_only', 'estimated', 'unknown'],
      default: 'unknown'
    },
    companySizeSourceUrl: { type: String, default: null },
    whyMatched: { type: String, default: '' },
    sourceUrls: { type: [String], default: [] },
    sourceReferences: {
      type: [
        new mongoose.Schema(
          {
            label: { type: String, default: '' },
            url: { type: String, default: '' }
          },
          { _id: false }
        )
      ],
      default: []
    },
    fieldSources: { type: Map, of: String, default: {} },
    fieldEvidence: { type: Map, of: String, default: {} },
    fieldConfidence: { type: Map, of: Number, default: {} },
    qualityScore: { type: Number, default: 0, min: 0, max: 1 },
    icpFitScore: { type: Number, default: 0, min: 0, max: 1 },
    validationStatus: {
      type: String,
      enum: ['approved', 'needs_review', 'rejected', 'needs_more_research', 'duplicate'],
      default: 'approved'
    },
    informationStatus: {
      type: String,
      enum: ['verified', 'partial', 'estimated'],
      default: 'estimated'
    },
    lastVerified: { type: Date, default: null },

    // ═══════════════════════════════════════════
    // ✅ NEW v2: The full 24-field contract object.
    // Keys = the 24 contract field names.
    // This is what the upgraded modal renders —
    // guaranteed complete by FieldContract.assembleCompany().
    // ═══════════════════════════════════════════
    contract: {
      type: Map,
      of: ContractFieldSchema,
      default: {}
    },

    contractSummary: {
      totalFields: { type: Number, default: 24 },
      verifiedFields: { type: Number, default: 0 },
      unavailableFields: { type: Number, default: 0 },
      completenessRatio: { type: Number, default: 0 }
    }
  },
  { _id: false }
);

const LeadSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    jobId: { type: String, required: true, index: true },
    query: { type: String, required: true, trim: true },
    icp: { type: Object, default: {} },
    companies: { type: [CompanySchema], default: [] },
    companiesRequested: { type: Number, default: 10 },
    companiesDelivered: { type: Number, default: 0 },
    deliveryStatus: {
      type: String,
      enum: ['pending', 'processing', 'completed', 'partial', 'no_results', 'failed', 'expired'],
      default: 'pending'
    },
    completedAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },
    contractVersion: { type: String, default: null },
    densityTier: { type: String, default: null },
    densityTierInfo: { type: mongoose.Schema.Types.Mixed, default: null },
    rejectionLedger: { type: [mongoose.Schema.Types.Mixed], default: [] },
    exports: { type: Map, of: String, default: {} },

    // ✅ NEW v2: exact Tavily spend for this request (from SearchBudget)
    searchCreditsUsed: { type: Number, default: 0 },                        // ✅ NEW

    // ── Feedback fields ──
    rating: { type: Number, min: 1, max: 5, default: null, index: true },
    feedbackComment: { type: String, default: '', trim: true },
    feedbackStatus: {
      type: String,
      enum: ['pending', 'reviewed', 'archived'],
      default: 'pending'
    },
    feedbackCreatedAt: { type: Date, default: null },

    // ── Dashboard table fields ──
    requestType: { type: String, default: 'Company search' },
    resultQuality: { type: String, enum: ['High', 'Medium', 'Low'], default: 'High' },

    createdAt: { type: Date, default: Date.now, index: true },
    expiresAt: { type: Date, default: () => new Date(Date.now() + TTL_SECONDS * 1000) }
  },
  { versionKey: false }
);

LeadSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
LeadSchema.index({ userId: 1, createdAt: -1 });
LeadSchema.index({ jobId: 1 }, { unique: true });

LeadSchema.statics.TTL_DAYS = TTL_DAYS;

module.exports = mongoose.model('Lead', LeadSchema);
