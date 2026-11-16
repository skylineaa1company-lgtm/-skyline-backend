// RequestValidator.js
// Layer 1: Validates the search request, reserves quota, and creates the job.

'use strict';

const crypto = require('crypto');

class RequestValidator {
  static async validate(query, user, dependencies = {}) {
    const { quotaService, jobRepository } = dependencies;

    // Step 1: Validate query
    if (!query || typeof query !== 'string') {
      return {
        status: 'invalid',
        message: 'Please provide a company search brief.'
      };
    }

    // Step 2: Validate user
    if (!user?.id) {
      return {
        status: 'unauthorized',
        message: 'You must be signed in to run a search.'
      };
    }

    // Step 3: Reserve quota
    const quota = await quotaService.reserveSearch(user.id);

    if (!quota.success) {
      return {
        status: 'quota_exceeded',
        message: 'You have reached your search limit.'
      };
    }

    // Step 4: Generate job ID
    const jobId = `srch_${crypto.randomUUID()}`;

    const job = {
      job_id: jobId,
      user_id: user.id,
      plan_id: user.plan_id || 'free',
      status: 'queued',
      raw_brief: query.trim(),
      pipeline_version: 'v1',
      schema_version: 'v1',
      created_at: new Date()
    };

    // Step 5: Save job to MongoDB with diagnostic logging & rollback
    let savedJob;
    try {
      savedJob = await jobRepository.createJob(job);
      console.log(`[Layer1] ✅ Job saved successfully: ${job.job_id}`);
    } catch (dbError) {
      console.error(`[Layer1] ❌ MongoDB save failed`, {
        jobId: job.job_id,
        userId: job.user_id,
        errorName: dbError.name,
        errorCode: dbError.code,
        errorMessage: dbError.message,
        keyValue: dbError.keyValue,
        stack: dbError.stack
      });

      // Rollback reserved quota since job creation failed
      try {
        await quotaService.rollbackSearch(user.id, quota.reservedAmount);
        console.log(`[Layer1] 🔄 Quota rolled back for user: ${user.id}`);
      } catch (rollbackErr) {
        console.error(`[Layer1] ⚠️ Quota rollback FAILED for user: ${user.id}`, rollbackErr);
      }

      return {
        status: 'error',
        message: 'Failed to persist search job. Please try again.'
      };
    }

    return {
      status: 'valid',
      job: savedJob
    };
  }
}

module.exports = RequestValidator;
