// adminRoutes.js — protected admin endpoints for Skyline control system
'use strict';

const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const { requireAdmin } = require('./adminAuth');
const User = require('./User');
const Lead = require('./Lead');
const SearchJob = require('./SearchJob');
const CorrectionReport = require('./CorrectionReport');
const SavedCompany = require('./SavedCompany');
const CompanyEmailGuard = require('./CompanyEmailGuard');
const Template = require('./Template');
const TemplateReport = require('./TemplateReport');
const IcpBuilder = require('./IcpBuilder');
const CreditService = require('./CreditService');

// All routes require admin
router.use(requireAdmin);

/* ─────────── helpers ─────────── */
function computeRange(rangeKey) {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const startOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);

  const subtractDays = (d, n) => new Date(d.getTime() - n * 24 * 60 * 60 * 1000);
  const subtractMonths = (d, n) => {
    const x = new Date(d);
    x.setMonth(x.getMonth() - n);
    return x;
  };

  switch (rangeKey) {
    case 'today':
      return { from: startOfToday, to: now, prevFrom: subtractDays(startOfToday, 1), prevTo: startOfToday };
    case 'yesterday': {
      const yStart = subtractDays(startOfToday, 1);
      return { from: yStart, to: startOfToday, prevFrom: subtractDays(yStart, 1), prevTo: yStart };
    }
    case '7d':
      return { from: subtractDays(now, 7), to: now, prevFrom: subtractDays(now, 14), prevTo: subtractDays(now, 7) };
    case '30d':
      return { from: subtractDays(now, 30), to: now, prevFrom: subtractDays(now, 60), prevTo: subtractDays(now, 30) };
    case '90d':
      return { from: subtractDays(now, 90), to: now, prevFrom: subtractDays(now, 180), prevTo: subtractDays(now, 90) };
    case 'this-month':
      return { from: startOfMonth, to: now, prevFrom: startOfLastMonth, prevTo: startOfMonth };
    case 'last-month':
      return { from: startOfLastMonth, to: startOfMonth, prevFrom: subtractMonths(startOfLastMonth, 1), prevTo: startOfLastMonth };
    case '3m':
      return { from: subtractMonths(now, 3), to: now, prevFrom: subtractMonths(now, 6), prevTo: subtractMonths(now, 3) };
    case '6m':
      return { from: subtractMonths(now, 6), to: now, prevFrom: subtractMonths(now, 12), prevTo: subtractMonths(now, 6) };
    case '12m':
      return { from: subtractMonths(now, 12), to: now, prevFrom: subtractMonths(now, 24), prevTo: subtractMonths(now, 12) };
    case 'this-year': {
      const jan = new Date(now.getFullYear(), 0, 1);
      const janLast = new Date(now.getFullYear() - 1, 0, 1);
      return { from: jan, to: now, prevFrom: janLast, prevTo: jan };
    }
    case 'all':
    default:
      return { from: null, to: now, prevFrom: null, prevTo: null };
  }
}

function pctChange(current, previous) {
  if (previous === 0) return current === 0 ? 0 : 100;
  return ((current - previous) / previous) * 100;
}

// Helper for "Time Ago"
function getTimeAgo(date) {
  const seconds = Math.floor((new Date() - date) / 1000);
  let interval = seconds / 31536000;
  if (interval > 1) return Math.floor(interval) + "y ago";
  interval = seconds / 2592000;
  if (interval > 1) return Math.floor(interval) + "mo ago";
  interval = seconds / 86400;
  if (interval > 1) return Math.floor(interval) + "d ago";
  interval = seconds / 3600;
  if (interval > 1) return Math.floor(interval) + "h ago";
  interval = seconds / 60;
  if (interval > 1) return Math.floor(interval) + "m ago";
  return "Just now";
}

/* ─────────── routes ─────────── */

// Verify current session is admin
router.get('/me', (req, res) => {
  res.json({
    ok: true,
    admin: {
      _id: req.adminUser._id,
      email: req.adminUser.email,
      username: req.adminUser.username,
      fullName: req.adminUser.fullName,
    },
  });
});

// GET /api/admin/stats?range=today
router.get('/stats', async (req, res) => {
  try {
    const rangeKey = String(req.query.range || 'today').toLowerCase();
    const { from, to, prevFrom, prevTo } = computeRange(rangeKey);

    // Total users in current range
    const currentQuery = from ? { createdAt: { $gte: from, $lt: to } } : {};
    const totalUsers = await User.countDocuments(currentQuery);

    // Previous period comparison for users
    let prevTotal = 0;
    if (prevFrom && prevTo) {
      prevTotal = await User.countDocuments({ createdAt: { $gte: prevFrom, $lt: prevTo } });
    }
    const trendPct = pctChange(totalUsers, prevTotal);

    // Real Login Tracking
    const currentLogins = await User.countDocuments({ 
      lastLogin: { $gte: from, $lt: to } 
    });

    let prevLogins = 0;
    if (prevFrom && prevTo) {
      prevLogins = await User.countDocuments({ 
        lastLogin: { $gte: prevFrom, $lt: prevTo } 
      });
    }
    
    const loginTrendPct = pctChange(currentLogins, prevLogins);

    // Real Research Requests Tracking
    const currentRequests = await Lead.countDocuments({ 
      createdAt: { $gte: from, $lt: to } 
    });

    let prevRequests = 0;
    if (prevFrom && prevTo) {
      prevRequests = await Lead.countDocuments({ 
        createdAt: { $gte: prevFrom, $lt: prevTo } 
      });
    }
    
    const requestTrendPct = pctChange(currentRequests, prevRequests);

    // ✅ REAL DAILY SIGNUPS TRACKING
    const currentSignups = await User.countDocuments({ 
      createdAt: { $gte: from, $lt: to } 
    });

    let prevSignups = 0;
    if (prevFrom && prevTo) {
      prevSignups = await User.countDocuments({ 
        createdAt: { $gte: prevFrom, $lt: prevTo } 
      });
    }
    
    const signupTrendPct = pctChange(currentSignups, prevSignups);

    // Real Success & Failure Rate Tracking
    const currentCompleted = await SearchJob.countDocuments({ 
      status: 'completed',
      createdAt: { $gte: from, $lt: to } 
    });

    const currentFailed = await SearchJob.countDocuments({ 
      status: 'failed',
      createdAt: { $gte: from, $lt: to } 
    });

    const totalJobs = currentCompleted + currentFailed;
    const successRate = totalJobs > 0 ? (currentCompleted / totalJobs) * 100 : 0;
    const failureRate = totalJobs > 0 ? (currentFailed / totalJobs) * 100 : 0;

    // Previous period for trends
    let prevCompleted = 0;
    let prevFailed = 0;
    if (prevFrom && prevTo) {
      prevCompleted = await SearchJob.countDocuments({ 
        status: 'completed',
        createdAt: { $gte: prevFrom, $lt: prevTo } 
      });
      prevFailed = await SearchJob.countDocuments({ 
        status: 'failed',
        createdAt: { $gte: prevFrom, $lt: prevTo } 
      });
    }

    const prevTotalJobs = prevCompleted + prevFailed;
    const prevSuccessRate = prevTotalJobs > 0 ? (prevCompleted / prevTotalJobs) * 100 : 0;
    const prevFailureRate = prevTotalJobs > 0 ? (prevFailed / prevTotalJobs) * 100 : 0;

    // ✅ REAL AVERAGE RATING
    const ratingAgg = await Lead.aggregate([
      { $match: { rating: { $exists: true, $ne: null } } },
      { $group: { _id: null, avgRating: { $avg: '$rating' }, count: { $sum: 1 } } }
    ]);

    const avgRatingValue = ratingAgg.length > 0 ? Number(ratingAgg[0].avgRating.toFixed(1)) : 0;
    const avgRatingCount = ratingAgg.length > 0 ? ratingAgg[0].count : 0;

    // ✅ REAL PAYING USERS (All-time)
    const payingUsers = await User.countDocuments({
      subscriptionTier: { $in: ['starter', 'growth', 'agency'] }
    });

    // ✅ REAL UPGRADES (Users with at least one successful payment)
    const upgradedUsers = await User.countDocuments({
      'paymentHistory.status': 'successful'
    });

    res.json({
      ok: true,
      range: rangeKey,
      window: { from, to },
      totalUsers: {
        value: totalUsers,
        trendPct: Number(trendPct.toFixed(1)),
        prevValue: prevTotal,
      },
      signups: {
        value: currentSignups,
        trendPct: Number(signupTrendPct.toFixed(1)),
        prevValue: prevSignups,
      },
      logins: {
        value: currentLogins,
        trendPct: Number(loginTrendPct.toFixed(1)),
        prevValue: prevLogins,
      },
      researchRequests: {
        value: currentRequests,
        trendPct: Number(requestTrendPct.toFixed(1)),
        prevValue: prevRequests,
      },
      successRate: {
        value: Number(successRate.toFixed(1)),
        trendPct: Number(pctChange(successRate, prevSuccessRate).toFixed(1)),
      },
      failureRate: {
        value: Number(failureRate.toFixed(1)),
        trendPct: Number(pctChange(failureRate, prevFailureRate).toFixed(1)),
      },
      avgRating: {
        value: avgRatingValue,
        count: avgRatingCount,
      },
      // ✅ NEW METRICS
      payingUsers: payingUsers,
      upgradedUsers: upgradedUsers
    });
  } catch (err) {
    console.error('[admin /stats] error:', err?.message || err);
    res.status(500).json({ ok: false, error: 'Failed to load stats' });
  }
});

// ✅ NEW: GET /api/admin/plan-distribution
router.get('/plan-distribution', async (req, res) => {
  try {
    const distribution = await User.aggregate([
      {
        $group: {
          _id: '$subscriptionTier',
          count: { $sum: 1 }
        }
      }
    ]);

    const map = {};
    let total = 0;
    distribution.forEach(d => {
      map[d._id || 'free'] = d.count;
      total += d.count;
    });

    res.json({
      ok: true,
      total,
      distribution: {
        free: map['free'] || 0,
        starter: map['starter'] || 0,
        growth: map['growth'] || 0,
        agency: map['agency'] || 0
      }
    });
  } catch (err) {
    console.error('[admin /plan-distribution] error:', err?.message || err);
    res.status(500).json({ ok: false, error: 'Failed to load plan distribution' });
  }
});

// GET /api/admin/feedback
router.get('/feedback', async (req, res) => {
  try {
    const feedbacks = await Lead.find({
      rating: { $exists: true, $ne: null }
    })
    .sort({ feedbackCreatedAt: -1 })
    .limit(50)
    .select('userId query rating feedbackComment feedbackStatus feedbackCreatedAt jobId requestType resultQuality')
    .lean();

    const userIds = [...new Set(feedbacks.map(f => String(f.userId)).filter(Boolean))];
    const users = await User.find({ _id: { $in: userIds } })
      .select('username fullName email')
      .lean();
    const userMap = new Map(users.map(u => [String(u._id), u]));

    const formattedFeedback = feedbacks.map(lead => {
      const u = userMap.get(String(lead.userId));
      return {
        id: lead._id,
        jobId: lead.jobId,
        rating: lead.rating,
        user: u?.username || u?.fullName || u?.email || 'Unknown',
        query: lead.query,
        requestType: lead.requestType || 'Company search',
        resultQuality: lead.resultQuality || 'High',
        comment: lead.feedbackComment || '',
        status: lead.feedbackStatus || 'pending',
        time: lead.feedbackCreatedAt ? getTimeAgo(lead.feedbackCreatedAt) : 'Just now'
      };
    });

    res.json({ ok: true, feedback: formattedFeedback });
  } catch (err) {
    console.error('[admin /feedback] error:', err?.message || err);
    res.status(500).json({ ok: false, error: 'Failed to load feedback' });
  }
});

// GET /api/admin/feedback/:jobId/companies
router.get('/feedback/:jobId/companies', async (req, res) => {
  try {
    const { jobId } = req.params;
    if (!jobId) {
      return res.status(400).json({ ok: false, error: 'jobId is required' });
    }

    const lead = await Lead.findOne({ jobId })
      .select('companies query jobId createdAt')
      .lean();

    if (!lead) {
      return res.status(404).json({ ok: false, error: 'Lead not found' });
    }

    const safeLead = CompanyEmailGuard.sanitizeLeadForRead(lead);
    res.json({
      ok: true,
      jobId: safeLead.jobId,
      query: safeLead.query,
      createdAt: safeLead.createdAt,
      companies: safeLead.companies
    });
  } catch (err) {
    console.error('[admin /feedback/:jobId/companies] error:', err?.message || err);
    res.status(500).json({ ok: false, error: 'Failed to load output' });
  }
});

// GET /api/admin/growth-chart?range=7d
router.get('/growth-chart', async (req, res) => {
  try {
    const rangeKey = String(req.query.range || '7d').toLowerCase();
    const now = new Date();
    let from, to, bucketFormat;

    switch (rangeKey) {
      case 'today':
        from = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        to = now;
        bucketFormat = 'hour';
        break;
      case 'yesterday': {
        from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
        to = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        bucketFormat = 'hour';
        break;
      }
      case '7d':
        from = new Date(now.getTime() - 7 * 86400000);
        to = now;
        bucketFormat = 'day';
        break;
      case '30d':
        from = new Date(now.getTime() - 30 * 86400000);
        to = now;
        bucketFormat = 'day';
        break;
      case '90d':
        from = new Date(now.getTime() - 90 * 86400000);
        to = now;
        bucketFormat = 'day';
        break;
      case 'this-month':
        from = new Date(now.getFullYear(), now.getMonth(), 1);
        to = now;
        bucketFormat = 'day';
        break;
      case 'last-month':
        from = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        to = new Date(now.getFullYear(), now.getMonth(), 1);
        bucketFormat = 'day';
        break;
      case '3m':
        from = new Date(now.getTime() - 90 * 86400000);
        to = now;
        bucketFormat = 'day';
        break;
      case '6m':
        from = new Date(now.getTime() - 180 * 86400000);
        to = now;
        bucketFormat = 'day';
        break;
      case '12m':
        from = new Date(now.getTime() - 365 * 86400000);
        to = now;
        bucketFormat = 'day';
        break;
      case 'this-year':
        from = new Date(now.getFullYear(), 0, 1);
        to = now;
        bucketFormat = 'day';
        break;
      case 'all':
      default: {
        const earliest = await User.findOne().sort({ createdAt: 1 }).select('createdAt').lean();
        from = earliest ? earliest.createdAt : new Date(now.getTime() - 365 * 86400000);
        to = now;
        bucketFormat = 'day';
        break;
      }
    }

    const dateTrunc = bucketFormat === 'hour'
      ? { $dateToString: { format: '%Y-%m-%dT%H:00', date: '$createdAt' } }
      : { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } };

    const loginDateTrunc = bucketFormat === 'hour'
      ? { $dateToString: { format: '%Y-%m-%dT%H:00', date: '$lastLogin' } }
      : { $dateToString: { format: '%Y-%m-%d', date: '$lastLogin' } };

    const [signupBuckets, loginBuckets] = await Promise.all([
      User.aggregate([
        { $match: { createdAt: { $gte: from, $lt: to } } },
        { $group: { _id: dateTrunc, count: { $sum: 1 } } },
        { $sort: { _id: 1 } }
      ]),
      User.aggregate([
        { $match: { lastLogin: { $gte: from, $lt: to } } },
        { $group: { _id: loginDateTrunc, count: { $sum: 1 } } },
        { $sort: { _id: 1 } }
      ])
    ]);

    const signupMap = new Map(signupBuckets.map(b => [b._id, b.count]));
    const loginMap = new Map(loginBuckets.map(b => [b._id, b.count]));
    const allKeys = [...new Set([...signupMap.keys(), ...loginMap.keys()])].sort();

    const days = allKeys.map(key => ({
      date: key,
      signups: signupMap.get(key) || 0,
      logins: loginMap.get(key) || 0
    }));

    res.json({ ok: true, range: rangeKey, bucketFormat, days });
  } catch (err) {
    console.error('[admin /growth-chart] error:', err?.message || err);
    res.status(500).json({ ok: false, error: 'Failed to load growth chart' });
  }
});

// ✅ NEW: GET /api/admin/requests-chart?range=7d
router.get('/requests-chart', async (req, res) => {
  try {
    const rangeKey = String(req.query.range || '7d').toLowerCase();
    const now = new Date();
    let from, to, bucketFormat;

    switch (rangeKey) {
      case 'today':
        from = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        to = now;
        bucketFormat = 'hour';
        break;
      case 'yesterday':
        from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
        to = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        bucketFormat = 'hour';
        break;
      case '7d':
        from = new Date(now.getTime() - 7 * 86400000);
        to = now;
        bucketFormat = 'day';
        break;
      case '30d':
        from = new Date(now.getTime() - 30 * 86400000);
        to = now;
        bucketFormat = 'day';
        break;
      case '90d':
        from = new Date(now.getTime() - 90 * 86400000);
        to = now;
        bucketFormat = 'day';
        break;
      case 'this-month':
        from = new Date(now.getFullYear(), now.getMonth(), 1);
        to = now;
        bucketFormat = 'day';
        break;
      case 'last-month':
        from = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        to = new Date(now.getFullYear(), now.getMonth(), 1);
        bucketFormat = 'day';
        break;
      case '3m':
        from = new Date(now.getTime() - 90 * 86400000);
        to = now;
        bucketFormat = 'day';
        break;
      case '6m':
        from = new Date(now.getTime() - 180 * 86400000);
        to = now;
        bucketFormat = 'day';
        break;
      case '12m':
        from = new Date(now.getTime() - 365 * 86400000);
        to = now;
        bucketFormat = 'day';
        break;
      case 'this-year':
        from = new Date(now.getFullYear(), 0, 1);
        to = now;
        bucketFormat = 'day';
        break;
      case 'all':
      default: {
        const earliest = await SearchJob.findOne().sort({ createdAt: 1 }).select('createdAt').lean();
        from = earliest ? earliest.createdAt : new Date(now.getTime() - 365 * 86400000);
        to = now;
        bucketFormat = 'day';
        break;
      }
    }

    const dateTrunc = bucketFormat === 'hour'
      ? { $dateToString: { format: '%Y-%m-%dT%H:00', date: '$createdAt' } }
      : { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } };

    const buckets = await SearchJob.aggregate([
      { $match: { createdAt: { $gte: from, $lt: to }, status: { $in: ['completed', 'failed'] } } },
      { $group: { _id: { bucket: dateTrunc, status: '$status' }, count: { $sum: 1 } } },
      { $sort: { '_id.bucket': 1 } }
    ]);

    const completedMap = new Map();
    const failedMap = new Map();
    buckets.forEach(b => {
      const key = b._id.bucket;
      if (b._id.status === 'completed') completedMap.set(key, b.count);
      else if (b._id.status === 'failed') failedMap.set(key, b.count);
    });

    const allKeys = [...new Set([...completedMap.keys(), ...failedMap.keys()])].sort();

    const days = allKeys.map(key => ({
      date: key,
      completed: completedMap.get(key) || 0,
      failed: failedMap.get(key) || 0
    }));

    res.json({ ok: true, range: rangeKey, bucketFormat, days });
  } catch (err) {
    console.error('[admin /requests-chart] error:', err?.message || err);
    res.status(500).json({ ok: false, error: 'Failed to load requests chart' });
  }
});

/* ════════════════════════════════════════════════════════════
   ✅ NEW: CORRECTION REPORTS
   ════════════════════════════════════════════════════════════ */

// GET /api/admin/correction-reports/stats
router.get('/correction-reports/stats', async (req, res) => {
  try {
    const counts = await CorrectionReport.aggregate([
      { $group: { _id: '$status', count: { $sum: 1 } } }
    ]);

    const map = new Map(counts.map(c => [c._id, c.count]));
    const pending  = map.get('pending')  || 0;
    const applied  = map.get('applied')  || 0;
    const rejected = map.get('rejected') || 0;

    res.json({
      ok: true,
      pending,
      applied,
      rejected,
      total: pending + applied + rejected
    });
  } catch (err) {
    console.error('[admin /correction-reports/stats] error:', err?.message || err);
    res.status(500).json({ ok: false, error: 'Failed to load report stats' });
  }
});

// GET /api/admin/correction-reports?page=1&pageSize=20&status=pending&field=industry&search=acme
router.get('/correction-reports', async (req, res) => {
  try {
    const page     = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize, 10) || 20));
    const status   = String(req.query.status || 'all').toLowerCase();
    const field    = String(req.query.field || 'all');
    const search   = String(req.query.search || '').trim();

    const query = {};

    if (status !== 'all' && CorrectionReport.REPORT_STATUSES.includes(status)) {
      query.status = status;
    }
    if (field !== 'all' && CorrectionReport.REPORTABLE_FIELDS.includes(field)) {
      query.field = field;
    }
    if (search) {
      const safe = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rx = new RegExp(safe, 'i');
      query.$or = [
        { companyName: rx },
        { correction: rx },
        { currentValue: rx }
      ];
    }

    const total = await CorrectionReport.countDocuments(query);

    const docs = await CorrectionReport.find(query)
      .sort({ reportedAt: -1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .lean();

    const userIds = [...new Set(docs.map(d => String(d.userId)).filter(Boolean))];
    const users = await User.find({ _id: { $in: userIds } })
      .select('username fullName email')
      .lean();
    const userMap = new Map(users.map(u => [String(u._id), u]));

    const reports = docs.map(d => {
      const u = userMap.get(String(d.userId));
      return {
        id: String(d._id),
        companyId: d.companyId,
        companyName: d.companyName || 'Unknown company',
        field: d.field,
        currentValue: d.currentValue || '',
        correction: d.correction,
        status: d.status,
        user: u?.username || u?.fullName || u?.email || 'Unknown',
        userEmail: u?.email || '',
        reportedAt: d.reportedAt,
        time: d.reportedAt ? getTimeAgo(d.reportedAt) : 'Just now',
        resolvedAt: d.resolvedAt || null,
        resolvedBy: d.resolvedBy || null
      };
    });

    res.json({
      ok: true,
      reports,
      total,
      page,
      pageSize,
      hasMore: page * pageSize < total
    });
  } catch (err) {
    console.error('[admin /correction-reports] error:', err?.message || err);
    res.status(500).json({ ok: false, error: 'Failed to load correction reports' });
  }
});

// PATCH /api/admin/correction-reports/:id  { status: 'applied' | 'rejected' }
router.patch('/correction-reports/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body || {};

    const mongoose = require('mongoose');
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ ok: false, error: 'Invalid report id' });
    }

    if (!['applied', 'rejected'].includes(status)) {
      return res.status(400).json({ ok: false, error: 'Status must be applied or rejected' });
    }

    const report = await CorrectionReport.findById(id);
    if (!report) {
      return res.status(404).json({ ok: false, error: 'Report not found' });
    }

    if (report.status !== 'pending') {
      return res.status(409).json({ ok: false, error: 'This report has already been resolved' });
    }

    let updatedSavedCount = 0;

    if (status === 'applied' && report.field !== 'other') {
      const savedDocs = await SavedCompany.find({ companyId: report.companyId });

      for (const doc of savedDocs) {
        const data = doc.companyData || {};
        data[report.field] = report.correction;
        doc.companyData = data;
        doc.markModified('companyData');
        await doc.save();
        updatedSavedCount++;
      }
    }

    report.status = status;
    report.resolvedAt = new Date();
    report.resolvedBy = req.adminUser?.email || String(req.adminUser?._id || 'admin');
    await report.save();

    console.log(`[admin correction] ${status} report=${id} company=${report.companyId} field=${report.field} savedUpdated=${updatedSavedCount}`);

    res.json({
      ok: true,
      report: {
        id: String(report._id),
        status: report.status,
        resolvedAt: report.resolvedAt,
        resolvedBy: report.resolvedBy
      },
      savedCompaniesUpdated: updatedSavedCount
    });
  } catch (err) {
    console.error('[admin PATCH /correction-reports/:id] error:', err?.message || err);
    res.status(500).json({ ok: false, error: 'Failed to update report' });
  }
});

// Health check
// Community ICP template moderation — all routes inherit requireAdmin above.
router.get('/templates/pending', async (req, res) => {
  try {
    const templates = await Template.find({ status: 'pending_review' })
      .select('+structuredIcp ownerId title summary tags priceCredits criteriaPreview version createdAt sourceJobId')
      .sort({ createdAt: 1 })
      .limit(100)
      .lean();
    return res.json({ ok: true, templates });
  } catch (err) {
    console.error('[admin templates pending]', err?.message || err);
    return res.status(500).json({ ok: false, error: 'Could not load pending templates.' });
  }
});

router.patch('/templates/:id/review', async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(String(req.params.id || ''))) {
      return res.status(400).json({ ok: false, error: 'Invalid template id.' });
    }
    const decision = String(req.body?.decision || '').toLowerCase();
    if (!['approve', 'reject'].includes(decision)) {
      return res.status(400).json({ ok: false, error: 'Decision must be approve or reject.' });
    }
    const note = String(req.body?.note || '').replace(/[<>\u0000-\u001f]/g, ' ').trim().slice(0, 500);
    // Humans can review the fallback queue (pending) AND override the AI by
    // rejecting a published template (takedown) — which triggers buyer refunds.
    const template = await Template.findOne({ _id: req.params.id, status: { $in: ['pending_review', 'published'] } }).select('+structuredIcp');
    if (!template) return res.status(404).json({ ok: false, error: 'Reviewable template not found.' });
    const wasPublished = template.status === 'published';
    if (decision === 'approve') {
      if (wasPublished) return res.status(409).json({ ok: false, error: 'Template is already published.' });
      const validation = IcpBuilder.validateIcp(template.structuredIcp);
      if (!validation.isValid) return res.status(422).json({ ok: false, error: 'Template ICP failed schema validation.', details: validation.errors });
      template.status = 'published';
      template.publishedAt = new Date();
      template.reviewNote = '';
    } else {
      template.status = 'rejected';
      template.reviewNote = note || 'Please review the template policy and resubmit.';
    }
    template.reviewedAt = new Date();
    template.reviewerId = req.adminUser._id;
    template.reviewedByAi = false;
    await template.save();
    if (wasPublished && decision === 'reject') {
      // Buyer protection: auto-refund paid unlocks of a template taken down.
      try {
        await CreditService.refundTemplateUnlocks({ templateId: template._id, reason: 'template_rejected_by_admin' });
      } catch (refundErr) {
        console.error('[admin template review refund]', refundErr?.message || refundErr);
      }
    }
    return res.json({ ok: true, template: { id: String(template._id), status: template.status, reviewedAt: template.reviewedAt, reviewNote: template.reviewNote } });
  } catch (err) {
    console.error('[admin template review]', err?.message || err);
    return res.status(500).json({ ok: false, error: 'Could not review template.' });
  }
});

router.get('/templates/reports', async (req, res) => {
  try {
    const reports = await TemplateReport.find({ status: 'open' }).sort({ createdAt: 1 }).limit(100).lean();
    return res.json({ ok: true, reports });
  } catch (err) {
    console.error('[admin template reports]', err?.message || err);
    return res.status(500).json({ ok: false, error: 'Could not load template reports.' });
  }
});

router.patch('/templates/reports/:id', async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(String(req.params.id || ''))) {
      return res.status(400).json({ ok: false, error: 'Invalid report id.' });
    }
    const status = String(req.body?.status || '').toLowerCase();
    if (!['reviewed', 'dismissed', 'actioned'].includes(status)) {
      return res.status(400).json({ ok: false, error: 'Invalid report status.' });
    }
    const report = await TemplateReport.findOneAndUpdate(
      { _id: req.params.id, status: 'open' },
      { $set: { status, reviewedAt: new Date(), reviewerId: req.adminUser._id } },
      { new: true }
    );
    if (!report) return res.status(404).json({ ok: false, error: 'Open report not found.' });
    if (status === 'actioned') {
      const taken = await Template.findOneAndUpdate(
        { _id: report.templateId, status: 'published' },
        { $set: { status: 'archived' } },
        { new: false }
      );
      if (taken) {
        // Buyer protection: auto-refund paid unlocks of the taken-down template.
        try {
          await CreditService.refundTemplateUnlocks({ templateId: report.templateId, reason: 'template_removed_after_report' });
        } catch (refundErr) {
          console.error('[admin report refund]', refundErr?.message || refundErr);
        }
      }
    }
    return res.json({ ok: true, report: { id: String(report._id), status: report.status } });
  } catch (err) {
    console.error('[admin template report review]', err?.message || err);
    return res.status(500).json({ ok: false, error: 'Could not update report.' });
  }
});

// ─── Skyline Autopilot controls ──────────────────────────────────────────────
// GET /api/admin/autopilot/status — caps, budget used today, system account, recent cycles.
router.get('/autopilot/status', async (req, res) => {
  try {
    const autopilot = require('./templateAutopilot');
    res.json({ ok: true, ...(await autopilot.autopilotStatus()) });
  } catch (err) {
    console.error('[Admin][Autopilot] status failed:', err && err.message ? err.message : err);
    res.status(500).json({ ok: false, error: 'AUTOPILOT_STATUS_FAILED' });
  }
});

// POST /api/admin/autopilot/run — trigger a cycle now (fire-and-forget; may run for minutes).
router.post('/autopilot/run', async (req, res) => {
  try {
    const autopilot = require('./templateAutopilot');
    const result = await autopilot.triggerManualRun();
    if (!result.ok) return res.status(409).json(result);
    res.json(result);
  } catch (err) {
    console.error('[Admin][Autopilot] manual run failed:', err && err.message ? err.message : err);
    res.status(500).json({ ok: false, error: 'AUTOPILOT_RUN_FAILED' });
  }
});

router.get('/ping', (req, res) => {
  res.json({ ok: true, message: 'admin routes alive', email: req.adminUser.email });
});

module.exports = router;
