// leadRoutes.js — Routes for managing Leads and Feedback
'use strict';

const express = require('express');
const router = express.Router();
const Lead = require('./Lead');
const jwt = require('jsonwebtoken');

// Helper to extract user ID from JWT (same as in auth.js)
function extractUserId(req) {
  const token =
    req.cookies?.auth_token ||
    (typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')
      ? req.headers.authorization.slice(7)
      : null);

  if (!token) return null;

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    return decoded.userId ? String(decoded.userId) : null;
  } catch {
    return null;
  }
}

// Helper to generate consistent Company ID (Must match Frontend)
function companyId(c) {
  const name = (c.companyName || c.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const domain = (c.officialWebsite || c.domain || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return `${name}-${domain}`;
}

// GET /api/leads/saved-companies — Returns list of saved company IDs for the current user
router.get('/saved-companies', async (req, res) => {
  try {
    const userId = extractUserId(req);
    if (!userId) {
      return res.status(401).json({ ok: false, error: 'Not authenticated' });
    }

    // Fetch all leads for this user that have at least one company
    const leads = await Lead.find({ userId })
      .select('companies')
      .lean();

    const savedCompanies = [];
    
    leads.forEach(lead => {
      if (Array.isArray(lead.companies)) {
        lead.companies.forEach(c => {
          const cid = companyId(c);
          // Avoid duplicates in the response list
          if (cid && !savedCompanies.some(sc => sc.companyId === cid)) {
            savedCompanies.push({ companyId: cid });
          }
        });
      }
    });

    res.json({ ok: true, companies: savedCompanies });

  } catch (err) {
    console.error('[leadRoutes /saved-companies] error:', err?.message || err);
    res.status(500).json({ ok: false, error: 'Failed to load saved companies' });
  }
});

// POST /api/leads/feedback — Save user feedback for a specific lead/job
router.post('/feedback', async (req, res) => {
  try {
    const userId = extractUserId(req);
    if (!userId) {
      return res.status(401).json({ ok: false, error: 'Not authenticated' });
    }

    const { jobId, rating, comment } = req.body;

    if (!jobId) {
      return res.status(400).json({ ok: false, error: 'Job ID is required' });
    }

    if (!rating || rating < 1 || rating > 5) {
      return res.status(400).json({ ok: false, error: 'Rating must be between 1 and 5' });
    }

    // Find the lead and ensure it belongs to the current user
    const lead = await Lead.findOne({ jobId, userId });

    if (!lead) {
      return res.status(404).json({ ok: false, error: 'Lead not found or access denied' });
    }

    // Update the lead with feedback
    lead.rating = rating;
    lead.feedbackComment = comment || '';
    lead.feedbackStatus = 'pending';
    lead.feedbackCreatedAt = new Date();

    await lead.save();

    res.json({ ok: true, message: 'Feedback submitted successfully' });

  } catch (err) {
    console.error('[leadRoutes /feedback] error:', err?.message || err);
    res.status(500).json({ ok: false, error: 'Failed to submit feedback' });
  }
});

module.exports = router;
