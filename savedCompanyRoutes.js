// savedCompanyRoutes.js — All SavedCompany API routes
const express = require('express');
const router = express.Router();
const SavedCompany = require('./SavedCompany');
const jwt = require('jsonwebtoken');
const { USER_COOKIE, ADMIN_COOKIE } = require('./auth');
const CompanyEmailGuard = require('./CompanyEmailGuard');

// Auth middleware (reuse your existing authenticateToken or create a simple one)
async function authenticateToken(req, res, next) {
  try {
    const token = req.cookies?.[USER_COOKIE] || req.cookies?.[ADMIN_COOKIE] ||
                  (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : null);

    if (!token) return res.status(401).json({ ok: false, error: 'Not authenticated' });

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const userId = decoded.userId;

    const User = require('./User');
    const user = await User.findById(userId);
    if (!user) return res.status(401).json({ ok: false, error: 'User not found' });

    req.user = user;
    next();
  } catch (err) {
    return res.status(401).json({ ok: false, error: 'Invalid token' });
  }
}

// ✅ MOVE ALL YOUR EXISTING SAVED COMPANY ROUTES HERE
// Example:
router.get('/api/saved-companies', authenticateToken, async (req, res) => {
  try {
    const companies = await SavedCompany.find({ userId: req.user._id }).lean();
    res.json({
      companies: companies.map(row => ({
        ...row,
        companyData: CompanyEmailGuard.sanitizeCompanyForRead(row.companyData || {})
      }))
    });
  } catch (err) {
    console.error('[SavedCompanies] Error:', err);
    res.status(500).json({ error: 'Failed to fetch saved companies' });
  }
});

router.post('/api/saved-companies', authenticateToken, async (req, res) => {
  // ... your existing save logic ...
});

router.delete('/api/saved-companies/:companyId', authenticateToken, async (req, res) => {
  // ... your existing delete logic ...
});

module.exports = router;
