const mongoose = require('mongoose');

const SearchHistorySchema = new mongoose.Schema({
  job_id: { type: String, required: true, unique: true },
  user_id: { type: String, required: true, index: true },
  plan_id: String,
  status: { 
    type: String, 
    enum: ['queued', 'processing', 'completed', 'failed', 'rejected'], 
    default: 'queued' 
  },
  raw_brief: { type: String, required: true },
  parsed_brief: {
    industry: String,
    location: { city: String, country: String },
    company_size: { min_employees: Number, max_employees: Number },
    target_count: Number,
    exclusions: [String]
  },
  extraction_method: { type: String, enum: ['rules', 'ai'] },
  extraction_confidence: String,
  matched_terms: mongoose.Schema.Types.Mixed,
  safety: {
    decision: String,
    reason: String
  },
  pipeline_version: String,
  schema_version: String,
  created_at: { type: Date, default: Date.now },
  updated_at: { type: Date, default: Date.now }
});

module.exports = mongoose.model('SearchHistory', SearchHistorySchema);
