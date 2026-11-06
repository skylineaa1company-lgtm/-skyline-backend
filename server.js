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
const leadRoutes = require('./leadRoutes'); // ✅ NEW: leads routes

const app = express();

// CORS: Allow only your Vercel frontend with explicit preflight support
app.use(cors({
  origin: process.env.FRONTEND_URL || 'http://localhost:3000',
  credentials: true,
  methods: ['GET', 'POST', 'DELETE', 'OPTIONS'], // ✅ added DELETE
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json());
app.use(cookieParser());
app.use(passport.initialize());

// Bridge HttpOnly cookie to Authorization header
app.use((req, res, next) => {
  if (req.cookies.auth_token && !req.headers.authorization) {
    req.headers.authorization = `Bearer ${req.cookies.auth_token}`;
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
app.use('/api/leads', leadRoutes); // ✅ NEW: mount leads

// Basic health check
app.get('/health', (req, res) => res.status(200).json({ status: 'ok' }));

// Ultra-minimal endpoint for external uptime monitors
app.get('/api/health', (req, res) => {
  res.status(200).json({ ok: true });
});

// Start server on Render's assigned port
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
});
