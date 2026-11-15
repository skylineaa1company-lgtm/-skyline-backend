// ────────────────────────────────────────────────────────────────
// ContactFinder.js — Smart URL Mapping with Stop-on-Find Logic
// ────────────────────────────────────────────────────────────────
'use strict';

class ContactFinder {
  /**
   * Generates a prioritized list of URLs for a company.
   * @param {Array} companies - List of companies with domains.
   * @returns {Array} - Companies with mapped URLs.
   */
  static mapUrls(companies) {
    return companies.map(company => {
      if (!company.likelyDomain && !company.officialWebsite) return company;

      const domain = company.likelyDomain || company.officialWebsite;
      const baseUrl = domain.startsWith('http') ? domain : `https://${domain}`;

      // Priority 1: Homepage and Contact
      company.priorityUrls = [
        baseUrl, 
        `${baseUrl}/contact`,
        `${baseUrl}/get-in-touch`
      ];

      // Priority 2: About and Team (Only fetched if no email found in Priority 1)
      company.secondaryUrls = [
        `${baseUrl}/about`,
        `${baseUrl}/team`,
        `${baseUrl}/privacy`
      ];

      return company;
    });
  }
}

async function contactFinderRequest(input) {
  console.log('[ContactFinder] Started');
  const companies = Array.isArray(input.companies) ? input.companies : [];
  const mapped = ContactFinder.mapUrls(companies);
  console.log(`[ContactFinder] Mapped URLs for ${mapped.length} companies`);
  return { companies: mapped };
}

module.exports = contactFinderRequest;
