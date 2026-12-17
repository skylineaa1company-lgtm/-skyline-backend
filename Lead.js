// Lead.js — Mongoose model for saved search results
// ✅ v2: 24-field contract + decision-maker + revenue + budget summary.
'use strict';

const mongoose = require('mongoose');
const FieldContract = require('./FieldContract');
const CompanyEmailGuard = require('./CompanyEmailGuard');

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
        'derived',
        'named_verified',
        'role_based',
        'not_available_in_market',
        'not_found',
        'not_publicly_available'
      ],
      default: 'not_publicly_available'
    },
    source_url: { type: String, default: null },
    confidence: { type: Number, default: 0, min: 0, max: 1 },
    derived_from: { type: mongoose.Schema.Types.Mixed, default: null },
    evidence: { type: String, default: null, maxlength: 500 }
  },
  { _id: false }
);

const contractShape = {};
for (const name of FieldContract.CONTRACT_FIELDS) {
  contractShape[name] = { type: ContractFieldSchema, default: null };
}
contractShape.optional_metadata = { type: Map, of: ContractFieldSchema, default: {} };
contractShape.enrichment = { type: Map, of: ContractFieldSchema, default: {} };
contractShape.contract_version = { type: String, default: null };
const ContractSchema = new mongoose.Schema(contractShape, { _id: false });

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
      enum: ['verified', 'named_verified', 'role_based', 'domain_verified', 'generic', 'unverified', 'not_found', 'invalid'],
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
      enum: ['c_level', 'founder', 'vp', 'director', 'manager', 'unknown', 'not_publicly_available', null],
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
      type: ContractSchema,
      default: {}
    },

    // v5.4/efficiency pipeline fields emitted by DeliveryEngine. Declaring
    // them prevents strict-mode stripping on saved leads.
    serviceLines: { type: [String], default: [] },
    keyClients: { type: mongoose.Schema.Types.Mixed, default: [] },
    growthSignal: { type: mongoose.Schema.Types.Mixed, default: null },
    growthSignalStatus: { type: String, default: null },
    growthSignalInferred: { type: Boolean, default: false },
    growthObservedTools: { type: [String], default: [] },
    growthSignalSourceUrl: { type: String, default: null },
    phone: { type: String, default: null },
    decisionMakerProfileUrl: { type: String, default: null },
    decisionMakerProofTier: { type: String, default: null },
    outreachAngle: { type: String, default: null },
    outreachCitedFields: { type: [String], default: [] },
    techStack: { type: mongoose.Schema.Types.Mixed, default: null },
    techStackLabels: { type: [String], default: [] },
    techStackCount: { type: Number, default: 0 },
    foundedYear: { type: mongoose.Schema.Types.Mixed, default: null },
    optionalMetadata: { type: mongoose.Schema.Types.Mixed, default: {} },
    metaDescription: { type: String, default: null },
    ogTitle: { type: String, default: null },
    ogDescription: { type: String, default: null },
    twitterHandle: { type: String, default: null },
    faviconUrl: { type: String, default: null },
    canonicalUrl: { type: String, default: null },
    language: { type: String, default: null },
    themeColor: { type: String, default: null },
    businessType: { type: String, default: null },
    icpMatchEvidence: { type: [String], default: [] },
    supportingSources: { type: [String], default: [] },
    researchStatus: { type: String, default: null },
    searchQueryMatched: { type: String, default: null },
    emailDomainType: { type: String, default: null },
    hasPhone: { type: Boolean, default: false },
    hasDecisionMaker: { type: Boolean, default: false },
    serviceLineCount: { type: Number, default: 0 },
    keyClientCount: { type: Number, default: 0 },
    dataCompletenessPct: { type: Number, default: 0 },
    contractVersion: { type: String, default: null },
    densityTier: { type: String, default: null },
    relaxedFields: { type: [String], default: [] },
    filledFields: { type: Number, default: 0 },
    deliverable: { type: Boolean, default: null },
    contactReady: { type: Boolean, default: null },
    researchReady: { type: Boolean, default: null },
    blockingFields: { type: [String], default: [] },
    deliveryGateReasons: { type: [String], default: [] },
    emailHygieneRejected: { type: Boolean, default: false },
    emailHygieneReasons: { type: [String], default: [] },
    _fingerprint: { type: String, default: null },
    _fpVersion: { type: String, default: null },
    contractSummary: { type: mongoose.Schema.Types.Mixed, default: null }
  },
  { _id: false }
);

const LeadSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    jobId: { type: String, required: true, index: true },
    query: { type: String, required: true, trim: true },
    templateId: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
    templateVersion: { type: Number, default: null, min: 1 },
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
    blockers: { type: mongoose.Schema.Types.Mixed, default: {} },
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

function scrubLeadCompanies(companies) {
  let changed = false;
  for (const company of Array.isArray(companies) ? companies : []) {
    if (CompanyEmailGuard.sanitizeCompanyEmailInPlace(company).sanitized) changed = true;
  }
  return changed;
}
function refreshLeadCounts(target) {
  const companies = Array.isArray(target.companies) ? target.companies : [];
  const delivered = companies.filter(CompanyEmailGuard.evaluateCompanyDeliverability).length;
  const requested = Number(target.companiesRequested) || 0;
  target.companiesDelivered = delivered;
  if (!['pending', 'processing', 'failed', 'expired'].includes(target.deliveryStatus)) {
    target.deliveryStatus = delivered === 0 ? 'no_results' : requested > 0 && delivered >= requested ? 'completed' : 'partial';
  }
  target.resultQuality = delivered === 0 ? 'Low' : delivered < companies.length ? 'Medium' : target.resultQuality;
}
LeadSchema.pre('validate', function() {
  const companiesTouched = this.isNew || this.isModified('companies');
  const sanitized = scrubLeadCompanies(this.companies);
  if (sanitized) this.markModified('companies');
  if (sanitized || companiesTouched) refreshLeadCounts(this);
});
LeadSchema.pre(['findOneAndUpdate', 'updateOne'], function() {
  const update = this.getUpdate() || {};
  const targets = [update, update.$set, update.$setOnInsert].filter(Boolean);
  for (const target of targets) {
    if (Array.isArray(target.companies)) {
      scrubLeadCompanies(target.companies);
      refreshLeadCounts(target);
    }
  }
  for (const operator of ['$push', '$addToSet']) {
    const spec = update[operator]?.companies;
    if (spec?.$each) scrubLeadCompanies(spec.$each);
    else if (spec) scrubLeadCompanies([spec]);
  }
});

module.exports = mongoose.model('Lead', LeadSchema);
