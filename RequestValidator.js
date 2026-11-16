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

    // ✅ FIXED: Use camelCase field names matching MongoDB schema
    const jobData = {
      jobId: jobId,              // NOT job_id
      userId: user.id,           // NOT user_id
      query: query.trim(),       // NOT raw_brief
      planId: user.plan_id || 'free',
      status: 'queued',
      pipelineVersion: 'v1',
      schemaVersion: 'v1',
      createdAt: new Date()
    };

    // Step 5: Save job to MongoDB with diagnostic logging & safe rollback
    let savedJob;
    try {
      savedJob = await jobRepository.createJob(jobData);
      console.log(`[Layer1] ✅ Job saved successfully: ${jobId}`);
    } catch (dbError) {
      console.error(`[Layer1] ❌ MongoDB save failed`, {
        jobId,
        userId: user.id,
        errorName: dbError.name,
        errorCode: dbError.code,
        errorMessage: dbError.message,
        keyValue: dbError.keyValue,
        stack: dbError.stack
      });

      // ✅ FIXED: Safe rollback with method existence check
      if (typeof quotaService.rollbackSearch === 'function') {
        try {
          await quotaService.rollbackSearch(user.id, quota.reservedAmount);
          console.log(`[Layer1] 🔄 Quota rolled back for user: ${user.id}`);
        } catch (rollbackErr) {
          console.error(`[Layer1] ⚠️ Quota rollback FAILED for user: ${user.id}`, rollbackErr);
        }
      } else {
        console.warn(`[Layer1] ⚠️ quotaService.rollbackSearch not implemented`);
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
