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
const leadRoutes = require('./leadRoutes'); // ✅ Added
const historyRoutes = require('./historyRoutes');
const adminRoutes = require('./adminRoutes');

// ⭐ Paddle imports
const { handlePaddleWebhook } = require('./paddleWebhook');
const subscriptionRoutes = require('./subscriptionRoutes');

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
  // ✅ FIX: PATCH added — required by admin correction-report status updates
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
// ✅ FIX C4: Explicit body limit — signup payloads are ~200 bytes,
//    10kb is generous enough for any legitimate request
app.use(express.json({ limit: '10kb' }));
app.use(cookieParser());
app.use(passport.initialize());

// ✅ FIX: Bridge BOTH separated cookie names → Authorization header
// skyline_user_token  = regular user sessions (Skyline app)
// skyline_admin_token = admin sessions (Control System)
// Admin cookie checked first so admin routes prefer the admin session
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
app.use('/api/leads', leadRoutes); // ✅ Registered
app.use('/api/history', historyRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/subscription', subscriptionRoutes);

// Basic health check
app.get('/health', (req, res) => res.status(200).json({ status: 'ok' }));
app.get('/api/health', (req, res) => res.status(200).json({ ok: true }));

// ✅ FIX O10: 404 handler for unknown API routes
app.use('/api/*', (req, res) => {
  res.status(404).json({ ok: false, error: 'Endpoint not found' });
});

// ✅ FIX C3: Global error handler — catches unhandled errors from any middleware/route
// Prevents Express default (HTML + stack trace) from reaching the client
app.use((err, req, res, _next) => {
  // Log the real error server-side for debugging
  console.error('[unhandled error]', err?.stack || err?.message || err);

  // Map known Express errors to friendly messages
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ ok: false, error: 'Invalid request format' });
  }
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ ok: false, error: 'Request too large' });
  }

  // Everything else gets a generic message — never expose internals
  res.status(500).json({ ok: false, error: 'Something went wrong. Please try again.' });
});

// Start server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
});
