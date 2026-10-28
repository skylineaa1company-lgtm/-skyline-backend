const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const userSchema = new mongoose.Schema({
  fullName: {
    type: String,
    required: [true, 'Full name is required'],
    trim: true,
    maxlength: 100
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
    default: null // Null for OAuth-only users
  },
  googleId: {
    type: String,
    default: null,
    sparse: true // Allows multiple null values
  },
  createdAt: {
    type: Date,
    default: Date.now
  }
}, {
  timestamps: true
});

// ✅ Index for fast OAuth lookups
userSchema.index({ googleId: 1 });
userSchema.index({ email: 1 });

// ✅ Method to compare passwords during login
userSchema.methods.comparePassword = async function(candidatePassword) {
  if (!this.passwordHash) return false;
  return bcrypt.compare(candidatePassword, this.passwordHash);
};

// ✅ Prevent saving plain-text passwords accidentally
userSchema.pre('save', function(next) {
  if (this.isModified('passwordHash') && this.passwordHash && !this.passwordHash.startsWith('$2')) {
    return next(new Error('Password must be hashed before saving'));
  }
  next();
});

module.exports = mongoose.model('User', userSchema);
