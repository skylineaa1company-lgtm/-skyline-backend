const express = require('express');
const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { makeRateLimiter } = require('./rateLimit');
const registerLimiter = makeRateLimiter({ windowMs: 60 * 60 * 1000, max: 10, message: 'Too many accounts created from this address. Please wait and try again.' });
const changePasswordLimiter = makeRateLimiter({ windowMs: 60 * 60 * 1000, max: 10, message: 'Too many attempts. Please wait and try again.' });

// Post-auth redirect target: brand-new accounts go through onboarding first.
function postAuthPath(user) {
  const ob = user && user.onboarding;
  return (ob && (ob.doneAt || ob.skippedAt)) ? '/Home.html' : '/welcome.html';
}
const crypto = require('crypto');
const User = require('./User');
const SearchHistory = require('./SearchHistory');
const SavedCompany = require('./SavedCompany');
const Lead = require('./Lead');
const { USER_COOKIE, ADMIN_COOKIE } = require('./auth');

const router = express.Router();

// Cookie options for cross-site (Vercel → Render) — sameSite must be 'none'
const COOKIE_OPTS = {
  httpOnly: true,
  secure: true,       // Required for HTTPS
  sameSite: 'none',   // Required for Cross-Domain (Vercel -> Render)
};

// Helper: extract user id from JWT in cookie or header.
function extractUserId(req) {
  const token =
    req.cookies?.[USER_COOKIE] ||
    req.cookies?.[ADMIN_COOKIE] ||
    (typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')
      ? req.headers.authorization.slice(7)
      : null);

  if (!token) return null;

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    return decoded.userId ? String(decoded.userId) : null;
  } catch {
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════
// In-memory rate limiter for /login and /admin-login
// 10 attempts per IP per 15-minute window.
// ═══════════════════════════════════════════════════════════════
const loginAttempts = new Map();
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_MAX = 10;

function loginRateLimiter(req, res, next) {
  const ip = req.ip || req.connection?.remoteAddress || 'unknown';
  const now = Date.now();

  if (loginAttempts.size > 1000) {
    for (const [key, record] of loginAttempts) {
      if (now - record.windowStart > RATE_LIMIT_WINDOW_MS) {
        loginAttempts.delete(key);
      }
    }
  }

  let record = loginAttempts.get(ip);
  if (!record || now - record.windowStart > RATE_LIMIT_WINDOW_MS) {
    record = { count: 0, windowStart: now };
  }

  record.count++;
  loginAttempts.set(ip, record);

  if (record.count > RATE_LIMIT_MAX) {
    return res.status(429).json({
      message: 'Too many login attempts. Please wait 15 minutes before trying again.'
    });
  }

  next();
}

// ═══════════════════════════════════════════════════════════════
// GOOGLE OAUTH STRATEGY
// ═══════════════════════════════════════════════════════════════
passport.use(new GoogleStrategy({
    clientID: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    callbackURL: `${process.env.BACKEND_URL || 'https://skyline-backend-8s0b.onrender.com'}/api/auth/google/callback`,
    scope: ['profile', 'email'],
    passReqToCallback: true
  },
  async (req, accessToken, refreshToken, profile, done) => {
    try {
      const state = req.query?.state || '';
      const isLoginIntent = state === 'login';

      let user = await User.findOne({ googleId: profile.id });

      if (user) {
        console.log(`[Google OAuth] Existing user found: ${user.email}`);
        return done(null, user);
      }

      const email = profile.emails?.[0]?.value?.toLowerCase();
      if (!email) {
        console.error('[Google OAuth] No email from Google profile');
        return done(null, false, { message: 'no_email' });
      }

      const existingByEmail = await User.findOne({ email });

      if (existingByEmail) {
        console.log(`[Google OAuth] Linking Google to existing account: ${email}`);
        existingByEmail.googleId = profile.id;
        await existingByEmail.save();
        return done(null, existingByEmail);
      }

      if (isLoginIntent) {
        console.log(`[Google OAuth] Login attempt for non-existent user: ${email}`);
        return done(null, false, { message: 'no_account' });
      }

      console.log(`[Google OAuth] Creating new account for: ${email}`);

      const baseUsername = email.split('@')[0].toLowerCase().replace(/[^a-z0-9_]/g, '_').substring(0, 25);
      let username = baseUsername;
      let suffix = 1;
      while (await User.findOne({ username })) {
        username = `${baseUsername}${suffix}`;
        suffix++;
      }

      const newUser = await User.create({
        fullName: profile.displayName || baseUsername,
        username,
        email,
        googleId: profile.id,
        passwordHash: null,
        location: { city: '', state: '', country: '' }
      });

      console.log(`[Google OAuth] ✅ New account created: ${newUser._id} | ${email}`);
      return done(null, newUser);

    } catch (err) {
      console.error('[Google OAuth] Strategy error:', err);
      return done(err, null);
    }
  }
));

// Google login intent
router.get('/google/login', (req, res, next) => {
  passport.authenticate('google', {
    scope: ['profile', 'email'],
    prompt: 'select_account',
    state: 'login'
  })(req, res, next);
});

// Google signup intent
router.get('/google/signup', (req, res, next) => {
  passport.authenticate('google', {
    scope: ['profile', 'email'],
    prompt: 'select_account',
    state: 'signup'
  })(req, res, next);
});

// Backward compatible alias
router.get('/google', (req, res, next) => {
  passport.authenticate('google', {
    scope: ['profile', 'email'],
    prompt: 'select_account',
    state: 'signup'
  })(req, res, next);
});

// GET /api/auth/google/callback
router.get('/google/callback',
  passport.authenticate('google', {
    session: false,
    failureRedirect: `${process.env.BACKEND_URL || 'https://skyline-backend-8s0b.onrender.com'}/api/auth/google/failure`
  }),
  async (req, res) => {
    res.clearCookie('google_fail_count');

    await User.findByIdAndUpdate(req.user._id, { lastLogin: new Date() });

    const token = jwt.sign(
      { userId: req.user._id, email: req.user.email },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    // ✅ Use separated user cookie name
    res.cookie(USER_COOKIE, token, {
      ...COOKIE_OPTS,
      maxAge: 7 * 24 * 60 * 60 * 1000
    });

    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
    res.redirect(`${frontendUrl}${postAuthPath(req.user)}`);
  }
);

// Google failure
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
router.post('/register', registerLimiter, async (req, res) => {
  try {
    const { fullName, username, email, password } = req.body;

    if (!fullName || !username || !email || !password) {
      return res.status(400).json({ message: 'All fields are required' });
    }

    const cleanUsername = username.toLowerCase().trim();
    if (cleanUsername.length < 3 || cleanUsername.length > 30) {
      return res.status(400).json({ message: 'Username must be between 3 and 30 characters' });
    }
    if (!/^[a-z0-9_]+$/.test(cleanUsername)) {
      return res.status(400).json({ message: 'Username can only contain letters, numbers, and underscores' });
    }

    if (password.length < 8) {
      return res.status(400).json({ message: 'Password must be at least 8 characters' });
    }

    const existingEmail = await User.findOne({ email: email.toLowerCase() });
    if (existingEmail) {
      return res.status(409).json({ message: 'An account with this email already exists' });
    }

    let finalUsername = cleanUsername;
    let suffix = 1;
    while (await User.findOne({ username: finalUsername })) {
      finalUsername = `${cleanUsername}${suffix}`;
      suffix++;
      if (suffix > 999) {
        return res.status(400).json({ message: 'Unable to generate a unique username. Please try a different name.' });
      }
    }

    const salt = await bcrypt.genSalt(12);
    const passwordHash = await bcrypt.hash(password, salt);

    const user = await User.create({
      fullName,
      username: finalUsername,
      email: email.toLowerCase(),
      passwordHash,
      googleId: null
    });

    const token = jwt.sign(
      { userId: user._id, email: user.email },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    // ✅ Use separated user cookie name
    res.cookie(USER_COOKIE, token, {
      ...COOKIE_OPTS,
      maxAge: 7 * 24 * 60 * 60 * 1000
    });

    res.status(201).json({
      message: 'Account created successfully',
      redirectUrl: postAuthPath(user)
    });

  } catch (err) {
    console.error('Registration error:', err);
    res.status(500).json({ message: 'Something went wrong creating your account. Please try again.' });
  }
});

// POST /api/auth/login
router.post('/login', loginRateLimiter, async (req, res) => {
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

    if (!user) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    if (!user.passwordHash) {
      return res.status(401).json({
        message: 'This account was created with Google. Please click "Continue with Google" below to sign in.',
        errorCode: 'GOOGLE_ACCOUNT'
      });
    }

    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    await User.findByIdAndUpdate(user._id, { lastLogin: new Date() });

    const token = jwt.sign(
      { userId: user._id, email: user.email },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    const maxAge = rememberMe
      ? 30 * 24 * 60 * 60 * 1000
      : 7 * 24 * 60 * 60 * 1000;

    // ✅ Use separated user cookie name
    res.cookie(USER_COOKIE, token, {
      ...COOKIE_OPTS,
      maxAge
    });

    res.json({
      message: 'Login successful',
      redirectUrl: postAuthPath(user)
    });

  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ message: 'Something went wrong. Please try again.' });
  }
});

// ✅ NEW: POST /api/auth/admin-login
// Uses the same logic as /login but sets the ADMIN_COOKIE instead of USER_COOKIE
router.post('/admin-login', loginRateLimiter, async (req, res) => {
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

    if (!user) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    if (!user.passwordHash) {
      return res.status(401).json({
        message: 'This account was created with Google. Admin access requires a password.',
        errorCode: 'GOOGLE_ACCOUNT'
      });
    }

    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    // Admin allowlist — never issue the admin cookie to non-admins.
    const { getAdminEmails } = require('./adminAuth');
    const allowed = getAdminEmails();
    const emailLower = (user.email || '').toLowerCase();
    if (!allowed.length) {
      return res.status(403).json({ message: 'Admin access not configured' });
    }
    if (!allowed.includes(emailLower)) {
      return res.status(403).json({ message: 'Not authorized as admin' });
    }

    await User.findByIdAndUpdate(user._id, { lastLogin: new Date() });

    // ── Skyline Control v2: second factor (PIN) + trusted devices ──
    const adminSecurity = require('./adminSecurity');
    const deviceKey = adminSecurity.deviceKey(req);
    if (user.adminPinHash && !adminSecurity.isTrustedDevice(user, deviceKey)) {
      const { challengeId } = adminSecurity.issueChallenge(user._id, user.adminPinHash);
      await adminSecurity.recordLogin(user, req, 'admin_2fa_required', {});
      return res.json({ twoFactorRequired: true, challengeId });
    }
    await adminSecurity.recordLogin(user, req, 'admin_login', { trusted: true });

    const token = jwt.sign(
      { userId: user._id, email: user.email, tv: user.tokenVersion || 0 },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    const maxAge = rememberMe
      ? 30 * 24 * 60 * 60 * 1000
      : 7 * 24 * 60 * 60 * 1000;

    // ✅ CRITICAL FIX: Use ADMIN_COOKIE here
    res.cookie(ADMIN_COOKIE, token, {
      ...COOKIE_OPTS,
      maxAge
    });

    res.json({
      message: 'Admin login successful',
      redirectUrl: '/dashboard.html'
    });

  } catch (err) {
    console.error('Admin Login error:', err);
    res.status(500).json({ message: 'Something went wrong. Please try again.' });
  }
});

// ── Skyline Control v2: PIN second-factor verification ──
router.post('/admin-2fa/verify', async (req, res) => {
  try {
    const adminSecurity = require('./adminSecurity');
    const result = adminSecurity.verifyChallenge(req.body?.challengeId, req.body?.pin);
    if (!result.ok) {
      return res.status(401).json({ message: 'Verification failed', reason: result.reason });
    }
    const user = await User.findById(result.userId);
    if (!user) return res.status(401).json({ message: 'User not found' });
    const allowed = require('./adminAuth').getAdminEmails();
    if (!allowed.includes((user.email || '').toLowerCase())) {
      return res.status(403).json({ message: 'Not authorized as admin' });
    }
    adminSecurity.rememberDevice(user, adminSecurity.deviceKey(req));
    await user.save();
    await adminSecurity.recordLogin(user, req, 'admin_2fa_ok', {});
    const token = adminSecurity.signAdminToken(user);
    const rememberMe = req.body?.rememberMe !== false;
    const maxAge = rememberMe ? 30 * 24 * 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000;
    res.cookie(ADMIN_COOKIE, token, { ...COOKIE_OPTS, maxAge });
    res.json({ message: 'Admin login successful', redirectUrl: '/dashboard.html' });
  } catch (err) {
    console.error('Admin 2FA error:', err);
    res.status(500).json({ message: 'Something went wrong. Please try again.' });
  }
});

// GET /api/auth/me — user profile + location + stats + hasPassword
router.get('/me', async (req, res) => {
    try {
        const userId = extractUserId(req);
        if (!userId) {
            return res.status(401).json({ ok: false, error: 'Not authenticated' });
        }

        const user = await User.findById(userId).select('fullName username email location passwordHash');
        if (!user) {
            return res.status(404).json({ ok: false, error: 'User not found' });
        }

        let totalSearches = 0;
        let totalSavedCompanies = 0;
        try {
            const [searchCount, savedCount] = await Promise.all([
                SearchHistory.countDocuments({ userId }),
                SavedCompany.countDocuments({ userId }),
            ]);
            totalSearches = searchCount;
            totalSavedCompanies = savedCount;
        } catch (countErr) {
            console.warn('[auth /me] stats count failed:', countErr?.message || countErr);
        }

        res.json({
            ok: true,
            user: {
                _id: user._id,
                fullName: user.fullName || null,
                username: user.username || null,
                email: user.email || null,
                hasPassword: Boolean(user.passwordHash),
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
        console.error('[auth /me] error:', err?.message || err);
        res.status(500).json({ ok: false, error: 'Failed to load user profile' });
    }
});

// POST /api/auth/username
router.post('/username', async (req, res) => {
    try {
        const userId = extractUserId(req);
        if (!userId) {
            return res.status(401).json({ ok: false, error: 'Not authenticated' });
        }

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

        const taken = await User.findOne({ username: cleanUsername, _id: { $ne: userId } });
        if (taken) {
            return res.status(409).json({ ok: false, error: 'Username already taken' });
        }

        const updated = await User.findByIdAndUpdate(
            userId,
            { username: cleanUsername },
            { new: true, runValidators: true }
        ).select('fullName username email location');

        if (!updated) {
            return res.status(404).json({ ok: false, error: 'User not found' });
        }

        res.json({
            ok: true,
            user: {
                _id: updated._id,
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
        console.error('[auth /username] error:', err?.message || err);
        res.status(500).json({ ok: false, error: 'Failed to update username' });
    }
});

// POST /api/auth/change-password
router.post('/change-password', changePasswordLimiter, async (req, res) => {
    try {
        const userId = extractUserId(req);
        if (!userId) {
            return res.status(401).json({ ok: false, error: 'Not authenticated' });
        }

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

        const user = await User.findById(userId).select('+passwordHash');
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
        console.error('[auth /change-password] error:', err?.message || err);
        res.status(500).json({ ok: false, error: 'Failed to update password' });
    }
});

// POST /api/auth/location
router.post('/location', async (req, res) => {
    try {
        const userId = extractUserId(req);
        if (!userId) {
            return res.status(401).json({ ok: false, error: 'Not authenticated' });
        }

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
            userId,
            {
                $set: {
                    'location.city':    cleanCity,
                    'location.state':   cleanState,
                    'location.country': cleanCountry,
                },
            },
            { new: true, runValidators: true }
        ).select('fullName username email location');

        if (!updated) {
            return res.status(404).json({ ok: false, error: 'User not found' });
        }

        res.json({
            ok: true,
            _id: updated._id,
            location: {
                city:    updated.location?.city    || '',
                state:   updated.location?.state   || '',
                country: updated.location?.country || '',
            },
        });
    } catch (err) {
        console.error('[auth /location] error:', err?.message || err);
        res.status(500).json({ ok: false, error: 'Failed to update location' });
    }
});

// POST /api/auth/logout
router.post('/logout', (req, res) => {
    try {
        // ✅ Clear BOTH cookie names to ensure full logout
        res.clearCookie(USER_COOKIE, {
            httpOnly: true,
            secure: true,
            sameSite: 'none',
        });
        res.clearCookie(ADMIN_COOKIE, {
            httpOnly: true,
            secure: true,
            sameSite: 'none',
        });
        res.json({ ok: true, message: 'Logged out' });
    } catch (err) {
        console.error('[auth /logout] error:', err?.message || err);
        res.status(500).json({ ok: false, error: 'Failed to log out' });
    }
});

// DELETE /api/auth/account — supports both password and Google accounts
router.delete('/account', async (req, res) => {
    try {
        const userId = extractUserId(req);
        if (!userId) {
            return res.status(401).json({ ok: false, error: 'Not authenticated' });
        }

        const { password, confirmText } = req.body || {};

        const user = await User.findById(userId).select('+passwordHash');
        if (!user) {
            return res.status(404).json({ ok: false, error: 'User not found' });
        }

        if (user.passwordHash) {
            if (!password || typeof password !== 'string') {
                return res.status(400).json({ ok: false, error: 'Password is required to delete your account' });
            }
            const isMatch = await user.comparePassword(password);
            if (!isMatch) {
                return res.status(401).json({ ok: false, error: 'Password is incorrect' });
            }
        } else {
            if (typeof confirmText !== 'string' || confirmText !== 'DELETE') {
                return res.status(400).json({
                    ok: false,
                    error: 'Type DELETE (all caps) to confirm account deletion'
                });
            }
        }

        const [deletedUser, deletedSearches, deletedSaved, deletedLeads] = await Promise.all([
            User.findByIdAndDelete(userId),
            SearchHistory.deleteMany({ userId }),
            SavedCompany.deleteMany({ userId }),
            Lead.deleteMany({ userId }),
        ]);

        console.log(`[auth /account] deleted user=${userId} searches=${deletedSearches.deletedCount} saved=${deletedSaved.deletedCount} leads=${deletedLeads.deletedCount}`);

        // ✅ Clear BOTH cookie names
        res.clearCookie(USER_COOKIE, {
            httpOnly: true,
            secure: true,
            sameSite: 'none',
        });
        res.clearCookie(ADMIN_COOKIE, {
            httpOnly: true,
            secure: true,
            sameSite: 'none',
        });

        res.json({
            ok: true,
            message: 'Account and all associated data deleted',
            deleted: {
                user: Boolean(deletedUser),
                searches: deletedSearches.deletedCount,
                savedCompanies: deletedSaved.deletedCount,
                leads: deletedLeads.deletedCount,
            },
        });
    } catch (err) {
        console.error('[auth /account] error:', err?.message || err);
        res.status(500).json({ ok: false, error: 'Failed to delete account' });
    }
});

module.exports = router;
