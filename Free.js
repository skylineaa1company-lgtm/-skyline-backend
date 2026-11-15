// ────────────────────────────────────────────────────────────────
// Free.js — Orchestrator (Layers 1–8)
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
const SearchHistory = require('./SearchHistory');

// Mock Dependencies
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
    )
};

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
    const validation = await RequestValidator.validate(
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
    const jobAfterDiscovery =
      await SearchHistory.findOne({ job_id: jobId });

    if (!jobAfterDiscovery) {
      return {
        reply: 'Discovery result could not be loaded.',
        meta: {
          status: 'failed',
          jobId
        }
      };
    }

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
    const jobAfterDeduplication =
      await SearchHistory.findOne({ job_id: jobId });

    if (!jobAfterDeduplication) {
      return {
        reply: 'Deduplication result could not be loaded.',
        meta: {
          status: 'failed',
          jobId
        }
      };
    }

    const screeningResult = await IcpScreener.screen(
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
    const jobAfterScreening =
      await SearchHistory.findOne({ job_id: jobId });

    if (!jobAfterScreening) {
      return {
        reply: 'Screening result could not be loaded.',
        meta: {
          status: 'failed',
          jobId
        }
      };
    }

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
    const jobAfterResearch =
      await SearchHistory.findOne({ job_id: jobId });

    if (!jobAfterResearch) {
      return {
        reply: 'Research result could not be loaded.',
        meta: {
          status: 'failed',
          jobId
        }
      };
    }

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
    // END OF LAYER 8
    // ──────────────────────────────────────────────
    return {
      reply: `✅ Company profiles created for ${profileBuilderResult.profile_count} companies. ${profileBuilderResult.ready_for_validation_count} profiles are ready for validation.`,
      meta: {
        status: 'profile_building_complete',
        jobId,
        profileCount: profileBuilderResult.profile_count,
        readyForValidationCount:
          profileBuilderResult.ready_for_validation_count,
        incompleteCount:
          profileBuilderResult.incomplete_count,
        nextLayer: 'Layer 9: Validation & Scoring'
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
