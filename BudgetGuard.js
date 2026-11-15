/**
 * BudgetGuard.js
 * Manages credit reservations and prevents overspending before API calls.
 */
class BudgetGuard {
  constructor(maxCredits = 50) {
    this.maxCredits = maxCredits;
    this.reservedCredits = 0;
    this.spentCredits = 0;
  }

  /**
   * Checks if there are enough available credits for a specific operation.
   * @param {number} amount - The number of credits required.
   * @returns {boolean} - True if credits are available.
   */
  canSpend(amount) {
    const available = this.maxCredits - (this.spentCredits + this.reservedCredits);
    return available >= amount;
  }

  /**
   * Reserves credits for an upcoming operation.
   * @param {number} amount - The number of credits to reserve.
   * @returns {boolean} - True if reservation was successful.
   */
  reserve(amount) {
    if (this.canSpend(amount)) {
      this.reservedCredits += amount;
      return true;
    }
    return false;
  }

  /**
   * Confirms that reserved credits have been spent.
   * @param {number} amount - The actual amount spent.
   */
  confirmSpend(amount) {
    this.reservedCredits -= amount;
    this.spentCredits += amount;
  }

  /**
   * Releases reserved credits if an operation is cancelled or fails.
   * @param {number} amount - The amount to release.
   */
  release(amount) {
    this.reservedCredits -= amount;
  }

  /**
   * Gets the current available balance.
   * @returns {number}
   */
  getAvailable() {
    return this.maxCredits - (this.spentCredits + this.reservedCredits);
  }
}

module.exports = BudgetGuard;
