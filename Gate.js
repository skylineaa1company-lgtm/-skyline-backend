/**
 * Gate.js
 * Filters out directories, social media, and invalid domains using cheap logic.
 */
const GATE_BLACKLIST = [
  'linkedin.com', 'twitter.com', 'facebook.com', 'instagram.com',
  'yelp.com', 'yellowpages.com', 'crunchbase.com', 'zoominfo.com',
  'glassdoor.com', 'indeed.com', 'angel.co', 'wellfound.com',
  'seedtable.com', 'startupblink.com', 'ftassociation.org', 
  'crowdreviews.com', 'merchantsavvy.co.uk', 'companies.london',
  'londonbusinessinsider.co.uk', 'fintechawardslondon.com',
  'londonrelocation.com', 'scaleupvoyager.com', 'news.crunchbase.com',
  'builtin.com', 'thefintechtimes.com', 'oxfordbusinessgroup.com',
  'inbestme.com', 'clear.bank', 'crowdreviews.com', 'builtinlondon.uk'
];

class Gate {
  /**
   * Checks if a candidate should be rejected immediately.
   * @param {object} candidate - The candidate object with a 'domain' property.
   * @returns {boolean} - True if the candidate is weak and should be discarded.
   */
  static isWeakCandidate(candidate) {
    // 1. If there's no name and no domain, it's useless.
    if (!candidate.name && !candidate.likelyDomain) {
      return true;
    }

    // 2. Check the likelyDomain against the blacklist.
    if (candidate.likelyDomain) {
      const domain = candidate.likelyDomain.toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
      
      // If the domain IS one of the blacklisted sites, it's an aggregator, not a company.
      if (GATE_BLACKLIST.some(bl => domain === bl || domain.endsWith(`.${bl}`))) {
        return true;
      }
    }

    // 3. Check the snippet for obvious directory patterns if domain is missing.
    const snippet = (candidate.snippet || '').toLowerCase();
    if (snippet.includes('directory of') || snippet.includes('list of companies')) {
       // Only reject if we don't have a strong domain signal
       if (!candidate.likelyDomain) return true;
    }

    return false;
  }

  /**
   * Filters an array of candidates.
   * @param {Array} candidates 
   * @returns {Array} - Only the strong candidates.
   */
  static filter(candidates) {
    return candidates.filter(c => !this.isWeakCandidate(c));
  }
}

module.exports = Gate;
