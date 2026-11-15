// Lead.js — Mongoose model for saved search results
'use strict';

const mongoose = require('mongoose');

const TTL_DAYS = 90;
const TTL_SECONDS = TTL_DAYS * 24 * 60 * 60;

const CompanySchema = new mongoose.Schema(
  {
    // Identity
    candidateId: {
      type: String,
      default: null
    },

    companyName: {
      type: String,
      default: '',
      trim: true
    },

    officialWebsite: {
      type: String,
      default: null
    },

    // Company details
    companyInformation: {
      type: String,
      default: ''
    },

    description: {
      type: String,
      default: ''
    },

    industry: {
      type: String,
      default: ''
    },

    // Location
    city: {
      type: String,
      default: ''
    },

    country: {
      type: String,
      default: ''
    },

    location: {
      type: String,
      default: ''
    },

    // Contact details
    email: {
      type: String,
      default: null,
      lowercase: true,
      trim: true
    },

    emailStatus: {
      type: String,
      enum: [
        'verified',
        'domain_verified',
        'unverified',
        'not_found',
        'invalid'
      ],
      default: 'not_found'
    },

    emailQuality: {
      type: String,
      enum: [
        'HIGH',
        'MEDIUM',
        'LOW',
        null
      ],
      default: null
    },

    emailSourceUrl: {
      type: String,
      default: null
    },

    verificationStatus: {
      type: String,
      default: null
    },

    phoneNumber: {
      type: String,
      default: null
    },

    phoneStatus: {
      type: String,
      enum: [
        'verified',
        'unverified',
        'not_found'
      ],
      default: 'not_found'
    },

    phoneSourceUrl: {
      type: String,
      default: null
    },

    // Company size
    companySize: {
      type: String,
      default: 'Not publicly available.'
    },

    companySizeStatus: {
      type: String,
      enum: [
        'verified',
        'range_only',
        'estimated',
        'unknown'
      ],
      default: 'unknown'
    },

    companySizeSourceUrl: {
      type: String,
      default: null
    },

    // ICP match
    whyMatched: {
      type: String,
      default: ''
    },

    // Evidence
    sourceUrls: {
      type: [String],
      default: []
    },

    fieldSources: {
      type: Map,
      of: String,
      default: {}
    },

    fieldEvidence: {
      type: Map,
      of: String,
      default: {}
    },

    fieldConfidence: {
      type: Map,
      of: Number,
      default: {}
    },

    // Validation
    qualityScore: {
      type: Number,
      default: 0,
      min: 0,
      max: 1
    },

    icpFitScore: {
      type: Number,
      default: 0,
      min: 0,
      max: 1
    },

    validationStatus: {
      type: String,
      enum: [
        'approved',
        'needs_review',
        'rejected',
        'needs_more_research',
        'duplicate'
      ],
      default: 'approved'
    },

    informationStatus: {
      type: String,
      enum: [
        'verified',
        'partial',
        'estimated'
      ],
      default: 'estimated'
    },

    lastVerified: {
      type: Date,
      default: null
    }
  },
  {
    _id: false
  }
);

const LeadSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      index: true
    },

    jobId: {
      type: String,
      required: true,
      index: true
    },

    query: {
      type: String,
      required: true,
      trim: true
    },

    icp: {
      type: Object,
      default: {}
    },

    companies: {
      type: [CompanySchema],
      default: []
    },

    companiesRequested: {
      type: Number,
      default: 10
    },

    companiesDelivered: {
      type: Number,
      default: 0
    },

    deliveryStatus: {
      type: String,
      enum: [
        'pending',
        'processing',
        'completed',
        'partial',
        'failed',
        'expired'
      ],
      default: 'pending'
    },

    completedAt: {
      type: Date,
      default: null
    },

    exports: {
      type: Map,
      of: String,
      default: {}
    },

    createdAt: {
      type: Date,
      default: Date.now,
      index: true
    },

    expiresAt: {
      type: Date,
      default: () =>
        new Date(Date.now() + TTL_SECONDS * 1000)
    }
  },
  {
    versionKey: false
  }
);

LeadSchema.index(
  { expiresAt: 1 },
  { expireAfterSeconds: 0 }
);

LeadSchema.index(
  { userId: 1, createdAt: -1 }
);

LeadSchema.index(
  { jobId: 1 },
  { unique: true }
);

LeadSchema.statics.TTL_DAYS = TTL_DAYS;

module.exports = mongoose.model(
  'Lead',
  LeadSchema
);
