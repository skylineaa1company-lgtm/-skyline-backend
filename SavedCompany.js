// SavedCompany.js — Mongoose model ONLY (No routes)
'use strict';

const mongoose = require('mongoose');
const CompanyEmailGuard = require('./CompanyEmailGuard');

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

SavedCompanySchema.pre('validate', function() {
    if (CompanyEmailGuard.sanitizeCompanyEmailInPlace(this.companyData, { alwaysGate: true }).sanitized) {
        this.markModified('companyData');
    }
});
SavedCompanySchema.pre(['findOneAndUpdate', 'updateOne'], function() {
    const update = this.getUpdate() || {};
    if (update.companyData) CompanyEmailGuard.sanitizeCompanyEmailInPlace(update.companyData, { alwaysGate: true });
    if (update.$set?.companyData) CompanyEmailGuard.sanitizeCompanyEmailInPlace(update.$set.companyData, { alwaysGate: true });
    if (update.$setOnInsert?.companyData) CompanyEmailGuard.sanitizeCompanyEmailInPlace(update.$setOnInsert.companyData, { alwaysGate: true });
});

module.exports = mongoose.model('SavedCompany', SavedCompanySchema);
