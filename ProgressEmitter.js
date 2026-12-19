/**
 * ProgressEmitter.js
 * Sends real-time pipeline stage events to the frontend through SSE.
 */

class ProgressEmitter {
  constructor(onProgress) {
    this.onProgress =
      typeof onProgress ===
      'function'
        ? onProgress
        : () => {};
  }

  jobStarted(jobId) {
    this.onProgress('job_started', {
      jobId,
      timestamp: new Date().toISOString()
    });
  }

  stage(stage, message) {
    this.onProgress('stage', {
      stage,
      message,
      timestamp:
        new Date().toISOString()
    });
  }

  requestReceived(query) {
    this.stage(
      'understanding',
      'Understanding your request'
    );
  }

  icpReady(details = {}) {
    this.stage(
      'strategy',
      'Building research strategy'
    );
  }

  planReady(queryCount) {
    this.stage(
      'searching',
      'Searching the web for companies'
    );
  }

  discoveryComplete(
    candidateCount
  ) {
    this.stage(
      'researching',
      'Researching and verifying companies'
    );
  }

  researchComplete(
    completedCount,
    partialCount
  ) {
    this.stage(
      'preparing',
      'Preparing company results'
    );
  }

  deliveryComplete(
    companyCount,
    companies
  ) {
    this.onProgress('companies', {
      companies
    });

    this.stage(
      'complete',
      'Research completed'
    );
  }

  // Live per-company tracker events (Company 1 — SEARCHING / EVAL / VALIDATING …)
  company(data) {
    this.onProgress('company', {
      ...data,
      timestamp: new Date().toISOString()
    });
  }

  failed(message) {
    this.stage(
      'failed',
      message ||
        'Research could not complete'
    );
  }
}

module.exports =
  ProgressEmitter;
