const express = require('express');
const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const User = require('./User');

const router = express.Router();

// ✅ Configure Google OAuth Strategy
passport.use(new GoogleStrategy({
    clientID: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    callbackURL: `${process.env.BACKEND_URL || 'https://skyline-backend-8s0b.onrender.com'}/api/auth/google/callback`,
    scope: ['profile', 'email']
  },
  async (accessToken, refreshToken, profile, done) => {
    try {
      let user = await User.findOne({ googleId: profile.id });
      
      if (!user) {
        user = await User.create({
          fullName: profile.displayName,
          email: profile.emails[0].value,
          googleId: profile.id,
          passwordHash: null // OAuth users have no password
        });
      }
      
      return done(null, user);
    } catch (err) {
      return done(err, null);
    }
  }
));

// ✅ FIXED: GET /api/auth/google - Initiates REAL Passport OAuth redirect
// This issues a 302 to accounts.google.com, NOT a JSON response
router.get('/google', passport.authenticate('google', { 
  scope: ['profile', 'email'],
  prompt: 'consent' 
}));

// ✅ GET /api/auth/google/callback - Processes OAuth token exchange
router.get('/google/callback',
  passport.authenticate('google', { session: false, failureRedirect: '/signup?error=oauth_failed' }),
  (req, res) => {
    const token = jwt.sign(
      { userId: req.user._id, email: req.user.email },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );
    
    // Redirect back to frontend with JWT in query param
    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
    res.redirect(`${frontendUrl}/dashboard?token=${token}`);
  }
);

// ✅ POST /api/auth/register - Email/password registration
router.post('/register', async (req, res) => {
  try {
    const { fullName, email, password } = req.body;

    // Server-side validation (authoritative)
    if (!fullName || !email || !password) {
      return res.status(400).json({ message: 'All fields are required' });
    }
    
    if (password.length < 8) {
      return res.status(400).json({ message: 'Password must be at least 8 characters' });
    }

    // Check existing user
    const existingUser = await User.findOne({ email: email.toLowerCase() });
    if (existingUser) {
      return res.status(409).json({ message: 'Email already registered' });
    }

    // Create user with hashed password
    const salt = await bcrypt.genSalt(12);
    const passwordHash = await bcrypt.hash(password, salt);
    
    const user = await User.create({
      fullName,
      email: email.toLowerCase(),
      passwordHash,
      googleId: null
    });

    // Generate JWT
    const token = jwt.sign(
      { userId: user._id, email: user.email },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.status(201).json({
      message: 'Account created successfully',
      token,
      redirectUrl: '/dashboard'
    });

  } catch (err) {
    console.error('Registration error:', err);
    res.status(500).json({ message: 'Internal server error during registration' });
  }
});

module.exports = router;
