// adminControlRoutes.js — Skyline Control v2: full-control admin API.
// Mounted at /api/admin alongside adminRoutes.js (falls through on no match).
// Every mutation writes an AdminAuditLog row. requireAdmin on everything.
'use strict';
const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const { requireAdmin } = require('./adminAuth');
const AdminAuditLog = require('./AdminAuditLog');
const adminSecurity = require('./adminSecurity');

const User = require('./User');
const SearchJob = require('./SearchJob');
const FlwTransaction = require('./FlwTransaction');

router.use(requireAdmin);

/* ─────────── helpers ─────────── */
const parseRange = (rangeKey) => {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  switch (String(rangeKey || '7d')) {
    case 'today': return startOfToday;
    case '30d': return new Date(now.getTime() - 30 * 864e5);
    case '90d': return new Date(now.getTime() - 90 * 864e5);
    default: return new Date(now.getTime() - 7 * 864e5);
  }
};
const ipOf = (req) => (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').toString().slice(0, 64);
const uaOf = (req) => String(req.headers['user-agent'] || '').slice(0, 200);

async function audit(req, action, targetType, targetId, meta = {}) {
  try {
    await AdminAuditLog.create({
      actorId: String(req.adminUser?._id || ''), actorEmail: req.adminUser?.email || '',
      action, targetType, targetId: String(targetId || ''), meta,
      ip: ipOf(req), ua: uaOf(req)
    });
  } catch (e) { console.warn('[adminControl] audit failed:', e.message); }
}

const creditStateOf = (u) => {
  try { return typeof u.getCreditState === 'function' ? u.getCreditState() : null; } catch { return null; }
};

const FlagModel = mongoose.models.AdminFlag || mongoose.model('AdminFlag', new mongoose.Schema({
  name: { type: String, unique: true }, value: {}, updatedBy: String, updatedAt: Date
}, { timestamps: true }));

const AnnouncementModel = mongoose.models.Announcement || mongoose.model('Announcement', new mongoose.Schema({
  title: String, body: String, active: { type: Boolean, default: true }, createdBy: String
}, { timestamps: true }));

/* ═══════════ OVERVIEW ═══════════ */
router.get('/overview', async (req, res) => {
  try {
    const since7 = parseRange('7d'), since30 = parseRange('30d');
    const [totalUsers, paidUsers, runsToday, runs30, txAgg, recentJobs, usersByPlan] = await Promise.all([
      User.countDocuments({}),
      User.countDocuments({ planId: { $ne: 'free' } }),
      SearchJob.countDocuments({ createdAt: { $gte: new Date(new Date().setHours(0, 0, 0, 0)) } }),
      SearchJob.countDocuments({ createdAt: { $gte: since30 } }),
      FlwTransaction.aggregate([{ $match: { status: 'fulfilled', createdAt: { $gte: since30 } } }, { $group: { _id: { cur: '$currency', type: '$type' }, total: { $sum: '$amount' }, n: { $sum: 1 } } }]),
      SearchJob.find({ status: 'completed', createdAt: { $gte: since7 } }).sort({ createdAt: -1 }).limit(25).select('deliveryResult requestedCompanyCount searchBudget createdAt').lean(),
      User.aggregate([{ $group: { _id: '$planId', n: { $sum: 1 } } }])
    ]);
    const delivered = recentJobs.map(j => j.deliveryResult?.companiesDelivered ?? j.deliveryResult?.delivered ?? null).filter(v => typeof v === 'number');
    const deliveryRate = delivered.length ? Math.round(delivered.filter(v => v >= 10).length / delivered.length * 100) : null;
    const avgDelivered = delivered.length ? Math.round(delivered.reduce((a, b) => a + b, 0) / delivered.length * 10) / 10 : null;
    let prices = {};
    try { prices = require('./flwPrices').prices || {}; } catch { /* older shape */ }
    const planPrices = { starter: 39, growth: 99, agency: 249 };
    const mrrUsd = (usersByPlan.find(p => p._id === 'starter')?.n || 0) * planPrices.starter
      + (usersByPlan.find(p => p._id === 'growth')?.n || 0) * planPrices.growth
      + (usersByPlan.find(p => p._id === 'agency')?.n || 0) * planPrices.agency;
    res.json({
      ok: true,
      totalUsers, paidUsers, runsToday, runs30,
      mrrUsd, mrrNgn: Math.round(mrrUsd * 1500),
      revenue30: txAgg.map(t => ({ currency: t._id.cur, type: t._id.type, total: t.total, count: t.n })),
      deliveryRate, avgDelivered, sampledRuns: delivered.length,
      usersByPlan: usersByPlan.map(p => ({ plan: p._id || 'unknown', n: p.n })),
      pricesLoaded: Object.keys(prices).length > 0
    });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

/* ═══════════ CUSTOMERS ═══════════ */
router.get('/users', async (req, res) => {
  try {
    const { search = '', plan = '', status = '', page = 1 } = req.query;
    const q = {};
    if (search) q.$or = [
      { email: { $regex: String(search).slice(0, 64), $options: 'i' } },
      { username: { $regex: String(search).slice(0, 64), $options: 'i' } },
      { fullName: { $regex: String(search).slice(0, 64), $options: 'i' } }
    ];
    if (plan) q.planId = plan;
    if (status === 'banned') q.banned = true;
    if (status === 'active') q.banned = { $ne: true };
    const lim = 25, skip = (Math.max(1, Number(page)) - 1) * lim;
    const [rows, total] = await Promise.all([
      User.find(q).sort({ createdAt: -1 }).skip(skip).limit(lim)
        .select('email username fullName planId subscriptionEndDate creditsUsed bonusCredits bonusExpiresAt banned lastLogin createdAt').lean(),
      User.countDocuments(q)
    ]);
    res.json({ ok: true, users: rows, total, page: Number(page), pages: Math.ceil(total / lim) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.get('/users/:id', async (req, res) => {
  try {
    const u = await User.findById(req.params.id).select('-passwordHash -password -googleId');
    if (!u) return res.status(404).json({ ok: false, error: 'user_not_found' });
    const [runCount, lastRuns, txCount] = await Promise.all([
      SearchJob.countDocuments({ userId: u._id }),
      SearchJob.find({ userId: u._id }).sort({ createdAt: -1 }).limit(10)
        .select('jobId query status deliveryResult createdAt').lean(),
      FlwTransaction.countDocuments({ userId: u._id, status: 'fulfilled' })
    ]);
    res.json({ ok: true, user: u.toObject ? u.toObject() : u, creditState: creditStateOf(u), runCount, txCount, lastRuns });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.post('/users/:id/credits', async (req, res) => {
  try {
    const amount = Math.round(Number(req.body?.amount) || 0);
    const reason = String(req.body?.reason || '').slice(0, 300);
    if (!amount || Math.abs(amount) > 5000) return res.status(400).json({ ok: false, error: 'amount_out_of_range' });
    const u = await User.findById(req.params.id);
    if (!u) return res.status(404).json({ ok: false, error: 'user_not_found' });
    if (amount > 0) {
      u.bonusCredits = (u.bonusCredits || 0) + amount;
      if (!u.bonusExpiresAt || u.bonusExpiresAt < new Date()) {
        u.bonusExpiresAt = new Date(Date.now() + 90 * 864e5);
      }
    } else {
      const take = Math.abs(amount);
      const fromBonus = Math.min(u.bonusCredits || 0, take);
      u.bonusCredits = (u.bonusCredits || 0) - fromBonus;
      u.creditsUsed = Math.max(0, (u.creditsUsed || 0) + (take - fromBonus));
    }
    await u.save();
    await audit(req, amount > 0 ? 'grant_credits' : 'revoke_credits', 'user', u._id, { amount, reason });
    res.json({ ok: true, creditState: creditStateOf(u) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.patch('/users/:id', async (req, res) => {
  try {
    const u = await User.findById(req.params.id);
    if (!u) return res.status(404).json({ ok: false, error: 'user_not_found' });
    const changes = {};
    if (req.body?.plan) {
      u.planId = String(req.body.plan);
      const days = Math.min(365, Math.max(1, Number(req.body.days) || 30));
      u.subscriptionEndDate = new Date(Date.now() + days * 864e5);
      u.creditsUsed = 0;
      changes.plan = { planId: u.planId, days };
    }
    if (typeof req.body?.banned === 'boolean') { u.banned = req.body.banned; changes.banned = req.body.banned; }
    if (typeof req.body?.notes === 'string') { u.adminNotes = req.body.notes.slice(0, 2000); changes.notes = true; }
    await u.save();
    await audit(req, 'update_user', 'user', u._id, changes);
    res.json({ ok: true, changes });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.get('/users/:id/runs', async (req, res) => {
  try {
    const rows = await SearchJob.find({ userId: req.params.id }).sort({ createdAt: -1 }).limit(20)
      .select('jobId query status deliveryResult searchBudget createdAt').lean();
    res.json({ ok: true, runs: rows });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

/* ═══════════ REVENUE ═══════════ */
router.get('/revenue/summary', async (req, res) => {
  try {
    const since = parseRange(req.query.range);
    const agg = await FlwTransaction.aggregate([
      { $match: { status: 'fulfilled', createdAt: { $gte: since } } },
      { $group: { _id: { day: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }, cur: '$currency', type: '$type' }, total: { $sum: '$amount' }, n: { $sum: 1 } } },
      { $sort: { '_id.day': 1 } }
    ]);
    const byStatus = await FlwTransaction.aggregate([
      { $match: { createdAt: { $gte: since } } },
      { $group: { _id: '$status', n: { $sum: 1 } } }
    ]);
    res.json({ ok: true, series: agg, byStatus });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.get('/revenue/transactions', async (req, res) => {
  try {
    const { status = '', page = 1 } = req.query;
    const q = {};
    if (status) q.status = status;
    const lim = 25, skip = (Math.max(1, Number(page)) - 1) * lim;
    const [rows, total] = await Promise.all([
      FlwTransaction.find(q).sort({ createdAt: -1 }).skip(skip).limit(lim).lean(),
      FlwTransaction.countDocuments(q)
    ]);
    res.json({ ok: true, transactions: rows, total, page: Number(page), pages: Math.ceil(total / lim) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.get('/revenue/alerts', async (req, res) => {
  try {
    const dayAgo = new Date(Date.now() - 864e5);
    const [mismatch, stalePending, failed] = await Promise.all([
      FlwTransaction.find({ status: 'mismatch' }).sort({ createdAt: -1 }).limit(10).lean(),
      FlwTransaction.find({ status: 'pending', createdAt: { $lt: dayAgo } }).sort({ createdAt: -1 }).limit(10).lean(),
      FlwTransaction.find({ status: 'failed', createdAt: { $gte: parseRange('7d') } }).sort({ createdAt: -1 }).limit(10).lean()
    ]);
    res.json({ ok: true, mismatch, stalePending, failed, total: mismatch.length + stalePending.length + failed.length });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.post('/revenue/verify', async (req, res) => {
  try {
    const txRef = String(req.body?.txRef || '').slice(0, 120);
    const tx = await FlwTransaction.findOne({ txRef }).lean();
    if (!tx) return res.status(404).json({ ok: false, error: 'transaction_not_found' });
    let liveCheck = null;
    try {
      const flwClient = require('./flwClient');
      if (typeof flwClient.verifyTransaction === 'function') liveCheck = await flwClient.verifyTransaction(txRef);
    } catch (e) { liveCheck = { error: e.message }; }
    await audit(req, 'verify_transaction', 'transaction', txRef, {});
    res.json({ ok: true, transaction: tx, liveCheck, note: 'Fulfillment is idempotent — replaying a verified tx never double-credits.' });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

/* ═══════════ RUNS / OPERATIONS ═══════════ */
router.get('/runs', async (req, res) => {
  try {
    const { status = '', range = '7d', page = 1 } = req.query;
    const q = { createdAt: { $gte: parseRange(range) } };
    if (status) q.status = status;
    const lim = 25, skip = (Math.max(1, Number(page)) - 1) * lim;
    const [rows, total] = await Promise.all([
      SearchJob.find(q).sort({ createdAt: -1 }).skip(skip).limit(lim)
        .select('jobId userId query status deliveryResult searchBudget createdAt').lean(),
      SearchJob.countDocuments(q)
    ]);
    res.json({ ok: true, runs: rows, total, page: Number(page), pages: Math.ceil(total / lim) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.get('/runs/:jobId', async (req, res) => {
  try {
    const j = await SearchJob.findOne({ jobId: String(req.params.jobId).slice(0, 80) }).lean();
    if (!j) return res.status(404).json({ ok: false, error: 'run_not_found' });
    res.json({
      ok: true, run: {
        jobId: j.jobId, userId: j.userId, query: j.query, status: j.status, createdAt: j.createdAt,
        searchBudget: j.searchBudget,
        smoke: j.smokeTestResult?.smoke_summary || null,
        research: j.researchResult?.research_summary || null,
        validation: j.validationResult?.validation_summary || null,
        rejectionLedger: (j.validationResult?.rejection_ledger || []).slice(0, 30),
        delivery: j.deliveryResult || null,
        funnel: {
          pool: j.discoveryResult?.candidateCount ?? j.discoveryResult?.candidate_pool?.candidates?.length ?? null,
          smoked: j.smokeTestResult?.smoke_summary?.passed ?? null,
          researched: (j.researchResult?.research_summary?.completed ?? 0) + (j.researchResult?.research_summary?.partial ?? 0),
          approved: j.validationResult?.validation_summary?.approved ?? null,
          delivered: j.deliveryResult?.companiesDelivered ?? null
        }
      }
    });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.get('/ops/queue', (req, res) => {
  try {
    const runQueue = require('./runQueue');
    res.json({ ok: true, stats: runQueue.stats(), maxConcurrent: runQueue.MAX_CONCURRENT_RUNS });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.get('/ops/providers', (req, res) => {
  try {
    const freeWeb = require('./freeWeb');
    const health = typeof freeWeb.getHealth === 'function' ? freeWeb.getHealth() : {};
    res.json({ ok: true, ...health, cooldownMs: Number(process.env.BREAKER_COOLDOWN_MS || 600000) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.get('/ops/delivery-rate', async (req, res) => {
  try {
    const rows = await SearchJob.find({ status: 'completed', createdAt: { $gte: parseRange(req.query.range) } })
      .sort({ createdAt: -1 }).limit(50).select('deliveryResult createdAt').lean();
    const nums = rows.map(r => r.deliveryResult?.companiesDelivered ?? r.deliveryResult?.delivered ?? null).filter(v => typeof v === 'number');
    res.json({
      ok: true,
      runsSampled: nums.length,
      atTen: nums.filter(n => n >= 10).length,
      ratePct: nums.length ? Math.round(nums.filter(n => n >= 10).length / nums.length * 100) : null,
      avgDelivered: nums.length ? Math.round(nums.reduce((a, b) => a + b, 0) / nums.length * 10) / 10 : null
    });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.post('/ops/cancel-run', async (req, res) => {
  try {
    const jobId = String(req.body?.jobId || '').slice(0, 80);
    const j = await SearchJob.findOne({ jobId });
    if (!j) return res.status(404).json({ ok: false, error: 'run_not_found' });
    if (j.status === 'completed') return res.status(400).json({ ok: false, error: 'already_completed' });
    j.status = 'failed';
    j.cancelledByAdmin = true;
    await j.save();
    await audit(req, 'cancel_run', 'run', jobId, {});
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

/* ═══════════ SYSTEM ═══════════ */
const FLAG_DEFAULTS = () => ({
  SEARCH_ALLOW_TAVILY_FALLBACK: process.env.SEARCH_ALLOW_TAVILY_FALLBACK === '1',
  EXTRACT_BROWSER_FALLBACK: process.env.EXTRACT_BROWSER_FALLBACK !== '0',
  MAX_CONCURRENT_RUNS: String(process.env.MAX_CONCURRENT_RUNS || '6'),
  BREAKER_COOLDOWN_MS: String(process.env.BREAKER_COOLDOWN_MS || '600000'),
  MAINTENANCE_MODE: 'off'
});

router.get('/flags', async (req, res) => {
  try {
    const defaults = FLAG_DEFAULTS();
    const docs = await FlagModel.find({}).lean();
    const overrides = Object.fromEntries(docs.map(d => [d.name, d.value]));
    res.json({ ok: true, flags: Object.keys(defaults).map(name => ({
      name, value: overrides[name] !== undefined ? overrides[name] : defaults[name], overridden: overrides[name] !== undefined
    })) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.put('/flags/:name', async (req, res) => {
  try {
    const name = String(req.params.name).slice(0, 60);
    if (!FLAG_DEFAULTS().hasOwnProperty(name)) return res.status(400).json({ ok: false, error: 'unknown_flag' });
    await FlagModel.findOneAndUpdate({ name }, { value: req.body?.value, updatedBy: req.adminUser?.email || '', updatedAt: new Date() }, { upsert: true });
    await audit(req, 'flag_toggle', 'flag', name, { value: req.body?.value });
    res.json({ ok: true, name, value: req.body?.value, note: 'Env-backed flags apply on next deploy; MAINTENANCE_MODE + announcements apply live.' });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.get('/announcements', async (req, res) => {
  try {
    const rows = await AnnouncementModel.find({}).sort({ createdAt: -1 }).limit(20).lean();
    res.json({ ok: true, announcements: rows });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.post('/announcements', async (req, res) => {
  try {
    const title = String(req.body?.title || '').slice(0, 140);
    const body = String(req.body?.body || '').slice(0, 2000);
    if (!title || !body) return res.status(400).json({ ok: false, error: 'title_and_body_required' });
    const doc = await AnnouncementModel.create({ title, body, createdBy: req.adminUser?.email || '' });
    await audit(req, 'broadcast_announcement', 'system', doc._id, { title });
    res.json({ ok: true, announcement: doc });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.post('/simulate', async (req, res) => {
  try {
    const query = String(req.body?.query || '').slice(0, 400);
    if (!query) return res.status(400).json({ ok: false, error: 'query_required' });
    const recent = await SearchJob.find({ status: { $in: ['completed', 'failed'] } }).sort({ createdAt: -1 }).limit(30).lean();
    const pools = recent.map(j => j.discoveryResult?.candidateCount ?? j.discoveryResult?.candidate_pool?.candidates?.length ?? 0).filter(Boolean);
    const delivered = recent.map(j => j.deliveryResult?.companiesDelivered ?? 0).filter(v => v > 0);
    const avgPool = pools.length ? Math.round(pools.reduce((a, b) => a + b, 0) / pools.length) : 56;
    const avgDelivered = delivered.length ? delivered.reduce((a, b) => a + b, 0) / delivered.length : 8;
    const words = query.split(/\s+/).length;
    const estimate = Math.min(90, Math.round(avgPool * (words > 6 ? 1 : 0.85)));
    res.json({
      ok: true,
      query,
      projected: {
        pool: estimate,
        smokePass: Math.round(estimate * 0.4),
        researched: Math.min(40, Math.round(estimate * 0.4)),
        delivered: Math.min(10, Math.round(avgDelivered)),
        confidence: recent.length >= 10 ? 'high' : 'medium'
      },
      historical: { avgPool, avgDelivered: Math.round(avgDelivered * 10) / 10, runsSampled: recent.length },
      estimatedAiCostUsd: Math.round(Math.min(10, avgDelivered) * 0.02 * 100) / 100,
      note: 'Dry-run projection from your own historical funnel rates — costs nothing.'
    });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

/* ═══════════ SECURITY ═══════════ */
router.get('/audit', async (req, res) => {
  try {
    const { action = '', page = 1 } = req.query;
    const q = {};
    if (action) q.action = action;
    const lim = 50, skip = (Math.max(1, Number(page)) - 1) * lim;
    const [rows, total] = await Promise.all([
      AdminAuditLog.find(q).sort({ createdAt: -1 }).skip(skip).limit(lim).lean(),
      AdminAuditLog.countDocuments(q)
    ]);
    res.json({ ok: true, rows, total, page: Number(page) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.get('/logins', async (req, res) => {
  try {
    const rows = await AdminAuditLog.find({ action: { $in: ['admin_login', 'admin_login_failed', 'admin_2fa_failed', 'admin_2fa_ok'] } })
      .sort({ createdAt: -1 }).limit(50).lean();
    res.json({ ok: true, logins: rows });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.get('/sessions', async (req, res) => {
  try {
    const u = await User.findById(req.adminUser._id).lean();
    res.json({
      ok: true,
      trustedDevices: (u?.trustedDevices || []).map(d => ({ at: d.at, key: String(d.key).slice(0, 8) + '…' })),
      tokenVersion: u?.tokenVersion || 0
    });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.post('/sessions/revoke-all', async (req, res) => {
  try {
    await User.findByIdAndUpdate(req.adminUser._id, { $inc: { tokenVersion: 1 }, $set: { trustedDevices: [] } });
    await audit(req, 'revoke_all_sessions', 'admin_session', req.adminUser._id, {});
    res.json({ ok: true, note: 'All sessions and trusted devices revoked. Next login needs password + PIN.' });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

router.post('/security/pin', async (req, res) => {
  try {
    const pin = String(req.body?.pin || '');
    const password = String(req.body?.password || '');
    if (!/^\d{6}$/.test(pin)) return res.status(400).json({ ok: false, error: 'pin_must_be_6_digits' });
    const u = await User.findById(req.adminUser._id);
    if (!u) return res.status(404).json({ ok: false, error: 'user_not_found' });
    const okPw = typeof u.comparePassword === 'function' ? await u.comparePassword(password) : false;
    if (!okPw) return res.status(403).json({ ok: false, error: 'password_required_to_set_pin' });
    u.adminPinHash = adminSecurity.hashPin(pin, u.adminPinHash || undefined);
    await u.save();
    await audit(req, 'set_admin_pin', 'admin_session', u._id, {});
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

/* ═══════════ SMART ALERTS ═══════════ */
router.get('/alerts', async (req, res) => {
  try {
    const alerts = [];
    try {
      const runQueue = require('./runQueue');
      const s = runQueue.stats();
      const depth = (s?.waiting ?? s?.queued ?? 0);
      if (depth > 10) alerts.push({ level: 'warn', code: 'queue_deep', message: `Run queue is deep: ${depth} waiting` });
    } catch { /* optional */ }
    try {
      const freeWeb = require('./freeWeb');
      const h = typeof freeWeb.getHealth === 'function' ? freeWeb.getHealth() : {};
      for (const [name, st] of Object.entries(h.breaker || {})) {
        if (st && st.openUntil && st.openUntil > Date.now()) {
          alerts.push({ level: 'warn', code: 'provider_paused', message: `Search provider "${name}" is paused by breaker` });
        }
      }
    } catch { /* optional */ }
    const rows = await SearchJob.find({ status: 'completed' }).sort({ createdAt: -1 }).limit(10).select('deliveryResult').lean();
    const nums = rows.map(r => r.deliveryResult?.companiesDelivered ?? r.deliveryResult?.delivered ?? null).filter(v => typeof v === 'number');
    if (nums.length >= 5) {
      const rate = nums.filter(n => n >= 10).length / nums.length;
      if (rate < 0.7) alerts.push({ level: 'critical', code: 'delivery_rate_low', message: `Delivery rate ${Math.round(rate * 100)}% over last ${nums.length} runs` });
    }
    const mismatch = await FlwTransaction.countDocuments({ status: 'mismatch' });
    if (mismatch > 0) alerts.push({ level: 'critical', code: 'payment_mismatch', message: `${mismatch} payment mismatch(es) need review` });
    const failedLogins = await AdminAuditLog.countDocuments({ action: 'admin_login_failed', createdAt: { $gte: new Date(Date.now() - 3600e3) } });
    if (failedLogins >= 10) alerts.push({ level: 'critical', code: 'bruteforce', message: `${failedLogins} failed admin logins in the last hour` });
    res.json({ ok: true, alerts });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

module.exports = router;
