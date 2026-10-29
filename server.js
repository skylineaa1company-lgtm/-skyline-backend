require('dotenv').config();
const express = require('express');
const cors = require('cors');
const passport = require('passport');
const mongoose = require('mongoose');
const cookieParser = require('cookie-parser'); // ✅ Required for reading HttpOnly cookies
const authRoutes = require('./authRoutes');

const app = express();

// ✅ CORS: Allow only your Vercel frontend
app.use(cors({
  origin: process.env.FRONTEND_URL || 'http://localhost:3000',
  credentials: true,
  methods: ['GET', 'POST'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json());
app.use(cookieParser()); // ✅ Parse incoming cookies before auth middleware
app.use(passport.initialize());

// ✅ CRITICAL: Bridge HttpOnly cookie to Authorization header
// Existing API endpoints expect Bearer tokens; this extracts it from the secure cookie
app.use((req, res, next) => {
  if (req.cookies.auth_token && !req.headers.authorization) {
    req.headers.authorization = `Bearer ${req.cookies.auth_token}`;
  }
  next();
});

// ✅ Connect to MongoDB Atlas
mongoose.connect(process.env.MONGODB_URI)
  .then(() => console.log('✅ MongoDB connected'))
  .catch(err => console.error(' MongoDB connection error:', err));

// ✅ Mount auth routes AFTER cookie middleware
app.use('/api/auth', authRoutes);

// ✅ Health check for Render
app.get('/health', (req, res) => res.status(200).json({ status: 'ok' }));

// ✅ Start server on Render's assigned port
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
});
