/**
 * EmailValidator.js
 * Checks MX records and filters generic emails.
 */
const dns = require('dns').promises;

const GENERIC_PREFIXES = ['info', 'support', 'contact', 'hello', 'admin', 'noreply', 'no-reply'];

class EmailValidator {
  /**
   * Checks if an email domain has valid MX records.
   * @param {string} email 
   * @returns {boolean}
   */
  static async hasValidMx(email) {
    const domain = email.split('@')[1];
    if (!domain) return false;

    try {
      const mxRecords = await dns.resolveMx(domain);
      return mxRecords.length > 0;
    } catch (e) {
      return false;
    }
  }

  /**
   * Checks if an email is a generic business address.
   * @param {string} email 
   * @returns {boolean} - True if it is generic.
   */
  static isGeneric(email) {
    const prefix = email.split('@')[0].toLowerCase();
    return GENERIC_PREFIXES.some(g => prefix === g);
  }

  /**
   * Validates a list of emails.
   * @param {Array<string>} emails 
   * @returns {Array<object>} - Validated emails with status.
   */
  static async validateBatch(emails) {
    const results = [];
    for (const email of emails) {
      const mxValid = await this.hasValidMx(email);
      const isGen = this.isGeneric(email);
      
      results.push({
        email,
        isValid: mxValid,
        isGeneric: isGen,
        quality: mxValid && !isGen ? 'HIGH' : (mxValid ? 'MEDIUM' : 'LOW')
      });
    }
    return results;
  }
}

module.exports = EmailValidator;
