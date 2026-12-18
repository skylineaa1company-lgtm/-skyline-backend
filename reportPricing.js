// ============================================================
// reportPricing.js
// Single source of truth for PDF report pricing.
// Used by server.js (billing) and subscriptionRoutes.js (quotes).
//
// Model (final, user-approved):
//   - Standard report: FREE for every user, capped per day.
//   - White-Label report: 1 credit per 5 companies (rounded up, min 1).
//   - Agency tier: White-Label at 50% off (rounded up).
//   - Charged ONLY on successful PDF generation.
// ============================================================

const REPORT_PRICING = {
  standardCredits: 0,
  freeStandardDailyLimit: 10,
  companiesPerCredit: 5,      // white-label: 1 credit per 5 companies
  minCredits: 1,
  agencyDiscountPercent: 50,  // Agency tier pays half on white-label
  maxCompanies: 50
};

function whiteLabelBaseCost(count) {
  const n = Number(count) || 0;
  return Math.max(REPORT_PRICING.minCredits, Math.ceil(n / REPORT_PRICING.companiesPerCredit));
}

function whiteLabelCost(count, isAgency) {
  const base = whiteLabelBaseCost(count);
  return isAgency
    ? Math.ceil(base * (100 - REPORT_PRICING.agencyDiscountPercent) / 100)
    : base;
}

module.exports = { REPORT_PRICING, whiteLabelBaseCost, whiteLabelCost };
