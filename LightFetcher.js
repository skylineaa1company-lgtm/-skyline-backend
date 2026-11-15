/**
 * LightFetcher.js
 * Fetches page titles/meta tags to verify a site is a live business (Zero API cost).
 */
const axios = require('axios');

class LightFetcher {
  /**
   * Fetches lightweight data from a URL to verify it's a valid business site.
   * @param {string} url 
   * @returns {object} - { isValid: boolean, title: string }
   */
  static async check(url) {
    try {
      // Set a short timeout to avoid hanging on slow sites
      const response = await axios.get(url, {
        timeout: 5000,
        headers: { 'User-Agent': 'LeadGenBot/1.0' },
        validateStatus: function (status) {
          return status >= 200 && status < 400;
        }
      });

      const html = response.data.substring(0, 1000); // Only need the head
      
      // Simple checks for validity
      const hasTitle = /<title[^>]*>([^<]+)<\/title>/i.test(html);
      const isParking = /parking|for sale|this domain/i.test(html);
      
      return {
        isValid: hasTitle && !isParking,
        title: hasTitle ? html.match(/<title[^>]*>([^<]+)<\/title>/i)[1] : 'No Title'
      };

    } catch (error) {
      return { isValid: false, title: 'Error' };
    }
  }
}

module.exports = LightFetcher;
