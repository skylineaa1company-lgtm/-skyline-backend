/**
 * BudgetGuard.js
 * Enforces the 50-credit hard cap by tracking actual Tavily usage.
 */
class BudgetGuard {
  constructor(maxCredits = 50) {
    this.maxCredits = maxCredits;
    this.usedCredits = 0;
  }

  /**
   * Adds credits to the total usage.
   * @param {number} amount - The number of credits used.
   */
  addUsage(amount) {
    this.usedCredits += amount;
  }

  /**
   * Checks if there are enough credits remaining for a specific operation.
   * @param {number} amount - The number of credits required.
   * @returns {boolean} - True if credits are available.
   */
  canSpend(amount) {
    return (this.usedCredits + amount) <= this.maxCredits;
  }

  /**
   * Gets the current remaining balance.
   * @returns {number}
   */
  getRemaining() {
    return this.maxCredits - this.usedCredits;
  }

  /**
   * Gets the total used credits.
   * @returns {number}
   */
  getUsed() {
    return this.usedCredits;
  }
}

module.exports = BudgetGuard;
