'use strict';

const IcpBuilder = require('./IcpBuilder');

const MAX_ICP_BYTES = 30000;
const PRIVATE_TEXT_PATTERN = /(?:\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b|https?:\/\/|\b\+?\d[\d\s().-]{9,}\b)/i;

function normalizeTags(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new TypeError('Tags must be a list.');
  return [...new Set(value.map(tag => String(tag).trim().toLowerCase()).filter(Boolean))].slice(0, 8).map(tag => {
    if (tag.length > 32 || !/^[\p{L}\p{N} &'_-]+$/u.test(tag)) throw new TypeError('A tag contains unsupported characters or is too long.');
    return tag;
  });
}

function normalizeIcp(icp) {
  if (!icp || typeof icp !== 'object' || Array.isArray(icp)) throw new TypeError('A structured ICP is required.');
  const validation = IcpBuilder.validateIcp(icp);
  if (!validation.isValid) throw new TypeError(`The source ICP is invalid: ${validation.errors.slice(0, 3).join('; ')}`);

  const copy = JSON.parse(JSON.stringify(icp));
  const json = JSON.stringify(copy);
  if (Buffer.byteLength(json, 'utf8') > MAX_ICP_BYTES) throw new TypeError('The ICP is too large to publish as a template.');

  const strings = [];
  (function walk(value) {
    if (typeof value === 'string') strings.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  })(copy);
  if (strings.some(value => PRIVATE_TEXT_PATTERN.test(value))) {
    throw new TypeError('The ICP appears to contain an email, URL, or phone number. Remove private/customer-specific details before publishing.');
  }
  return copy;
}

function buildCriteriaPreview(icp) {
  const firm = icp.firmographics || {};
  const industries = firm.industries || {};
  const locations = firm.locations || {};
  const size = firm.company_size || {};
  const locationLabels = (locations.must_have || []).map(item => [item.city, item.country].filter(Boolean).join(', ')).filter(Boolean).slice(0, 5);
  const signals = (icp.positive_signals || []).map(item => typeof item === 'string' ? item : item.signal).filter(Boolean).slice(0, 5);
  return {
    industry: String(industries.primary || 'General').slice(0, 80),
    subIndustries: (industries.sub_industries || []).slice(0, 5).map(x => String(x).slice(0, 60)),
    locations: locationLabels,
    minEmployees: Number.isFinite(size.min_employees) ? size.min_employees : null,
    maxEmployees: Number.isFinite(size.max_employees) ? size.max_employees : null,
    signals: signals.map(x => String(x).slice(0, 100)),
    summary: String(icp.icp_summary || '').slice(0, 240)
  };
}

function cleanText(value, field, maxLength, { required = false } = {}) {
  if (typeof value !== 'string') throw new TypeError(`${field} must be text.`);
  const cleaned = value.replace(/[<>\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (required && !cleaned) throw new TypeError(`${field} is required.`);
  if (cleaned.length > maxLength) throw new TypeError(`${field} must be ${maxLength} characters or fewer.`);
  return cleaned;
}

function publicCard(template) {
  const metrics = template.metrics || {};
  const ratingCount = Number(metrics.ratingCount || 0);
  return {
    id: String(template._id),
    title: template.title,
    summary: template.summary,
    tags: template.tags || [],
    priceCredits: Number(template.priceCredits || 0),
    version: Number(template.version || 1),
    criteriaPreview: template.criteriaPreview,
    publishedAt: template.publishedAt,
    reviewedByAi: template.reviewedByAi === true,
    reviewedAt: template.reviewedAt || null,
    isOfficial: template.isOfficial === true,
    validatedCount: Number((template.autopilot && template.autopilot.validatedCount) || 0),
    validatedAt: (template.autopilot && template.autopilot.validatedAt) || null,
    metrics: {
      completedRuns: Number(metrics.completedRuns || 0),
      deliveredCompanies: Number(metrics.deliveredCompanies || 0),
      averageCoveragePct: Number(metrics.coverageSamples || 0) >= 5
        ? Math.round(Number(metrics.coverageTotal || 0) / Number(metrics.coverageSamples || 1))
        : null,
      ratingAverage: ratingCount >= 3 ? Math.round((Number(metrics.ratingTotal || 0) / ratingCount) * 10) / 10 : null,
      ratingCount: ratingCount >= 3 ? ratingCount : 0
    }
  };
}

// ─────────────────────────────────────────────────────────────────────
// Selection-derived ICPs. A user hand-picks companies ("more like these")
// and the template criteria are DERIVED server-side from their firmographics.
// Only aggregate criteria ever enter the ICP — never company names,
// domains, or contact details. Numeric fields hold size bounds so no digit
// runs appear in strings (PRIVATE_TEXT_PATTERN scans strings only).
// ─────────────────────────────────────────────────────────────────────

function sanitizeCompanySelection(rows) {
  if (!Array.isArray(rows) || !rows.length) throw new TypeError('Select at least one company to derive criteria from.');
  if (rows.length > 80) throw new TypeError('A template can be derived from at most 80 selected companies.');
  const text = (value, max) => (typeof value === 'string'
    ? value.replace(/[<>\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
    : '');
  return rows.map((row) => {
    const r = row && typeof row === 'object' && !Array.isArray(row) ? row : {};
    const rawCount = r.employeeCount;
    const n = (rawCount === null || rawCount === undefined || rawCount === '') ? NaN : Number(rawCount);
    return {
      industry: text(r.industry, 100),
      city: text(r.city, 100),
      country: text(r.country, 100),
      employeeCount: Number.isFinite(n) && n >= 0 && n <= 100000000 ? Math.round(n) : null,
      employeeRange: text(r.employeeRange, 50)
    };
  });
}

function deriveIcpFromCompanies(rows) {
  const clean = sanitizeCompanySelection(rows);
  const industryVotes = new Map();
  const industryOrder = [];
  const locations = new Map();
  let minEmployees = null;
  let maxEmployees = null;
  const trackSize = (value) => {
    if (!Number.isFinite(value) || value < 0 || value > 100000000) return;
    const n = Math.round(value);
    if (minEmployees === null || n < minEmployees) minEmployees = n;
    if (maxEmployees === null || n > maxEmployees) maxEmployees = n;
  };

  for (const row of clean) {
    if (row.industry) {
      industryVotes.set(row.industry, (industryVotes.get(row.industry) || 0) + 1);
      if (!industryOrder.includes(row.industry)) industryOrder.push(row.industry);
    }
    if (row.city || row.country) {
      const key = `${row.city}\u0000${row.country}`;
      if (!locations.has(key)) locations.set(key, { city: row.city, country: row.country });
    }
    if (row.employeeCount !== null) trackSize(row.employeeCount);
    const rangeNumbers = row.employeeRange.match(/\d{1,9}/g);
    if (rangeNumbers) rangeNumbers.forEach((raw) => trackSize(Number(raw)));
  }

  const primary = [...industryVotes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
  const subIndustries = industryOrder.filter((name) => name !== primary).slice(0, 5);
  const mustHave = [...locations.values()].slice(0, 10);
  const locationLabel = mustHave
    .slice(0, 3)
    .map((item) => [item.city, item.country].filter(Boolean).join(', '))
    .join('; ');

  if (!primary && !mustHave.length) {
    throw new TypeError('The selected companies need at least an industry or a location to derive criteria from.');
  }

  // NOTE: icp_summary must avoid long digit runs (PRIVATE_TEXT_PATTERN).
  // Size bounds live only in numeric firmographics fields.
  const icpSummary = `Companies matching the selected example profile: ${primary || 'general'} businesses${locationLabel ? ` in ${locationLabel}` : ''}.`;

  const companySize = {};
  if (minEmployees !== null) companySize.min_employees = minEmployees;
  if (maxEmployees !== null) companySize.max_employees = maxEmployees;

  return {
    icp_summary: icpSummary,
    target_company_definition: {
      company_type: primary || 'General',
      business_model: 'Not specified',
      customer_type: 'Not specified',
      growth_stage: 'Not specified',
      ownership: 'Not specified'
    },
    firmographics: {
      industries: { primary: primary || 'General', sub_industries: subIndustries },
      locations: { must_have: mustHave },
      company_size: companySize
    },
    positive_signals: [],
    exclusions: [],
    match_evidence_required: ['Company profile matches the derived industry, location, and size criteria.'],
    search_intent: {
      primary_goal: 'Find companies similar to the user’s selected example companies.',
      secondary_goals: [],
      triggers: [],
      urgency: 'Not specified'
    },
    confidence: 0.8,
    clarification_required: false
  };
}

module.exports = { normalizeTags, normalizeIcp, buildCriteriaPreview, cleanText, publicCard, sanitizeCompanySelection, deriveIcpFromCompanies };
