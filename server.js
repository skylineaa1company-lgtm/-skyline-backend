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
const adminRoutes = require('./adminRoutes');   // ⭐ NEW

// ⭐ Paddle imports
const { handlePaddleWebhook } = require('./paddleWebhook');
const subscriptionRoutes = require('./subscriptionRoutes');

const app = express();

// ✅ CORS: allow Vercel frontend + localhost dev, with credentials + cookies
app.use(cors({
  origin: [
    'https://skylineapp-frontend.vercel.app', // ✅ Your current live frontend
    process.env.FRONTEND_URL || 'https://skylineai-app.vercel.app', // Fallback/Env var
    'https://controlsystem-roan.vercel.app',  // ⭐ NEW — control system
    'http://localhost:3000',
    'http://localhost:5500',
  ],
  credentials: true, // CRITICAL: Allows cookies to be sent cross-domain
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Cookie']
}));

// ═══════════════════════════════════════════
// ⚠️ CRITICAL ORDER: Paddle webhook MUST be registered BEFORE express.json()
// Because signature verification needs the RAW body, not parsed JSON.
// ═══════════════════════════════════════════
app.post(
  '/api/webhooks/paddle',
  express.raw({ type: 'application/json' }),
  handlePaddleWebhook
);

// ─── JSON parser (after webhook) ───
app.use(express.json());
app.use(cookieParser());
app.use(passport.initialize());

// Bridge HttpOnly cookie → Authorization header
app.use((req, res, next) => {
  if (req.cookies.auth_token && !req.headers.authorization) {
    req.headers.authorization = `Bearer ${req.cookies.auth_token}`;
  }
  next();
});

// ✅ TEMP DEBUG
app.use(['/api/search', '/api/leads', '/api/history'], (req, res, next) => {
  console.log(`[debug] ${req.method} ${req.originalUrl}`,
    '| cookie:', req.cookies.auth_token ? 'YES' : 'NO',
    '| auth-header:', req.headers.authorization ? 'YES' : 'NO',
    '| origin:', req.headers.origin || 'none');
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
app.use('/api/admin', adminRoutes);   // ⭐ NEW
app.use('/api/subscription', subscriptionRoutes);

// Basic health check
app.get('/health', (req, res) => res.status(200).json({ status: 'ok' }));
app.get('/api/health', (req, res) => res.status(200).json({ ok: true }));

// Start server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
});
