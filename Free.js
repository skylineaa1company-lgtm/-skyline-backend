// ────────────────────────────────────────────────────────────────
// Free.js — Orchestrator (Layers 1–10)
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
const DeliveryEngine = require('./DeliveryEngine');
const SearchHistory = require('./SearchHistory');
const Lead = require('./Lead');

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

const leadRepository = {
  upsertLead: async (leadData) =>
    await Lead.findOneAndUpdate(
      { jobId: leadData.jobId },
      leadData,
      {
        new: true,
        upsert: true,
        setDefaultsOnInsert: true
      }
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
          icp,
          user_id: userId,
          requested_company_count:
            validation.job.requested_company_count ||
            10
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
    // LAYER 10: DELIVERY ENGINE
    // ──────────────────────────────────────────────
    const jobAfterValidation = await getJob(jobId);

    const deliveryResult =
      await DeliveryEngine.deliver(
        {
          ...jobAfterValidation,
          icp,
          user_id: userId,
          requested_company_count:
            validation.job.requested_company_count ||
            10
        },
        {
          leadRepository
        }
      );

    if (deliveryResult.status !== 'ready') {
      return {
        reply: 'Result delivery failed.',
        meta: {
          status: 'failed',
          jobId
        }
      };
    }

    const {
      companies_delivered,
      companies_requested,
      delivery_status,
      lead_id
    } = deliveryResult;

    const reply =
      delivery_status === 'completed'
        ? `✅ Search complete. Delivered ${companies_delivered} verified companies.`
        : `✅ Search complete. Delivered ${companies_delivered} of ${companies_requested} requested companies that met your quality standard.`;

    return {
      reply,
      meta: {
        status: 'completed',
        jobId,
        leadId: lead_id,
        deliveryStatus: delivery_status,
        companiesDelivered,
        companiesRequested,
        nextStep: 'View saved companies or download CSV.'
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
