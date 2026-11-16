/**
 * BudgetGuard.js
 * Tracks search quota per user and supports reservation plus rollback.
 */

class BudgetGuard {
  constructor(maxCreditsPerUser = 50) {
    this.maxCreditsPerUser =
      maxCreditsPerUser;

    this.userCredits = new Map();
  }

  getUserRecord(userId) {
    if (!this.userCredits.has(userId)) {
      this.userCredits.set(userId, {
        usedCredits: 0,
        reservedCredits: 0
      });
    }

    return this.userCredits.get(userId);
  }

  /**
   * Reserves one search credit for a user.
   * @param {string} userId
   * @returns {Promise<{success: boolean, reservedAmount: number, remainingCredits: number, message?: string}>}
   */
  async reserveSearch(userId) {
    if (!userId) {
      return {
        success: false,
        reservedAmount: 0,
        remainingCredits: 0,
        message: 'User ID is required.'
      };
    }

    const record =
      this.getUserRecord(userId);

    const totalCommitted =
      record.usedCredits +
      record.reservedCredits;

    if (
      totalCommitted >=
      this.maxCreditsPerUser
    ) {
      return {
        success: false,
        reservedAmount: 0,
        remainingCredits: Math.max(
          0,
          this.maxCreditsPerUser -
            totalCommitted
        ),
        message:
          'You have reached your search limit.'
      };
    }

    record.reservedCredits += 1;

    return {
      success: true,
      reservedAmount: 1,
      remainingCredits: Math.max(
        0,
        this.maxCreditsPerUser -
          totalCommitted -
          1
      )
    };
  }

  /**
   * Rolls back a reserved credit if job creation fails.
   * @param {string} userId
   * @param {number} amount
   * @returns {Promise<{success: boolean, remainingCredits: number}>}
   */
  async rollbackSearch(
    userId,
    amount = 1
  ) {
    if (!userId) {
      return {
        success: false,
        remainingCredits: 0
      };
    }

    const record =
      this.getUserRecord(userId);

    const rollbackAmount =
      Math.min(
        Math.max(
          Number(amount) || 0,
          0
        ),
        record.reservedCredits
      );

    record.reservedCredits -=
      rollbackAmount;

    return {
      success: true,
      remainingCredits: Math.max(
        0,
        this.maxCreditsPerUser -
          record.usedCredits -
          record.reservedCredits
      )
    };
  }

  /**
   * Confirms that a reserved credit was used.
   * @param {string} userId
   * @param {number} amount
   */
  confirmUsage(userId, amount = 1) {
    const record =
      this.getUserRecord(userId);

    const usedAmount = Math.min(
      Math.max(
        Number(amount) || 0,
        0
      ),
      record.reservedCredits
    );

    record.reservedCredits -=
      usedAmount;

    record.usedCredits += usedAmount;
  }

  /**
   * Adds credits directly to usage.
   * @param {string} userId
   * @param {number} amount
   */
  addUsage(userId, amount = 1) {
    const record =
      this.getUserRecord(userId);

    record.usedCredits += Number(
      amount
    );
  }

  /**
   * Checks whether a user can spend credits.
   * @param {string} userId
   * @param {number} amount
   * @returns {boolean}
   */
  canSpend(userId, amount = 1) {
    const record =
      this.getUserRecord(userId);

    return (
      record.usedCredits +
        record.reservedCredits +
        amount <=
      this.maxCreditsPerUser
    );
  }

  /**
   * Gets the remaining balance for a user.
   * @param {string} userId
   * @returns {number}
   */
  getRemaining(userId) {
    const record =
      this.getUserRecord(userId);

    return Math.max(
      0,
      this.maxCreditsPerUser -
        record.usedCredits -
        record.reservedCredits
    );
  }

  /**
   * Gets the total used credits for a user.
   * @param {string} userId
   * @returns {number}
   */
  getUsed(userId) {
    const record =
      this.getUserRecord(userId);

    return record.usedCredits;
  }
}

module.exports = BudgetGuard;
