const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

// ═══════════════════════════════════════════
// SEARCH ALLOWANCES PER TIER
// ═══════════════════════════════════════════
const SEARCH_LIMITS = {
  free:    1,   // lifetime
  starter: 5,   // per month
  growth:  20,  // per month
  agency:  75   // per month
};

const PACK_SEARCHES = 60;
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
  // ✅ FIX: enum updated to the live plan names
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
  // ✅ NEW: SEARCH USAGE TRACKING
  // ═══════════════════════════════════════════
  searchesUsed: {
    type: Number,
    default: 0,
    min: 0
  },
  searchPeriodStart: {
    type: Date,
    default: null
  },
  // One-time Agency Credit Pack balance
  bonusSearches: {
    type: Number,
    default: 0,
    min: 0
  },
  bonusExpiresAt: {
    type: Date,
    default: null
  },

  createdAt: {
    type: Date,
    default: Date.now
  }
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
// ✅ NEW: USAGE HELPERS
// ═══════════════════════════════════════════

function monthAnchor(d) {
  return new Date(d.getFullYear(), d.getMonth(), 1, 0, 0, 0, 0);
}

/**
 * Returns the current allowance state without mutating the document.
 * Monthly plans lazily reset when the calendar month changes.
 */
userSchema.methods.getSearchState = function(now = new Date()) {
  const tier = this.subscriptionTier || 'free';
  const limit = SEARCH_LIMITS[tier] ?? SEARCH_LIMITS.free;

  let used = this.searchesUsed || 0;
  let periodStart = this.searchPeriodStart || null;

  if (tier !== 'free') {
    if (!periodStart || monthAnchor(periodStart).getTime() !== monthAnchor(now).getTime()) {
      used = 0;
      periodStart = monthAnchor(now);
    }
  }

  const monthlyRemaining = Math.max(0, limit - used);

  const packValid = !!(this.bonusExpiresAt && this.bonusExpiresAt > now && (this.bonusSearches || 0) > 0);
  const packRemaining = packValid ? this.bonusSearches : 0;

  // Next reset = first day of next month (monthly plans only)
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
    packExpired: !!(this.bonusExpiresAt && this.bonusExpiresAt <= now && (this.bonusSearches || 0) > 0)
  };
};

/**
 * Consumes one search. Monthly allowance first, then the credit pack.
 * Caller must await user.save().
 */
userSchema.methods.consumeSearch = function(now = new Date()) {
  const state = this.getSearchState(now);

  if (state.totalRemaining <= 0) return false;

  // Persist any lazy month reset
  this.searchesUsed = state.used;
  this.searchPeriodStart = state.periodStart;

  if (state.monthlyRemaining > 0) {
    this.searchesUsed = state.used + 1;
  } else {
    this.bonusSearches = Math.max(0, (this.bonusSearches || 0) - 1);
  }

  return true;
};

/** Grants a credit pack. Stacks on any unexpired balance and extends expiry. */
userSchema.methods.grantCreditPack = function(now = new Date()) {
  const stillValid = this.bonusExpiresAt && this.bonusExpiresAt > now;
  this.bonusSearches = (stillValid ? (this.bonusSearches || 0) : 0) + PACK_SEARCHES;
  this.bonusExpiresAt = new Date(now.getTime() + PACK_VALIDITY_DAYS * 24 * 60 * 60 * 1000);
};

/** Resets the monthly counter — called on subscription renewal. */
userSchema.methods.resetSearchPeriod = function(now = new Date()) {
  this.searchesUsed = 0;
  this.searchPeriodStart = monthAnchor(now);
};

userSchema.statics.SEARCH_LIMITS = SEARCH_LIMITS;
userSchema.statics.PACK_SEARCHES = PACK_SEARCHES;
userSchema.statics.PACK_VALIDITY_DAYS = PACK_VALIDITY_DAYS;

module.exports = mongoose.model('User', userSchema);
