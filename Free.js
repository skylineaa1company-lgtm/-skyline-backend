// ────────────────────────────────────────────────────────────────
// Free.js — Orchestrator (Layers 1–9)
// ────────────────────────────────────────────────────────────────
'use strict';

const RequestValidator = require('./RequestValidator');
const IcpBuilder = require('./IcpBuilder');
const SearchPlanner = require('./SearchPlanner');
const DiscoveryEngine = require('./DiscoveryEngine');
const DeduplicationEngine = require('./DeduplicationEngine');
const IcpScreener = require('./IcpScreener');
const DeepResearcher = require('./DeepResearcher');
const ProfileBuilder = require('./ProfileBuilder');
const ValidationScoringEngine = require('./ValidationScoringEngine');
const SearchHistory = require('./SearchHistory');

const quotaService = {
  reserveSearch: async () => ({ success: true })
};

const jobRepository = {
  createJob: async (job) =>
    await SearchHistory.findOneAndUpdate(
      { job_id: job.job_id },
      job,
      { upsert: true }
    ),

  updateDiscoveryResult: async (id, data) =>
    await SearchHistory.findOneAndUpdate(
      { job_id: id },
      data
    ),

  updateDeduplicationResult: async (id, data) =>
    await SearchHistory.findOneAndUpdate(
      { job_id: id },
      data
    ),

  updateScreeningResult: async (id, data) =>
    await SearchHistory.findOneAndUpdate(
      { job_id: id },
      data
    ),

  updateResearchResult: async (id, data) =>
    await SearchHistory.findOneAndUpdate(
      { job_id: id },
      data
    ),

  updateProfileBuilderResult: async (id, data) =>
    await SearchHistory.findOneAndUpdate(
      { job_id: id },
      data
    ),

  updateValidationResult: async (id, data) =>
    await SearchHistory.findOneAndUpdate(
      { job_id: id },
      data
    )
};

async function getJob(jobId) {
  const job = await SearchHistory.findOne({
    job_id: jobId
  });

  if (!job) {
    throw new Error(
      `Job ${jobId} could not be loaded.`
    );
  }

  return job;
}

async function generateFreeResponse(
  message,
  history,
  userProfile,
  onProgress,
  options = {},
  onStage = () => {},
  userId = null,
  query = null
) {
  try {
    // ──────────────────────────────────────────────
    // LAYER 1: REQUEST VALIDATION
    // ──────────────────────────────────────────────
    const validation =
      await RequestValidator.validate(
        message || query,
        {
          id: userId,
          plan_id: 'free'
        },
        {
          quotaService,
          jobRepository
        }
      );

    if (validation.status !== 'valid') {
      return {
        reply: validation.message,
        meta: {
          status: validation.status,
          jobId: validation.job?.job_id || null
        }
      };
    }

    const jobId = validation.job.job_id;

    // ──────────────────────────────────────────────
    // LAYER 2: ICP BUILDER
    // ──────────────────────────────────────────────
    const icpResult = await IcpBuilder.build(
      validation.job
    );

    if (icpResult.status !== 'ready') {
      return {
        reply: icpResult.message,
        meta: {
          status: icpResult.status,
          jobId
        }
      };
    }

    const icp = icpResult.icp;

    // ──────────────────────────────────────────────
    // LAYER 3: SEARCH PLANNER
    // ──────────────────────────────────────────────
    const planResult = await SearchPlanner.plan({
      ...validation.job,
      icp
    });

    if (planResult.status !== 'ready') {
      return {
        reply: planResult.message,
        meta: {
          status: planResult.status,
          jobId
        }
      };
    }

    // ──────────────────────────────────────────────
    // LAYER 4: DISCOVERY ENGINE
    // ──────────────────────────────────────────────
    const discoveryResult =
      await DiscoveryEngine.discover(
        {
          ...validation.job,
          search_plan: planResult.plan
        },
        {
          searchHistoryRepository: jobRepository
        }
      );

    if (discoveryResult.status !== 'ready') {
      return {
        reply: discoveryResult.message,
        meta: {
          status: discoveryResult.status,
          jobId
        }
      };
    }

    // ──────────────────────────────────────────────
    // LAYER 5: DEDUPLICATION ENGINE
    // ──────────────────────────────────────────────
    const jobAfterDiscovery = await getJob(jobId);

    const deduplicationResult =
      await DeduplicationEngine.deduplicate(
        jobAfterDiscovery,
        {
          searchHistoryRepository: jobRepository
        }
      );

    if (deduplicationResult.status !== 'ready') {
      return {
        reply: 'Deduplication failed.',
        meta: {
          status: 'failed',
          jobId
        }
      };
    }

    // ──────────────────────────────────────────────
    // LAYER 6: ICP SCREENER
    // ──────────────────────────────────────────────
    const jobAfterDeduplication = await getJob(jobId);

    const screeningResult =
      await IcpScreener.screen(
        {
          ...jobAfterDeduplication,
          icp
        },
        {
          searchHistoryRepository: jobRepository
        }
      );

    if (screeningResult.status !== 'ready') {
      return {
        reply: 'ICP screening failed.',
        meta: {
          status: 'failed',
          jobId
        }
      };
    }

    // ──────────────────────────────────────────────
    // LAYER 7: DEEP RESEARCHER
    // ──────────────────────────────────────────────
    const jobAfterScreening = await getJob(jobId);

    const researchResult =
      await DeepResearcher.research(
        {
          ...jobAfterScreening,
          icp
        },
        {
          searchHistoryRepository: jobRepository
        }
      );

    if (researchResult.status !== 'ready') {
      return {
        reply: 'Deep research failed.',
        meta: {
          status: 'failed',
          jobId
        }
      };
    }

    // ──────────────────────────────────────────────
    // LAYER 8: PROFILE BUILDER
    // ──────────────────────────────────────────────
    const jobAfterResearch = await getJob(jobId);

    const profileBuilderResult =
      await ProfileBuilder.buildProfiles(
        {
          ...jobAfterResearch,
          icp
        },
        {
          searchHistoryRepository: jobRepository
        }
      );

    if (profileBuilderResult.status !== 'ready') {
      return {
        reply: 'Profile building failed.',
        meta: {
          status: 'failed',
          jobId
        }
      };
    }

    // ──────────────────────────────────────────────
    // LAYER 9: VALIDATION & SCORING
    // ──────────────────────────────────────────────
    const jobAfterProfileBuilding =
      await getJob(jobId);

    const validationResult =
      await ValidationScoringEngine.validate(
        {
          ...jobAfterProfileBuilding,
          icp
        },
        {
          searchHistoryRepository: jobRepository
        }
      );

    if (validationResult.status !== 'ready') {
      return {
        reply: 'Validation and scoring failed.',
        meta: {
          status: 'failed',
          jobId
        }
      };
    }

    // ──────────────────────────────────────────────
    // END OF LAYER 9
    // ──────────────────────────────────────────────
    return {
      reply: `✅ Validation complete. ${validationResult.final_delivery_count} companies are ready for final delivery.`,
      meta: {
        status: 'validation_complete',
        jobId,
        approvedCount:
          validationResult.approved_count,
        rejectedCount:
          validationResult.rejected_count,
        reviewCount: validationResult.review_count,
        finalDeliveryCount:
          validationResult.final_delivery_count,
        nextLayer:
          'Layer 10: Final Output & Delivery'
      }
    };
  } catch (error) {
    console.error(
      '[Orchestrator] Pipeline failed:',
      error
    );

    return {
      reply:
        'Something went wrong while processing your company search. Please try again.',
      meta: {
        status: 'failed',
        jobId: null,
        error: error.message
      }
    };
  }
}

module.exports = { generateFreeResponse };
