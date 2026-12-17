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

module.exports = { normalizeTags, normalizeIcp, buildCriteriaPreview, cleanText, publicCard };
