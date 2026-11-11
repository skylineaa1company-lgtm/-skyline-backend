const express = require('express');
const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const User = require('./User');
const SearchHistory = require('./SearchHistory');
const SavedCompany = require('./SavedCompany');

const router = express.Router();

// ✅ Cookie options for cross-site (Vercel → Render) — sameSite must be 'none'
const COOKIE_OPTS = {
  httpOnly: true,
  secure: true,
  sameSite: 'none',
};

// ✅ Verify a token AND that its sessionVersion matches the user's current one.
// Returns the user document or throws. Used by every protected route.
async function requireValidSession(req) {
  const token =
    req.cookies?.auth_token ||
    (typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')
      ? req.headers.authorization.slice(7)
      : null);

  if (!token) {
    const err = new Error('Not authenticated');
    err.status = 401;
    throw err;
  }

  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch (e) {
    const err = new Error('Invalid or expired token');
    err.status = 401;
    throw err;
  }

  const userId = decoded.userId;
  if (!userId) {
    const err = new Error('Invalid token payload');
    err.status = 401;
    throw err;
  }

  const user = await User.findById(userId);
  if (!user) {
    const err = new Error('User not found');
    err.status = 404;
    throw err;
  }

  // ✅ Session version check — if user logged out all devices, JWTs issued
  // before that have an older sessionVersion and are rejected here.
  const tokenVersion = typeof decoded.sessionVersion === 'number' ? decoded.sessionVersion : 0;
  const currentVersion = typeof user.sessionVersion === 'number' ? user.sessionVersion : 0;
  if (tokenVersion !== currentVersion) {
    const err = new Error('Session expired — please log in again');
    err.status = 401;
    throw err;
  }

  return user;
}

// Helper: sign a JWT with sessionVersion baked in
function signToken(user, expiresIn = '7d') {
  return jwt.sign(
    {
      userId: user._id,
      email: user.email,
      sessionVersion: typeof user.sessionVersion === 'number' ? user.sessionVersion : 0,
    },
    process.env.JWT_SECRET,
    { expiresIn }
  );
}

// Configure Google OAuth Strategy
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
        return done(null, false, { message: 'no_account' });
      }
      return done(null, user);
    } catch (err) {
      return done(err, null);
    }
  }
));

// GET /api/auth/google
router.get('/google', passport.authenticate('google', {
  scope: ['profile', 'email'],
  prompt: 'select_account'
}));

// GET /api/auth/google/callback
router.get('/google/callback',
  passport.authenticate('google', {
    session: false,
    failureRedirect: `${process.env.BACKEND_URL || 'https://skyline-backend-8s0b.onrender.com'}/api/auth/google/failure`
  }),
  (req, res) => {
    res.clearCookie('google_fail_count');

    const token = signToken(req.user);

    res.cookie('auth_token', token, {
      ...COOKIE_OPTS,
      maxAge: 7 * 24 * 60 * 60 * 1000
    });

    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
    res.redirect(`${frontendUrl}/Home.html`);
  }
);

// Google failure + attempt tracking
router.get('/google/failure', (req, res) => {
  const currentCount = parseInt(req.cookies.google_fail_count || '0', 10);
  const newCount = currentCount + 1;

  res.cookie('google_fail_count', newCount.toString(), {
    httpOnly: true, secure: true, sameSite: 'none',
    maxAge: 24 * 60 * 60 * 1000
  });

  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';

  if (newCount >= 3) {
    res.redirect(`${frontendUrl}/index.html?msg=create_account_required`);
  } else {
    const remaining = 3 - newCount;
    res.redirect(`${frontendUrl}/Login.html?error=no_google_account&attempts=${remaining}`);
  }
});

// POST /api/auth/register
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

    const token = signToken(user);

    res.cookie('auth_token', token, {
      ...COOKIE_OPTS,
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

// POST /api/auth/login
router.post('/login', async (req, res) => {
  try {
    const { identifier, password, rememberMe } = req.body;

    if (!identifier || !password) {
      return res.status(400).json({ message: 'Username/Email and password are required' });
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

    const expiresIn = rememberMe ? '30d' : '7d';
    const token = signToken(user, expiresIn);

    const maxAge = rememberMe
      ? 30 * 24 * 60 * 60 * 1000
      : 7 * 24 * 60 * 60 * 1000;

    res.cookie('auth_token', token, {
      ...COOKIE_OPTS,
      maxAge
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

// ✅ GET /api/auth/me — user profile + location + stats
router.get('/me', async (req, res) => {
    try {
        const user = await requireValidSession(req);

        let totalSearches = 0;
        let totalSavedCompanies = 0;
        try {
            const [searchCount, savedCount] = await Promise.all([
                SearchHistory.countDocuments({ userId: user._id }),
                SavedCompany.countDocuments({ userId: user._id }),
            ]);
            totalSearches = searchCount;
            totalSavedCompanies = savedCount;
        } catch (countErr) {
            console.warn('[auth /me] stats count failed:', countErr?.message || countErr);
        }

        res.json({
            ok: true,
            user: {
                fullName: user.fullName || null,
                username: user.username || null,
                email: user.email || null,
                location: {
                    city:    user.location?.city    || '',
                    state:   user.location?.state   || '',
                    country: user.location?.country || '',
                },
                stats: {
                    totalSearches,
                    totalSavedCompanies,
                },
            },
        });
    } catch (err) {
        const status = err.status || 500;
        if (status >= 500) console.error('[auth /me] error:', err?.message || err);
        res.status(status).json({ ok: false, error: err.message || 'Failed to load user profile' });
    }
});

// ✅ POST /api/auth/username
router.post('/username', async (req, res) => {
    try {
        const user = await requireValidSession(req);

        const { username } = req.body;
        if (!username || typeof username !== 'string') {
            return res.status(400).json({ ok: false, error: 'Username is required' });
        }

        const cleanUsername = username.toLowerCase().trim();

        if (cleanUsername.length < 3 || cleanUsername.length > 30) {
            return res.status(400).json({ ok: false, error: 'Username must be 3-30 characters' });
        }
        if (!/^[a-z0-9_]+$/.test(cleanUsername)) {
            return res.status(400).json({ ok: false, error: 'Only letters, numbers, and underscores allowed' });
        }

        const taken = await User.findOne({ username: cleanUsername, _id: { $ne: user._id } });
        if (taken) {
            return res.status(409).json({ ok: false, error: 'Username already taken' });
        }

        const updated = await User.findByIdAndUpdate(
            user._id,
            { username: cleanUsername },
            { new: true, runValidators: true }
        );

        res.json({
            ok: true,
            user: {
                fullName: updated.fullName || null,
                username: updated.username || null,
                email: updated.email || null,
                location: {
                    city:    updated.location?.city    || '',
                    state:   updated.location?.state   || '',
                    country: updated.location?.country || '',
                },
            },
        });
    } catch (err) {
        const status = err.status || 500;
        if (status >= 500) console.error('[auth /username] error:', err?.message || err);
        res.status(status).json({ ok: false, error: err.message || 'Failed to update username' });
    }
});

// ✅ POST /api/auth/change-password
router.post('/change-password', async (req, res) => {
    try {
        const userDoc = await requireValidSession(req);

        const { currentPassword, newPassword } = req.body;

        if (!currentPassword || typeof currentPassword !== 'string') {
            return res.status(400).json({ ok: false, error: 'Current password is required' });
        }
        if (!newPassword || typeof newPassword !== 'string') {
            return res.status(400).json({ ok: false, error: 'New password is required' });
        }
        if (newPassword.length < 8) {
            return res.status(400).json({ ok: false, error: 'New password must be at least 8 characters' });
        }
        if (currentPassword === newPassword) {
            return res.status(400).json({ ok: false, error: 'New password must be different from current' });
        }

        const user = await User.findById(userDoc._id).select('+passwordHash');
        if (!user) {
            return res.status(404).json({ ok: false, error: 'User not found' });
        }

        if (!user.passwordHash) {
            return res.status(400).json({ ok: false, error: 'This account has no password set (Google sign-in)' });
        }

        const isMatch = await user.comparePassword(currentPassword);
        if (!isMatch) {
            return res.status(401).json({ ok: false, error: 'Current password is incorrect' });
        }

        const salt = await bcrypt.genSalt(12);
        user.passwordHash = await bcrypt.hash(newPassword, salt);
        await user.save();

        res.json({ ok: true, message: 'Password updated successfully' });
    } catch (err) {
        const status = err.status || 500;
        if (status >= 500) console.error('[auth /change-password] error:', err?.message || err);
        res.status(status).json({ ok: false, error: err.message || 'Failed to update password' });
    }
});

// ✅ POST /api/auth/location
router.post('/location', async (req, res) => {
    try {
        const user = await requireValidSession(req);

        const { city, state, country } = req.body || {};

        if (!city || typeof city !== 'string' || city.trim().length === 0) {
            return res.status(400).json({ ok: false, error: 'City is required' });
        }

        const cleanCity    = typeof city    === 'string' ? city.trim()    : '';
        const cleanState   = typeof state   === 'string' ? state.trim()   : '';
        const cleanCountry = typeof country === 'string' ? country.trim() : '';

        if (cleanCity.length > 100 || cleanState.length > 100 || cleanCountry.length > 100) {
            return res.status(400).json({ ok: false, error: 'Location fields must be 100 characters or less' });
        }

        const updated = await User.findByIdAndUpdate(
            user._id,
            {
                $set: {
                    'location.city':    cleanCity,
                    'location.state':   cleanState,
                    'location.country': cleanCountry,
                },
            },
            { new: true, runValidators: true }
        );

        if (!updated) {
            return res.status(404).json({ ok: false, error: 'User not found' });
        }

        res.json({
            ok: true,
            location: {
                city:    updated.location?.city    || '',
                state:   updated.location?.state   || '',
                country: updated.location?.country || '',
            },
        });
    } catch (err) {
        const status = err.status || 500;
        if (status >= 500) console.error('[auth /location] error:', err?.message || err);
        res.status(status).json({ ok: false, error: err.message || 'Failed to update location' });
    }
});

// ✅ NEW: POST /api/auth/logout-all — invalidate all sessions for this user
router.post('/logout-all', async (req, res) => {
    try {
        const user = await requireValidSession(req);

        // Bump sessionVersion → all previously issued JWTs (including this one)
        // become invalid because they carry the old sessionVersion number.
        await User.findByIdAndUpdate(user._id, { $inc: { sessionVersion: 1 } });

        // Clear the cookie on this device too.
        res.clearCookie('auth_token', {
            httpOnly: true,
            secure: true,
            sameSite: 'none',
        });

        res.json({ ok: true, message: 'Logged out of all devices' });
    } catch (err) {
        const status = err.status || 500;
        if (status >= 500) console.error('[auth /logout-all] error:', err?.message || err);
        res.status(status).json({ ok: false, error: err.message || 'Failed to log out all devices' });
    }
});

module.exports = router;
