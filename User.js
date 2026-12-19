// User.js
// v5.3 — Credit-Based Model + Agency Branding Schema.
'use strict';

const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

// ═══════════════════════════════════════════
// CREDIT LIMITS PER TIER
// ═══════════════════════════════════════════
const CREDIT_LIMITS = {
  free:    10,   // Lifetime
  starter: 50,   // Per month
  growth:  200,  // Per month
  agency:  750   // Per month
};

const PACK_CREDITS = 600;       
const PACK_VALIDITY_DAYS = 90;

const userSchema = new mongoose.Schema({
  fullName: {
    type: String,
    required: [true, 'Full name is required'],
    trim: true,
    maxlength: 100
  },
  username: {
    type: String,
    required: [true, 'Username is required'],
    unique: true,
    lowercase: true,
    trim: true,
    minlength: 3,
    maxlength: 30,
    match: [/^[a-zA-Z0-9_]+$/, 'Username can only contain letters, numbers, and underscores']
  },
  email: {
    type: String,
    required: [true, 'Email is required'],
    unique: true,
    lowercase: true,
    trim: true,
    match: [/^\S+@\S+\.\S+$/, 'Please enter a valid email address']
  },
  passwordHash: {
    type: String,
    required: function() { return !this.googleId; },
    select: false
  },
  googleId: {
    type: String,
    default: null,
    sparse: true
  },
  location: {
    city:    { type: String, default: '', trim: true, maxlength: 100 },
    state:   { type: String, default: '', trim: true, maxlength: 100 },
    country: { type: String, default: '', trim: true, maxlength: 100 },
  },
  lastLogin: {
    type: Date,
    default: null
  },

  // ═══════════════════════════════════════════
  // PADDLE SUBSCRIPTION
  // ═══════════════════════════════════════════
  subscriptionTier: {
    type: String,
    enum: ['free', 'starter', 'growth', 'agency'],
    default: 'free',
    index: true
  },
  subscriptionEndDate: {
    type: Date,
    default: null
  },
  paddleCustomerId: {
    type: String,
    default: null,
    index: true
  },
  paddleSubscriptionId: {
    type: String,
    default: null,
    index: true
  },
  paymentHistory: [{
    txRef: { type: String, required: true },
    amount: { type: Number, required: true },
    currency: { type: String, default: 'USD' },
    status: { type: String, enum: ['pending', 'successful', 'failed'], default: 'pending' },
    paidAt: { type: Date, default: Date.now },
    subscriptionEndDate: { type: Date },
    type: { type: String, default: 'subscription' }
  }],

  // ═══════════════════════════════════════════
  // ✅ NEW: AGENCY BRANDING CONFIGURATION
  // Only editable by 'agency' tier users
  // ═══════════════════════════════════════════
  agencyBranding: {
    enabled: { type: Boolean, default: false },
    logoUrl: { 
      type: String, 
      default: null,
      validate: {
        validator: function(v) {
          return v === null || /^https?:\/\//.test(v);
        },
        message: props => `${props.value} is not a valid URL!`
      }
    },
    primaryColor: { type: String, default: '#00DFFF' }, 
    secondaryColor: { type: String, default: '#2ecc71' },
    companyName: { type: String, default: '' },
    website: { type: String, default: '' },
    footerText: { type: String, default: 'Confidential Report' }
  },

  // ═══════════════════════════════════════════
  // CREDIT USAGE TRACKING
  // ═══════════════════════════════════════════
  creditsUsed: {
    type: Number,
    default: 0,
    min: 0
  },
  creditPeriodStart: {
    type: Date,
    default: null
  },
  bonusCredits: {
    type: Number,
    default: 0,
    min: 0
  },
  bonusExpiresAt: {
    type: Date,
    default: null
  },
  // Fractional creator rewards are accumulated in milli-credits and converted
  // to whole bonus credits only when they reach one full credit.
  marketplaceRewardMilliCredits: {
    type: Number,
    default: 0,
    min: 0,
    max: 999
  },

  // Onboarding wizard state (Feature 1) — welcome flow progress.
  onboarding: {
    goal: { type: String, default: '' },
    step: { type: String, default: '' },
    doneAt: { type: Date, default: null },
    skippedAt: { type: Date, default: null },
    dismissedAt: { type: Date, default: null }
  },
  createdAt: {
    type: Date,
    default: Date.now
  },
  // ── Admin control (Skyline Control v2) ──
  banned: { type: Boolean, default: false },
  adminNotes: { type: String, default: '' },
  adminPinHash: { type: String, default: '' },
  trustedDevices: { type: [Object], default: [] },
  tokenVersion: { type: Number, default: 0 }
}, { timestamps: true });

userSchema.index({ username: 1 });
userSchema.index({ email: 1 });
userSchema.index({ googleId: 1 });

userSchema.methods.comparePassword = async function(candidatePassword) {
  if (!this.passwordHash) return false;
  return bcrypt.compare(candidatePassword, this.passwordHash);
};

userSchema.pre('save', function(next) {
  if (this.isModified('passwordHash') && this.passwordHash && !this.passwordHash.startsWith('$2')) {
    return next(new Error('Password must be hashed before saving'));
  }
  next();
});

// ═══════════════════════════════════════════
// CREDIT HELPERS
// ═══════════════════════════════════════════

function monthAnchor(d) {
  return new Date(d.getFullYear(), d.getMonth(), 1, 0, 0, 0, 0);
}

/**
 * Returns the current credit allowance state without mutating the document.
 */
userSchema.methods.getCreditState = function(now = new Date()) {
  // v1 one-time months: an expired paid plan must not keep its allowance — the
  // effective tier drops to 'free' at read time (no mutation of the document).
  let tier = this.subscriptionTier || 'free';
  if (tier !== 'free' && this.subscriptionEndDate && new Date(this.subscriptionEndDate) <= now) {
    tier = 'free';
  }
  const limit = CREDIT_LIMITS[tier] ?? CREDIT_LIMITS.free;

  let used = this.creditsUsed || 0;
  let periodStart = this.creditPeriodStart || null;

  // Lazy monthly reset
  if (tier !== 'free') {
    if (!periodStart || monthAnchor(periodStart).getTime() !== monthAnchor(now).getTime()) {
      used = 0;
      periodStart = monthAnchor(now);
    }
  }

  const monthlyRemaining = Math.max(0, limit - used);

  const packValid = !!(this.bonusExpiresAt && this.bonusExpiresAt > now && (this.bonusCredits || 0) > 0);
  const packRemaining = packValid ? this.bonusCredits : 0;

  let resetsAt = null;
  if (tier !== 'free') {
    const anchor = monthAnchor(now);
    resetsAt = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 1, 0, 0, 0, 0);
  }

  return {
    tier,
    limit,
    used,
    periodStart,
    monthlyRemaining,
    packRemaining,
    totalRemaining: monthlyRemaining + packRemaining,
    resetsAt,
    bonusExpiresAt: this.bonusExpiresAt || null,
    packExpired: !!(this.bonusExpiresAt && this.bonusExpiresAt <= now && (this.bonusCredits || 0) > 0)
  };
};

/**
 * Consumes N credits. Monthly allowance first, then the credit pack.
 * Caller must await user.save().
 */
userSchema.methods.consumeCredits = function(count = 1, now = new Date()) {
  if (count <= 0) return true;

  const state = this.getCreditState(now);
  // Fail closed: never silently under-charge. Callers treat `false` as failure.
  if (state.totalRemaining < count) return false;
  
  if (count === 0) return false;

  // Persist lazy reset
  this.creditsUsed = state.used;
  this.creditPeriodStart = state.periodStart;

  let remainingToDeduct = count;

  // 1. Deduct from monthly allowance
  if (state.monthlyRemaining > 0) {
    const fromMonthly = Math.min(state.monthlyRemaining, remainingToDeduct);
    this.creditsUsed += fromMonthly;
    remainingToDeduct -= fromMonthly;
  }

  // 2. Deduct from bonus pack
  if (remainingToDeduct > 0 && state.packRemaining > 0) {
    const fromPack = Math.min(state.packRemaining, remainingToDeduct);
    this.bonusCredits = Math.max(0, (this.bonusCredits || 0) - fromPack);
    remainingToDeduct -= fromPack;
  }

  return true;
};

/**
 * Returns N credits after a marketplace refund. Monthly allowance is restored
 * first (mirrors consumeCredits), any remainder goes back to the bonus pack.
 * Caller must await user.save().
 */
userSchema.methods.refundCredits = function(count = 1, now = new Date()) {
  if (count <= 0) return true;
  const state = this.getCreditState(now);
  this.creditsUsed = state.used;
  this.creditPeriodStart = state.periodStart;

  let left = count;
  const restoreMonthly = Math.min(state.used, left);
  this.creditsUsed -= restoreMonthly;
  left -= restoreMonthly;

  if (left > 0) {
    this.bonusCredits = Number(this.bonusCredits || 0) + left;
    const expiry = new Date(now.getTime() + PACK_VALIDITY_DAYS * 24 * 60 * 60 * 1000);
    if (!this.bonusExpiresAt || this.bonusExpiresAt < expiry) this.bonusExpiresAt = expiry;
  }
  return true;
};

/** Grants a credit pack. Stacks on any unexpired balance. */
userSchema.methods.grantCreditPack = function(now = new Date()) {
  const stillValid = this.bonusExpiresAt && this.bonusExpiresAt > now;
  this.bonusCredits = (stillValid ? (this.bonusCredits || 0) : 0) + PACK_CREDITS;
  this.bonusExpiresAt = new Date(now.getTime() + PACK_VALIDITY_DAYS * 24 * 60 * 60 * 1000);
};

/** Resets the monthly counter — called on subscription renewal. */
userSchema.methods.resetCreditPeriod = function(now = new Date()) {
  this.creditsUsed = 0;
  this.creditPeriodStart = monthAnchor(now);
};

// Legacy alias — paddleWebhook historically called resetSearchPeriod.
userSchema.methods.resetSearchPeriod = userSchema.methods.resetCreditPeriod;

userSchema.statics.CREDIT_LIMITS = CREDIT_LIMITS;
userSchema.statics.PACK_CREDITS = PACK_CREDITS;
userSchema.statics.PACK_VALIDITY_DAYS = PACK_VALIDITY_DAYS;

module.exports = mongoose.model('User', userSchema);
