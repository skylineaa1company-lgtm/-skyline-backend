const mongoose = require('mongoose');

const industrySchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true
  },
  slug: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true
  },
  category: {
    type: String,
    trim: true
  },
  parentIndustryId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Industry',
    default: null
  },
  aliases: [{
    type: String,
    trim: true
  }],
  keywords: [{
    type: String,
    trim: true
  }],
  classificationReferences: [{
    system: {
      type: String,
      enum: ['ISIC', 'NAICS', 'Skyline']
    },
    code: String,
    version: String
  }],
  level: {
    type: String,
    enum: ['sector', 'category', 'industry', 'subindustry'],
    default: 'industry'
  },
  isActive: {
    type: Boolean,
    default: true
  }
}, {
  timestamps: true
});

// ✅ Indexes for fast searching
industrySchema.index({ name: 'text', aliases: 'text', keywords: 'text' });
industrySchema.index({ isActive: 1 });

module.exports = mongoose.model('Industry', industrySchema);
