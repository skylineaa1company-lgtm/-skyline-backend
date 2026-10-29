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
      
      // ✅ NEW: Reject Google sign-in if no existing account
      if (!user) {
        return done(null, false, { message: 'no_account' });
      }
      
      return done(null, user);
    } catch (err) {
      return done(err, null);
    }
  }
));

// ✅ GET /api/auth/google - Forces Account Chooser Screen
router.get('/google', passport.authenticate('google', { 
  scope: ['profile', 'email'],
  prompt: 'select_account'
}));

// ✅ SECURE: GET /api/auth/google/callback - Now rejects new Google users
router.get('/google/callback',
  passport.authenticate('google', { 
    session: false, 
    failureRedirect: `${process.env.BACKEND_URL || 'https://skyline-backend-8s0b.onrender.com'}/api/auth/google/failure`
  }),
  (req, res) => {
    // Reset attempt counter on successful login
    res.clearCookie('google_fail_count');
    
    const token = jwt.sign(
      { userId: req.user._id, email: req.user.email },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );
    
    res.cookie('auth_token', token, {
      httpOnly: true, secure: true, sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000
    });
    
    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
    res.redirect(`${frontendUrl}/Home.html`);
  }
);

// ✅ NEW: Handle Google OAuth failures + track attempts
router.get('/google/failure', (req, res) => {
  const currentCount = parseInt(req.cookies.google_fail_count || '0', 10);
  const newCount = currentCount + 1;
  
  res.cookie('google_fail_count', newCount.toString(), {
    httpOnly: true, secure: true, sameSite: 'lax',
    maxAge: 24 * 60 * 60 * 1000 // 24 hours
  });
  
  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
  
  if (newCount >= 3) {
    // ✅ After 3 failures, redirect to signup page
    res.redirect(`${frontendUrl}/index.html?msg=create_account_required`);
  } else {
    // Show error on login page with remaining attempts
    const remaining = 3 - newCount;
    res.redirect(`${frontendUrl}/Login.html?error=no_google_account&attempts=${remaining}`);
  }
});

// ✅ SECURE: POST /api/auth/register
router.post('/register', async (req, res) => {
  try {
    const { fullName, username, email, password } = req.body;

    if (!fullName || !username || !email || !password) {
      return res.status(400).json({ message: 'All fields are required' });
    }
    
    if (password.length < 8) {
      return res.status(400).json({ message: 'Password must be at least 8 characters' });
    }

    const existingUser = await User.findOne({ 
      $or: [
        { username: username.toLowerCase() }, 
        { email: email.toLowerCase() }
      ] 
    });
    
    if (existingUser) {
      const conflictField = existingUser.username === username.toLowerCase() ? 'Username' : 'Email';
      return res.status(409).json({ message: `${conflictField} already registered` });
    }

    const salt = await bcrypt.genSalt(12);
    const passwordHash = await bcrypt.hash(password, salt);
    
    const user = await User.create({
      fullName,
      username: username.toLowerCase(),
      email: email.toLowerCase(),
      passwordHash,
      googleId: null
    });

    const token = jwt.sign(
      { userId: user._id, email: user.email },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.cookie('auth_token', token, {
      httpOnly: true, secure: true, sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000
    });

    res.status(201).json({
      message: 'Account created successfully',
      redirectUrl: '/Home.html'
    });

  } catch (err) {
    console.error('Registration error:', err);
    res.status(500).json({ message: 'Internal server error during registration' });
  }
});

// ✅ NEW: POST /api/auth/login - Accepts username OR email + mandatory password
router.post('/login', async (req, res) => {
  try {
    const { identifier, password } = req.body;

    if (!identifier || !password) {
      return res.status(400).json({ message: 'Username/email and password are required' });
    }

    const user = await User.findOne({ 
      $or: [
        { username: identifier.toLowerCase() }, 
        { email: identifier.toLowerCase() }
      ] 
    }).select('+passwordHash');

    if (!user || !user.passwordHash) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    const token = jwt.sign(
      { userId: user._id, email: user.email },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.cookie('auth_token', token, {
      httpOnly: true, secure: true, sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000
    });

    res.json({
      message: 'Login successful',
      redirectUrl: '/Home.html'
    });

  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ message: 'Internal server error during login' });
  }
});

module.exports = router;
