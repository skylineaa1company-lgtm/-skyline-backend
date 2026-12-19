require('dotenv').config();

// ── Boot-time environment validation (fail fast in production) ──
const REQUIRED_ENV = ['JWT_SECRET', 'MONGODB_URI', 'ADMIN_EMAILS', 'OPENAI_API_KEY'];
// Paddle is dormant (provider rejected Skyline). Its env is only required if re-enabled.
if (String(process.env.PADDLE_ENABLED || 'false').toLowerCase() === 'true') {
  REQUIRED_ENV.push('PADDLE_API_KEY', 'PADDLE_WEBHOOK_SECRET');
}
// Flutterwave payments — warn loudly but boot without them (checkout returns 503 until set).
const FLW_ENV = ['FLW_SECRET_KEY', 'FLW_PUBLIC_KEY', 'FLW_WEBHOOK_SECRET_HASH'];
const missingFlw = FLW_ENV.filter((k) => !process.env[k]);
if (missingFlw.length) {
  console.warn('[Flutterwave] missing env (payments disabled until set): ' + missingFlw.join(', '));
}
const missingEnv = REQUIRED_ENV.filter((k) => !process.env[k]);
if (missingEnv.length) {
  console.error(`[boot] Missing required environment variables: ${missingEnv.join(', ')}`);
  if ((process.env.NODE_ENV || '').toLowerCase() === 'production') {
    console.error('[boot] Refusing to start in production without required configuration.');
    process.exit(1);
  }
  console.warn('[boot] Continuing in non-production with missing configuration.');
}

// ── Crash insurance: log stray async failures instead of dying silently ──
process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err && err.stack ? err.stack : err);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err && err.stack ? err.stack : err);
  process.exit(1); // state is unsafe after an uncaught exception; the host restarts us
});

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
const templateRoutes = require('./templateRoutes');
const outreachRoutes = require('./outreachRoutes');

// ✅ Strategy 3 Imports
const ReportGenerator = require('./ReportGenerator');
const { REPORT_PRICING, whiteLabelCost } = require('./reportPricing');
const MarketplaceLedger = require('./MarketplaceLedger');
const User = require('./User');
const Lead = require('./Lead');
const jwt = require('jsonwebtoken');
const { USER_COOKIE, ADMIN_COOKIE } = require('./auth');

// ❌ DO NOT IMPORT SavedCompany.js HERE - It has routes that crash on startup
// const SavedCompany = require('./SavedCompany'); 

// ✅ DEFINE SAVED COMPANY MODEL LOCALLY (Safe from route conflicts)
// Using mongoose.models check prevents OverwriteModelError if other files load it first
let SavedCompany;
if (mongoose.models.SavedCompany) {
  SavedCompany = mongoose.model('SavedCompany');
} else {
  const SavedCompanySchema = new mongoose.Schema({
      userId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
      companyId: { type: String, required: true, index: true },
      companyData: { type: mongoose.Schema.Types.Mixed, required: true },
      savedAt: { type: Date, default: Date.now }
  }, { versionKey: false });

  SavedCompanySchema.index({ userId: 1, companyId: 1 }, { unique: true });
  SavedCompany = mongoose.model('SavedCompany', SavedCompanySchema);
}

const app = express();

// ✅ CORS
app.use(cors({
  origin: [
    'https://www.skylinehq.app',
    process.env.FRONTEND_URL || 'https://skylineai-app.vercel.app',
    'https://controlsystem-roan.vercel.app',
    'http://localhost:3000',
    'http://localhost:5500',
  ],
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Cookie'],
  // Lets the frontend read the PDF filename and post-charge balance cross-origin
  exposedHeaders: ['Content-Disposition', 'Content-Length', 'x-credits-remaining']
}));

// ═══════════════════════════════════════════
// ⚠️ CRITICAL: Paddle webhook BEFORE express.json()
// ═══════════════════════════════════════════
app.post(
  '/api/webhooks/paddle',
  express.raw({ type: 'application/json' }),
  handlePaddleWebhook
);

// ─── JSON parser (after webhook) ───
app.use(express.json({ limit: '5mb' }));
app.use(cookieParser());
app.use(passport.initialize());

// ✅ Bridge cookie names → Authorization header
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
app.use('/api/admin', require('./adminControlRoutes'));
app.use('/api/subscription', subscriptionRoutes);
app.use('/api/templates', templateRoutes);
const flwRoutes = require('./flwRoutes');
app.use('/api/payments/flw', flwRoutes);

app.use('/api/outreach', outreachRoutes);

// ═══════════════════════════════════════════
// ✅ STRATEGY 3: WHITE LABEL REPORTS ROUTE
// ═══════════════════════════════════════════

async function authenticateToken(req, res, next) {
  try {
    const token = req.cookies?.[USER_COOKIE] || req.cookies?.[ADMIN_COOKIE] ||
                  (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : null);

    if (!token) return res.status(401).json({ ok: false, error: 'Not authenticated' });

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const userId = decoded.userId;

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
    const { companyIds, whiteLabel, brandingOverride } = req.body;
    const isWhite = Boolean(whiteLabel);

    // ✅ DEBUG LOGS (summary only — never dump the body: brandingOverride can carry base64 logos)
    console.log('[ReportGen] User Tier:', req.user.subscriptionTier, '| White-Label:', isWhite, '| Companies requested:', Array.isArray(companyIds) ? companyIds.length : 'invalid');

    // 1. VALIDATE SELECTION
    if (!Array.isArray(companyIds) || !companyIds.length ||
        companyIds.length > REPORT_PRICING.maxCompanies ||
        companyIds.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(id))) {
      return res.status(400).json({
        error: 'INVALID_SELECTION',
        message: `Select between 1 and ${REPORT_PRICING.maxCompanies} saved companies to generate a report.`
      });
    }

    // 4. SECURE DATA FETCH - Query savedcompanies collection
    let leads = [];
    
    console.log('[ReportGen] Searching in savedcompanies collection...');
    
    const savedCompanies = await SavedCompany.find({
      userId: req.user._id,
      companyId: { $in: companyIds }
    }).lean();

    console.log('[ReportGen] Saved Companies Found:', savedCompanies.length);

    // Transform to match ReportGenerator expectations
    leads = ReportGenerator.prepareSavedCompanies(savedCompanies);

    if (!leads.length) {
      return res.status(404).json({ error: 'NO_DATA', message: 'No valid companies found for this request.' });
    }

    if (leads.length > REPORT_PRICING.maxCompanies) {
      return res.status(400).json({ error: 'LIMIT_EXCEEDED', message: `Maximum ${REPORT_PRICING.maxCompanies} companies per report.` });
    }

    // 5. DYNAMIC PRICING — white-label: 1 credit per 5 companies (Agency: half price). Standard: free.
    const isAgency = req.user.subscriptionTier === 'agency';
    const cost = isWhite ? whiteLabelCost(leads.length, isAgency) : 0;

    // 6. FREE STANDARD DAILY CAP (abuse guard — white-label is self-limiting because it costs credits)
    if (!isWhite) {
      const dayStart = new Date();
      dayStart.setUTCHours(0, 0, 0, 0);
      const freeToday = await MarketplaceLedger.countDocuments({
        userId: req.user._id,
        type: 'report_generation',
        creditsMilli: 0,
        createdAt: { $gte: dayStart }
      });
      if (freeToday >= REPORT_PRICING.freeStandardDailyLimit) {
        return res.status(429).json({
          error: 'REPORT_LIMIT',
          message: `Free standard reports are limited to ${REPORT_PRICING.freeStandardDailyLimit} per day (resets midnight UTC). White-Label reports stay available for a small credit cost.`,
          limit: REPORT_PRICING.freeStandardDailyLimit
        });
      }
    }

    // 7. BALANCE CHECK (charge happens only after successful generation)
    const state = req.user.getCreditState();
    if (state.totalRemaining < cost) {
      return res.status(402).json({
        error: 'INSUFFICIENT_CREDITS',
        message: `This White-Label report costs ${cost} ${cost === 1 ? 'credit' : 'credits'} (${leads.length} ${leads.length === 1 ? 'company' : 'companies'}). You have ${state.totalRemaining} ${state.totalRemaining === 1 ? 'credit' : 'credits'}.`,
        required: cost,
        available: state.totalRemaining,
        upgradeUrl: '/Plan.html'
      });
    }

    // 8. DETERMINE FINAL BRANDING
    let finalBranding = req.user.agencyBranding || {};
    if (whiteLabel && brandingOverride) {
      finalBranding = { ...finalBranding, ...brandingOverride };
    }

    // 9. GENERATE PDF
    let pdfBuffer;
    try {
      pdfBuffer = await ReportGenerator.create(leads, finalBranding, whiteLabel);
    } catch (genErr) {
      console.error('[ReportGen] Generation Failed:', genErr);
      return res.status(500).json({ error: 'GENERATION_FAILED', message: 'Server error generating PDF. No credits charged.' });
    }

    // 10. ATOMIC DEDUCTION (Only on Success)
    if (cost > 0) {
      const consumed = req.user.consumeCredits(cost);
      if (!consumed) {
        return res.status(409).json({ error: 'CONFLICT', message: 'Credit balance changed during generation. Please retry.' });
      }
      await req.user.save();
      console.log(`[ReportGen] User ${req.user._id} charged ${cost} credits for White Label report.`);
    }

    // 11. LEDGER ENTRY (receipt + free-report daily-cap counter) — non-critical
    try {
      await MarketplaceLedger.create({
        userId: req.user._id,
        type: 'report_generation',
        creditsMilli: cost * 1000,
        entryKey: `report:${isWhite ? 'wl' : 'std'}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`
      });
    } catch (ledgerErr) {
      console.error('[ReportGen] Ledger entry failed (report still delivered):', ledgerErr.message);
    }

    // 12. SEND RESPONSE
    try {
      res.setHeader('x-credits-remaining', String(req.user.getCreditState().totalRemaining));
    } catch (_) { /* informational header only */ }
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

// ✅ 404 handler
app.use('/api/*', (req, res) => {
  res.status(404).json({ ok: false, error: 'Endpoint not found' });
});

// ✅ Global error handler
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
// Skyline Autopilot: arm the daily official-template cycle (kill switch: AUTOPILOT_ENABLED=false).
try {
  const { startAutopilotScheduler } = require('./templateAutopilot');
  startAutopilotScheduler();
} catch (autopilotErr) {
  console.error('[Autopilot] scheduler failed to arm:', autopilotErr && autopilotErr.message ? autopilotErr.message : autopilotErr);
}

app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
});
