const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const userSchema = new mongoose.Schema({
  fullName: {
    type: String,
    required: [true, 'Full name is required'],
    trim: true,
    maxlength: 100
  },
  // Unique username for flexible login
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
  // Business location (city, state, country)
  location: {
    city:    { type: String, default: '', trim: true, maxlength: 100 },
    state:   { type: String, default: '', trim: true, maxlength: 100 },
    country: { type: String, default: '', trim: true, maxlength: 100 },
  },

  // ═══════════════════════════════════════════
  // ✅ LOGIN TRACKING
  // ═══════════════════════════════════════════
  lastLogin: {
    type: Date,
    default: null
  },

  // ═══════════════════════════════════════════
  // ✅ PADDLE SUBSCRIPTION FIELDS (NEW)
  // ═══════════════════════════════════════════
  subscriptionTier: {
    type: String,
    enum: ['free', 'go', 'pro'],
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
    subscriptionEndDate: { type: Date }
  }],
  // ═══════════════════════════════════════════

  createdAt: {
    type: Date,
    default: Date.now
  }
}, { timestamps: true });

// Indexes for fast dual-identifier lookups
userSchema.index({ username: 1 });
userSchema.index({ email: 1 });
userSchema.index({ googleId: 1 });

// Method to compare passwords during login
userSchema.methods.comparePassword = async function(candidatePassword) {
  if (!this.passwordHash) return false;
  return bcrypt.compare(candidatePassword, this.passwordHash);
};

// Prevent saving plain-text passwords
userSchema.pre('save', function(next) {
  if (this.isModified('passwordHash') && this.passwordHash && !this.passwordHash.startsWith('$2')) {
    return next(new Error('Password must be hashed before saving'));
  }
  next();
});

module.exports = mongoose.model('User', userSchema);
