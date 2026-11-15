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
  'inbestme.com', 'clear.bank', 'builtinlondon.uk', 'tavily.com'
];

class Gate {
  /**
   * Checks if a candidate should be rejected immediately.
   * @param {object} candidate - The candidate object from CandidateBuilder.
   * @returns {boolean} - True if the candidate is weak and should be discarded.
   */
  static isWeakCandidate(candidate) {
    // 1. Must have a name
    if (!candidate.name || typeof candidate.name !== 'string' || candidate.name.trim().length === 0) {
      return true;
    }

    // 2. Check likelyDomain against blacklist
    if (candidate.likelyDomain) {
      const domain = candidate.likelyDomain.toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
      
      // If the domain IS one of the blacklisted sites, it's an aggregator.
      if (GATE_BLACKLIST.some(bl => domain === bl || domain.endsWith(`.${bl}`))) {
        return true;
      }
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
