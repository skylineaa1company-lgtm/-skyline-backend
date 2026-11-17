/**
 * ProgressEmitter.js
 * Sends real-time pipeline progress events to the frontend through SSE.
 */

class ProgressEmitter {
  constructor(sendEvent) {
    this.sendEvent = sendEvent;
  }

  emit(
    stage,
    message,
    progress,
    details = {}
  ) {
    if (
      typeof this.sendEvent !==
      'function'
    ) {
      return;
    }

    this.sendEvent('progress', {
      stage,
      message,
      progress,
      details,
      timestamp:
        new Date().toISOString()
    });
  }

  requestReceived(
    query,
    details = {}
  ) {
    this.emit(
      'understanding',
      'Understanding your request',
      8,
      {
        query,
        ...details
      }
    );
  }

  icpReady(details = {}) {
    this.emit(
      'understanding',
      'Request and target company profile understood',
      16,
      details
    );
  }

  planStarted(details = {}) {
    this.emit(
      'strategy',
      'Building research strategy',
      24,
      details
    );
  }

  planReady(
    queryCount,
    details = {}
  ) {
    this.emit(
      'strategy',
      `Created a research plan with ${queryCount} searches`,
      34,
      {
        queryCount,
        ...details
      }
    );
  }

  discoveryStarted(
    queryCount,
    details = {}
  ) {
    this.emit(
      'searching',
      'Searching the web for companies',
      42,
      {
        queryCount,
        ...details
      }
    );
  }

  discoveryComplete(
    candidateCount,
    details = {}
  ) {
    this.emit(
      'searching',
      `Discovered ${candidateCount} potential companies`,
      52,
      {
        candidateCount,
        ...details
      }
    );
  }

  deduplicationComplete(
    uniqueCount,
    duplicateCount,
    details = {}
  ) {
    this.emit(
      'searching',
      `Removed ${duplicateCount} duplicate companies`,
      56,
      {
        uniqueCount,
        duplicateCount,
        ...details
      }
    );
  }

  screeningComplete(
    reviewCount,
    approvedCount,
    rejectedCount,
    details = {}
  ) {
    this.emit(
      'searching',
      `Screened ${reviewCount} companies against your requirements`,
      60,
      {
        reviewCount,
        approvedCount,
        rejectedCount,
        ...details
      }
    );
  }

  researchStarted(
    companyCount,
    details = {}
  ) {
    this.emit(
      'researching',
      `Researching ${companyCount} companies`,
      68,
      {
        companyCount,
        ...details
      }
    );
  }

  researchProgress(
    completedCount,
    totalCount,
    details = {}
  ) {
    const progress = 68 + Math.round(
      (completedCount /
        Math.max(totalCount, 1)) *
        14
    );

    this.emit(
      'researching',
      `Completed research for ${completedCount} of ${totalCount} companies`,
      progress,
      {
        completedCount,
        totalCount,
        ...details
      }
    );
  }

  researchComplete(
    completedCount,
    partialCount,
    details = {}
  ) {
    this.emit(
      'researching',
      `Completed research for ${completedCount} companies`,
      82,
      {
        completedCount,
        partialCount,
        ...details
      }
    );
  }

  profilesCreated(
    profileCount,
    details = {}
  ) {
    this.emit(
      'preparing',
      `Built ${profileCount} company profiles`,
      88,
      {
        profileCount,
        ...details
      }
    );
  }

  validationComplete(
    approvedCount,
    reviewCount,
    details = {}
  ) {
    this.emit(
      'preparing',
      `Validated ${approvedCount} companies`,
      94,
      {
        approvedCount,
        reviewCount,
        ...details
      }
    );
  }

  deliveryStarted(
    companyCount,
    details = {}
  ) {
    this.emit(
      'preparing',
      `Preparing ${companyCount} final companies`,
      97,
      {
        companyCount,
        ...details
      }
    );
  }

  deliveryComplete(
    companyCount,
    details = {}
  ) {
    this.emit(
      'complete',
      'Company results ready',
      100,
      {
        companyCount,
        ...details
      }
    );
  }

  failed(
    message,
    details = {}
  ) {
    this.emit(
      'failed',
      message ||
        'Research could not complete',
      100,
      details
    );
  }
}

module.exports =
  ProgressEmitter;
