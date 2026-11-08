// SavedCompany.js — Mongoose model for permanently saved companies
'use strict';

const mongoose = require('mongoose');

const SavedCompanySchema = new mongoose.Schema({
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
        index: true,
    },
    
    // The unique ID generated from name + website
    companyId: {
        type: String,
        required: true,
        index: true,
    },

    // We save the full company data so it survives even if the original Lead is deleted
    companyData: {
        type: mongoose.Schema.Types.Mixed,
        required: true,
    },

    savedAt: {
        type: Date,
        default: Date.now,
    },
});

// Compound index to prevent saving the same company twice for the same user
SavedCompanySchema.index({ userId: 1, companyId: 1 }, { unique: true });

module.exports = mongoose.model('SavedCompany', SavedCompanySchema);
