'use strict';

const crypto = require('crypto');

class RequestValidator {
  static async validate(query, user, dependencies = {}) {
    const { quotaService, jobRepository } = dependencies;

    if (!query || typeof query !== 'string') {
      return {
        status: 'invalid',
        message: 'Please provide a company search brief.'
      };
    }

    if (!user?.id) {
      return {
        status: 'unauthorized',
        message: 'You must be signed in to run a search.'
      };
    }

    const quota = await quotaService.reserveSearch(user.id);

    if (!quota.success) {
      return {
        status: 'quota_exceeded',
        message: 'You have reached your search limit.'
      };
    }

    const jobId = `srch_${crypto.randomUUID()}`;

    const job = {
      job_id: jobId,
      user_id: user.id,
      userId: user.id,
      query: query.trim(),
      original_query: query.trim(),
      requested_company_count: 10,
      plan_id: user.plan_id || 'free',
      status: 'created',
      created_at: new Date()
    };

    await jobRepository.createJob(job);

    return {
      status: 'valid',
      job
    };
  }
}

module.exports = RequestValidator;
