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

const SearchJob = require('./SearchJob');
const Lead = require('./Lead');
const BudgetGuard = require('./BudgetGuard');

const budgetGuard = new BudgetGuard(50);

const quotaService = {
  reserveSearch: async (userId) =>
    budgetGuard.reserveSearch(userId),

  rollbackSearch: async (
    userId,
    amount
  ) =>
    budgetGuard.rollbackSearch(
      userId,
      amount
    ),

  confirmUsage: async (
    userId,
    amount
  ) =>
    budgetGuard.confirmUsage(
      userId,
      amount
    )
};

const jobRepository = {
  createJob: async (job) =>
    await SearchJob.findOneAndUpdate(
      { jobId: job.jobId },
      {
        $set: {
          jobId: job.jobId,
          userId: job.userId,
          query: job.query,
          planId: job.planId,
          status: job.status,
          pipelineVersion:
            job.pipelineVersion || 'v1',
          schemaVersion:
            job.schemaVersion || 'v1',
          createdAt: job.createdAt,
          updatedAt: new Date()
        }
      },
      {
        upsert: true,
        new: true,
        setDefaultsOnInsert: true
      }
    ),

  updateJobStatus: async (
    jobId,
    status
  ) =>
    await SearchJob.findOneAndUpdate(
      { jobId },
      {
        $set: {
          status,
          updatedAt: new Date()
        }
      },
      { new: true }
    ),

  updateDiscoveryResult: async (
    jobId,
    data
  ) =>
    await SearchJob.findOneAndUpdate(
      { jobId },
      {
        $set: {
          ...data,
          updatedAt: new Date()
        }
      },
      { new: true }
    ),

  updateDeduplicationResult: async (
    jobId,
    data
  ) =>
    await SearchJob.findOneAndUpdate(
      { jobId },
      {
        $set: {
          ...data,
          updatedAt: new Date()
        }
      },
      { new: true }
    ),

  updateScreeningResult: async (
    jobId,
    data
  ) =>
    await SearchJob.findOneAndUpdate(
      { jobId },
      {
        $set: {
          ...data,
          updatedAt: new Date()
        }
      },
      { new: true }
    ),

  updateResearchResult: async (
    jobId,
    data
  ) =>
    await SearchJob.findOneAndUpdate(
      { jobId },
      {
        $set: {
          ...data,
          updatedAt: new Date()
        }
      },
      { new: true }
    ),

  updateProfileBuilderResult: async (
    jobId,
    data
  ) =>
    await SearchJob.findOneAndUpdate(
      { jobId },
      {
        $set: {
          ...data,
          updatedAt: new Date()
        }
      },
      { new: true }
    ),

  updateValidationResult: async (
    jobId,
    data
  ) =>
    await SearchJob.findOneAndUpdate(
      { jobId },
      {
        $set: {
          ...data,
          updatedAt: new Date()
        }
      },
      { new: true }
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
  const job = await SearchJob.findOne({
    jobId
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
  let jobId = null;

  try {
    // ──────────────────────────────────────────────
    // LAYER 1: REQUEST VALIDATION
    // ──────────────────────────────────────────────
    const validation =
      await RequestValidator.validate(
        message || query,
        {
          id: userId,
          planId: 'free'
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
          jobId:
            validation.job?.jobId ||
            null
        }
      };
    }

    jobId = validation.job.jobId;

    const searchBrief =
      validation.job.query;

    // ──────────────────────────────────────────────
    // LAYER 2: ICP BUILDER
    // ──────────────────────────────────────────────
    console.log(
      '[Layer2] Starting ICP Builder:',
      jobId
    );

    const icpResult =
      await IcpBuilder.build(
        validation.job
      );

    console.log(
      '[Layer2] ICP Builder result:',
      JSON.stringify(
        {
          status: icpResult.status,
          code: icpResult.code,
          message: icpResult.message,
          hasIcp: Boolean(
            icpResult.icp
          )
        },
        null,
        2
      )
    );

    if (
      icpResult.status !== 'ready'
    ) {
      await jobRepository.updateJobStatus(
        jobId,
        'failed'
      );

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
    const planResult =
      await SearchPlanner.plan({
        ...validation.job,
        icp
      });

    if (
      planResult.status !== 'ready'
    ) {
      await jobRepository.updateJobStatus(
        jobId,
        'failed'
      );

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
          icp,
          searchPlan: planResult.plan
        },
        {
          searchJobRepository:
            jobRepository
        }
      );

    if (
      discoveryResult.status !==
      'ready'
    ) {
      await jobRepository.updateJobStatus(
        jobId,
        'failed'
      );

      return {
        reply:
          discoveryResult.message,
        meta: {
          status:
            discoveryResult.status,
          jobId
        }
      };
    }

    // ──────────────────────────────────────────────
    // LAYER 5: DEDUPLICATION ENGINE
    // ──────────────────────────────────────────────
    const jobAfterDiscovery =
      await getJob(jobId);

    const deduplicationResult =
      await DeduplicationEngine.deduplicate(
        jobAfterDiscovery,
        {
          searchJobRepository:
            jobRepository
        }
      );

    if (
      deduplicationResult.status !==
      'ready'
    ) {
      await jobRepository.updateJobStatus(
        jobId,
        'failed'
      );

      return {
        reply:
          'Deduplication failed.',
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
      await getJob(jobId);

    const screeningResult =
      await IcpScreener.screen(
        {
          ...jobAfterDeduplication,
          icp
        },
        {
          searchJobRepository:
            jobRepository
        }
      );

    if (
      screeningResult.status !==
      'ready'
    ) {
      await jobRepository.updateJobStatus(
        jobId,
        'failed'
      );

      return {
        reply:
          'ICP screening failed.',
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
      await getJob(jobId);

    const researchResult =
      await DeepResearcher.research(
        {
          ...jobAfterScreening,
          icp
        },
        {
          searchJobRepository:
            jobRepository
        }
      );

    if (
      researchResult.status !==
      'ready'
    ) {
      await jobRepository.updateJobStatus(
        jobId,
        'failed'
      );

      return {
        reply:
          'Deep research failed.',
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
      await getJob(jobId);

    const profileBuilderResult =
      await ProfileBuilder.buildProfiles(
        {
          ...jobAfterResearch,
          icp
        },
        {
          searchJobRepository:
            jobRepository
        }
      );

    if (
      profileBuilderResult.status !==
      'ready'
    ) {
      await jobRepository.updateJobStatus(
        jobId,
        'failed'
      );

      return {
        reply:
          'Profile building failed.',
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
          userId,
          requestedCompanyCount:
            icp.targetCount || 10
        },
        {
          searchJobRepository:
            jobRepository
        }
      );

    if (
      validationResult.status !==
      'ready'
    ) {
      await jobRepository.updateJobStatus(
        jobId,
        'failed'
      );

      return {
        reply:
          'Validation and scoring failed.',
        meta: {
          status: 'failed',
          jobId
        }
      };
    }

    // ──────────────────────────────────────────────
    // LAYER 10: DELIVERY ENGINE
    // ──────────────────────────────────────────────
    const jobAfterValidation =
      await getJob(jobId);

    const deliveryResult =
      await DeliveryEngine.deliver(
        {
          ...jobAfterValidation,
          icp,
          userId,
          query: searchBrief,
          requestedCompanyCount:
            icp.targetCount || 10
        },
        {
          leadRepository
        }
      );

    if (
      deliveryResult.status !==
      'ready'
    ) {
      await jobRepository.updateJobStatus(
        jobId,
        'failed'
      );

      return {
        reply:
          'Result delivery failed.',
        meta: {
          status: 'failed',
          jobId
        }
      };
    }

    await jobRepository.updateJobStatus(
      jobId,
      'completed'
    );

    const {
      companiesDelivered,
      companiesRequested,
      deliveryStatus,
      leadId
    } = deliveryResult;

    const reply =
      deliveryStatus === 'completed'
        ? `✅ Search complete. Delivered ${companiesDelivered} verified companies.`
        : `✅ Search complete. Delivered ${companiesDelivered} of ${companiesRequested} requested companies that met your quality standard.`;

    return {
      reply,

      meta: {
        status: 'completed',
        jobId,
        leadId,
        deliveryStatus,
        companiesDelivered,
        companiesRequested,
        nextStep:
          'View saved companies or download CSV.'
      }
    };
  } catch (error) {
    console.error(
      '[Orchestrator] Pipeline failed:',
      error
    );

    if (jobId) {
      try {
        await jobRepository.updateJobStatus(
          jobId,
          'failed'
        );
      } catch (updateError) {
        console.error(
          '[Orchestrator] Failed to update job status:',
          updateError
        );
      }
    }

    return {
      reply:
        'Something went wrong while processing your company search. Please try again.',
      meta: {
        status: 'failed',
        jobId,
        error: error.message
      }
    };
  }
}

module.exports = { generateFreeResponse };
