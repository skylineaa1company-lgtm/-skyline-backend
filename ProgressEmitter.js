/**
 * ProgressEmitter.js
 * Sends real-time pipeline progress events to the frontend through SSE.
 */

class ProgressEmitter {
  constructor(onProgress) {
    this.onProgress =
      typeof onProgress ===
      'function'
        ? onProgress
        : () => {};
  }

  progress(
    stage,
    message,
    percent,
    details = {}
  ) {
    this.onProgress(
      'progress',
      {
        stage,
        message,
        progress: percent,
        details,
        timestamp:
          new Date().toISOString()
      }
    );
  }

  requestReceived(
    query
  ) {
    this.progress(
      'understanding',
      'Understanding your request',
      8,
      { query }
    );
  }

  icpReady(
    details = {}
  ) {
    this.progress(
      'understanding',
      'Request and target company profile understood',
      16,
      details
    );
  }

  planStarted() {
    this.progress(
      'strategy',
      'Building research strategy',
      24
    );
  }

  planReady(
    queryCount
  ) {
    this.progress(
      'strategy',
      `Created a research plan with ${queryCount} searches`,
      34,
      {
        queryCount
      }
    );
  }

  discoveryStarted(
    queryCount
  ) {
    this.progress(
      'searching',
      'Searching the web for companies',
      42,
      {
        queryCount
      }
    );
  }

  discoveryComplete(
    candidateCount
  ) {
    this.progress(
      'searching',
      `Discovered ${candidateCount} potential companies`,
      52,
      {
        candidateCount
      }
    );
  }

  deduplicationComplete(
    uniqueCount,
    duplicateCount
  ) {
    this.progress(
      'searching',
      `Removed ${duplicateCount} duplicate companies`,
      56,
      {
        uniqueCount,
        duplicateCount
      }
    );
  }

  screeningComplete(
    reviewCount,
    approvedCount,
    rejectedCount
  ) {
    this.progress(
      'searching',
      `Screened ${reviewCount} companies against your requirements`,
      60,
      {
        reviewCount,
        approvedCount,
        rejectedCount
      }
    );
  }

  researchStarted(
    companyCount
  ) {
    this.progress(
      'researching',
      `Researching ${companyCount} companies`,
      68,
      {
        companyCount
      }
    );
  }

  researchComplete(
    completedCount,
    partialCount
  ) {
    this.progress(
      'researching',
      `Completed research for ${completedCount} companies`,
      82,
      {
        completedCount,
        partialCount
      }
    );
  }

  profilesCreated(
    profileCount
  ) {
    this.progress(
      'preparing',
      `Built ${profileCount} company profiles`,
      88,
      {
        profileCount
      }
    );
  }

  validationComplete(
    approvedCount,
    reviewCount
  ) {
    this.progress(
      'preparing',
      `Validated ${approvedCount} companies`,
      94,
      {
        approvedCount,
        reviewCount
      }
    );
  }

  deliveryStarted(
    companyCount
  ) {
    this.progress(
      'preparing',
      `Preparing ${companyCount} final companies`,
      97,
      {
        companyCount
      }
    );
  }

  deliveryComplete(
    companyCount,
    companies
  ) {
    this.onProgress('s5', {
      companies
    });

    this.progress(
      'complete',
      'Company results ready',
      100,
      {
        companyCount,
        companies
      }
    );
  }

  failed(message) {
    this.progress(
      'failed',
      message ||
        'Research could not complete',
      100
    );
  }
}

module.exports =
  ProgressEmitter;
