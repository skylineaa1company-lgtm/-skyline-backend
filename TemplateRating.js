'use strict';

const mongoose = require('mongoose');

const TemplateRatingSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  templateId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  rating: { type: Number, required: true, min: 1, max: 5 },
  comment: { type: String, default: '', trim: true, maxlength: 500 },
  createdAt: { type: Date, default: Date.now }
}, { versionKey: false });

TemplateRatingSchema.index({ userId: 1, templateId: 1 }, { unique: true });

module.exports = mongoose.models.TemplateRating || mongoose.model('TemplateRating', TemplateRatingSchema);
