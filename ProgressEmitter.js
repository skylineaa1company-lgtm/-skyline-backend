/**
 * ProgressEmitter.js
 * Sends real-time pipeline progress events to the frontend through SSE.
 */

class ProgressEmitter {
  constructor(
    onProgress,
    onStage
  ) {
    this.onProgress =
      typeof onProgress ===
      'function'
        ? onProgress
        : () => {};

    this.onStage =
      typeof onStage ===
      'function'
        ? onStage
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

  legacyStage(stage) {
    const supportedStages = [
      's1',
      's2',
      's3',
      's4',
      's5'
    ];

    if (
      !supportedStages.includes(
        stage
      )
    ) {
      return;
    }

    this.onStage(stage);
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
    this.legacyStage('s1');

    this.progress(
      'understanding',
      'Request and target company profile understood',
      16,
      details
    );
  }

  planStarted() {
    this.legacyStage('s2');

    this.progress(
      'strategy',
      'Building research strategy',
      24
    );
  }

  planReady(
    queryCount
  ) {
    this.legacyStage('s2');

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
    this.legacyStage('s3');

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
    this.legacyStage('s3');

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
    this.legacyStage('s3');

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
    this.legacyStage('s3');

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
    this.legacyStage('s4');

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
    this.legacyStage('s4');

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
    this.legacyStage('s5');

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
    this.legacyStage('s5');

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
    this.legacyStage('s5');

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
    this.legacyStage('s5');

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
