require('dotenv').config();
const express = require('express');
const cors = require('cors');
const passport = require('passport');
const mongoose = require('mongoose');
const cookieParser = require('cookie-parser');
const authRoutes = require('./authRoutes');
const locationRoutes = require('./locationRoutes');
const industryRoutes = require('./industryRoutes');
const searchRoutes = require('./searchRoutes');
const leadRoutes = require('./leadRoutes'); 
const historyRoutes = require('./historyRoutes');
const adminRoutes = require('./adminRoutes');

// ⭐ Paddle imports
const { handlePaddleWebhook } = require('./paddleWebhook');
const subscriptionRoutes = require('./subscriptionRoutes');

// ✅ NEW IMPORTS FOR STRATEGY 3
const ReportGenerator = require('./ReportGenerator');
const User = require('./User');
const Lead = require('./Lead');
const jwt = require('jsonwebtoken');
const { USER_COOKIE, ADMIN_COOKIE } = require('./auth');

const app = express();

// ✅ CORS: allow Vercel frontend + localhost dev, with credentials + cookies
app.use(cors({
  origin: [
    'https://skylineapp-frontend.vercel.app',
    process.env.FRONTEND_URL || 'https://skylineai-app.vercel.app',
    'https://controlsystem-roan.vercel.app',
    'http://localhost:3000',
    'http://localhost:5500',
  ],
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Cookie']
}));

// ═══════════════════════════════════════════
// ⚠️ CRITICAL ORDER: Paddle webhook MUST be registered BEFORE express.json()
// ═══════════════════════════════════════════
app.post(
  '/api/webhooks/paddle',
  express.raw({ type: 'application/json' }),
  handlePaddleWebhook
);

// ─── JSON parser (after webhook) ───
// Increased limit to 5MB to accommodate Base64 logo uploads
app.use(express.json({ limit: '5mb' }));
app.use(cookieParser());
app.use(passport.initialize());

// ✅ FIX: Bridge BOTH separated cookie names → Authorization header
app.use((req, res, next) => {
  const token = req.cookies?.skyline_admin_token || req.cookies?.skyline_user_token;
  if (token && !req.headers.authorization) {
    req.headers.authorization = `Bearer ${token}`;
  }
  next();
});

// Connect to MongoDB Atlas
mongoose.connect(process.env.MONGODB_URI)
  .then(() => console.log('✅ MongoDB connected'))
  .catch(err => console.error('❌ MongoDB connection error:', err));

// Mount Routes
app.use('/api/auth', authRoutes);
app.use('/api/locations', locationRoutes);
app.use('/api/industries', industryRoutes);
app.use('/api/search', searchRoutes);
app.use('/api/leads', leadRoutes); 
app.use('/api/history', historyRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/subscription', subscriptionRoutes);

// ═══════════════════════════════════════════
// ✅ NEW ROUTE: STRATEGY 3 WHITE LABEL REPORTS
// ═══════════════════════════════════════════

// Simple Auth Middleware for this specific route to ensure req.user is populated
async function authenticateToken(req, res, next) {
  try {
    const token = req.cookies?.[USER_COOKIE] || req.cookies?.[ADMIN_COOKIE] || 
                  (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : null);
    
    if (!token) return res.status(401).json({ ok: false, error: 'Not authenticated' });

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const userId = decoded.userId;
    
    // Fetch full user doc (needed for consumeCredits method)
    const user = await User.findById(userId);
    if (!user) return res.status(401).json({ ok: false, error: 'User not found' });
    
    req.user = user;
    next();
  } catch (err) {
    return res.status(401).json({ ok: false, error: 'Invalid token' });
  }
}

app.post('/api/reports/generate', authenticateToken, async (req, res) => {
  try {
    const { companyIds, whiteLabel, brandingOverride } = req.body; // ✅ Accept override

    // 1. TIER CHECK: Must be Agency
    if (req.user.subscriptionTier !== 'agency') {
      return res.status(403).json({ 
        error: 'FORBIDDEN', 
        message: 'White-label reports are exclusive to Agency tier users.' 
      });
    }

    // 2. CREDIT COST CALCULATION
    const cost = whiteLabel ? 5 : 0;

    // 3. BALANCE CHECK (Pre-flight)
    const state = req.user.getCreditState();
    if (state.totalRemaining < cost) {
      return res.status(402).json({ 
        error: 'INSUFFICIENT_CREDITS', 
        message: `You need ${cost} credits for this report. You have ${state.totalRemaining}.`,
        required: cost,
        available: state.totalRemaining,
        upgradeUrl: '/Plan.html'
      });
    }

    // 4. SECURE DATA FETCH (IDOR Guard)
    // Ensure all requested IDs belong to THIS user
    const leads = await Lead.find({ 
      userId: req.user._id, 
      companyId: { $in: companyIds } 
    }).lean();

    if (!leads.length) {
      return res.status(404).json({ error: 'NO_DATA', message: 'No valid companies found for this request.' });
    }

    // Limit batch size to prevent server crash
    if (leads.length > 50) {
      return res.status(400).json({ error: 'LIMIT_EXCEEDED', message: 'Maximum 50 companies per report.' });
    }

    // 5. DETERMINE FINAL BRANDING CONFIG
    // Priority: Request Override > User Default > Fallback
    let finalBranding = req.user.agencyBranding || {};
    
    if (whiteLabel && brandingOverride) {
      // Merge override into default (so missing fields fall back to user prefs)
      finalBranding = {
        ...finalBranding,
        ...brandingOverride
      };
    }

    // 6. GENERATE PDF
    let pdfBuffer;
    try {
      pdfBuffer = await ReportGenerator.create(leads, finalBranding, whiteLabel);
    } catch (genErr) {
      console.error('[ReportGen] Generation Failed:', genErr);
      // Do NOT deduct credits on failure
      return res.status(500).json({ error: 'GENERATION_FAILED', message: 'Server error generating PDF. No credits charged.' });
    }

    // 7. ATOMIC DEDUCTION (Only on Success)
    if (cost > 0) {
      const consumed = req.user.consumeCredits(cost);
      if (!consumed) {
        // Race condition safety net
        return res.status(409).json({ error: 'CONFLICT', message: 'Credit balance changed during generation. Please retry.' });
      }
      await req.user.save();
      console.log(`[ReportGen] User ${req.user._id} charged ${cost} credits for White Label report.`);
    }

    // 8. SEND RESPONSE
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Skyline_Report_${Date.now()}.pdf"`);
    res.send(pdfBuffer);

  } catch (err) {
    console.error('[Reports] Critical Error:', err);
