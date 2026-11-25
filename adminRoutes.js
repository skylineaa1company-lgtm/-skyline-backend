// adminRoutes.js — protected admin endpoints for Skyline control system
'use strict';

const express = require('express');
const router = express.Router();
const { requireAdmin } = require('./adminAuth');

// Every route below this line requires admin
router.use(requireAdmin);

// GET /api/admin/me — verify current session is admin
router.get('/me', (req, res) => {
  res.json({
    ok: true,
    admin: {
      _id: req.adminUser._id,
      email: req.adminUser.email,
      username: req.adminUser.username,
      fullName: req.adminUser.fullName,
    },
  });
});

// Health check for admin routes
router.get('/ping', (req, res) => {
  res.json({ ok: true, message: 'admin routes alive', email: req.adminUser.email });
});

module.exports = router;
