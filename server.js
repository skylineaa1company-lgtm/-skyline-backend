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
app.use(express.json({ limit: '10kb' }));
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
    const { companyIds, whiteLabel } = req.body;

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
    // Note: Adjust field name based on your actual Lead schema (companyId vs _id)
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

    // 5. GENERATE PDF
    let pdfBuffer;
    try {
      pdfBuffer = await ReportGenerator.create(leads, req.user.agencyBranding, whiteLabel);
    } catch (genErr) {
      console.error('[ReportGen] Generation Failed:', genErr);
      // Do NOT deduct credits on failure
      return res.status(500).json({ error: 'GENERATION_FAILED', message: 'Server error generating PDF. No credits charged.' });
    }

    // 6. ATOMIC DEDUCTION (Only on Success)
    if (cost > 0) {
      const consumed = req.user.consumeCredits(cost);
      if (!consumed) {
        // Race condition safety net
        return res.status(409).json({ error: 'CONFLICT', message: 'Credit balance changed during generation. Please retry.' });
      }
      await req.user.save();
      console.log(`[ReportGen] User ${req.user._id} charged ${cost} credits for White Label report.`);
    }

    // 7. SEND RESPONSE
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Skyline_Report_${Date.now()}.pdf"`);
    res.send(pdfBuffer);

  } catch (err) {
    console.error('[Reports] Critical Error:', err);
    res.status(500).json({ error: 'SERVER_ERROR', message: 'Unexpected error processing report.' });
  }
});

// Basic health check
app.get('/health', (req, res) => res.status(200).json({ status: 'ok' }));
app.get('/api/health', (req, res) => res.status(200).json({ ok: true }));

// ✅ FIX O10: 404 handler for unknown API routes
app.use('/api/*', (req, res) => {
  res.status(404).json({ ok: false, error: 'Endpoint not found' });
});

// ✅ FIX C3: Global error handler
app.use((err, req, res, _next) => {
  console.error('[unhandled error]', err?.stack || err?.message || err);
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ ok: false, error: 'Invalid request format' });
  }
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ ok: false, error: 'Request too large' });
  }
  res.status(500).json({ ok: false, error: 'Something went wrong. Please try again.' });
});

// Start server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
});
