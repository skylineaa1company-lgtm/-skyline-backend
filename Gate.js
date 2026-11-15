/**
 * Gate.js
 * Filters out directories, social media, and invalid domains using cheap logic.
 */
const GATE_BLACKLIST = [
  'linkedin.com', 'twitter.com', 'facebook.com', 'instagram.com',
  'yelp.com', 'yellowpages.com', 'crunchbase.com', 'zoominfo.com',
  'glassdoor.com', 'indeed.com', 'angel.co', 'wellfound.com'
];

class Gate {
  /**
   * Checks if a candidate should be rejected immediately.
   * @param {object} candidate - The candidate object with a 'domain' property.
   * @returns {boolean} - True if the candidate is weak and should be discarded.
   */
  static isWeakCandidate(candidate) {
    if (!candidate.domain || typeof candidate.domain !== 'string') {
      return true;
    }

    const domain = candidate.domain.toLowerCase();

    // Check against blacklist
    if (GATE_BLACKLIST.some(bl => domain.includes(bl))) {
      return true;
    }

    // Check for common directory patterns
    if (domain.includes('/directory/') || domain.includes('/listings/')) {
      return true;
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
