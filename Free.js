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
const ProgressEmitter = require('./ProgressEmitter');

const SearchJob = require('./SearchJob');
const Lead = require('./Lead');
const BudgetGuard = require('./BudgetGuard');

const budgetGuard = new BudgetGuard(50);

const quotaService = {
  reserveSearch: async (userId) =>
    budgetGuard.reserveSearch(
      userId
    ),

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
      {
        jobId: job.jobId
      },
      {
        $set: {
          jobId: job.jobId,
          userId: job.userId,
          query: job.query,
          planId: job.planId,
          status: job.status,
          pipelineVersion:
            job.pipelineVersion ||
            'v1',
          schemaVersion:
            job.schemaVersion ||
            'v1',
          createdAt:
            job.createdAt,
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
  upsertLead: async (
    leadData
  ) =>
    await Lead.findOneAndUpdate(
      {
        jobId: leadData.jobId
      },
      leadData,
      {
        new: true,
        upsert: true,
        setDefaultsOnInsert: true
      }
    )
};

async function getJob(jobId) {
  const job =
    await SearchJob.findOne({
      jobId
    });

  if (!job) {
    throw new Error(
      `Job ${jobId} could not be loaded.`
    );
  }

  return job.toObject();
}

function isLayerSuccess(result) {
  const successStatuses = [
    'ready',
    'complete',
    'completed',
    'discovery_complete',
    'deduplication_complete',
    'screening_complete',
    'research_complete',
    'profile_complete',
    'validation_complete',
    'delivery_complete'
  ];

  return successStatuses.includes(
    result?.status
  );
}

function logLayerResult(
  layerName,
  result
) {
  console.log(
    `[${layerName}] Result:`,
    JSON.stringify(
      {
        status:
          result?.status,
        code: result?.code,
        message:
          result?.message,
        hasData: Boolean(
          result?.icp ||
            result?.plan ||
            result?.candidate_count ||
            result?.candidateCount ||
            result?.uniqueCount ||
            result?.approvedCount ||
            result?.researchedCount ||
            result?.profileCount ||
            result?.finalDeliveryCount ||
            result?.companiesDelivered
        )
      },
      null,
      2
    )
  );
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

  const progressEmitter =
    new ProgressEmitter(
      onProgress,
      onStage
    );

  try {
    // ──────────────────────────────────────────────
    // LAYER 1: REQUEST VALIDATION
    // ──────────────────────────────────────────────
    console.log(
      '[Layer1] Starting Request Validator'
    );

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

    console.log(
      '[Layer1] Result:',
      JSON.stringify(
        {
          status:
            validation.status,
          jobId:
            validation.job
              ?.jobId || null
        },
        null,
        2
      )
    );

    if (
      validation.status !==
      'valid'
    ) {
      return {
        reply:
          validation.message,
        meta: {
          status:
            validation.status,
          jobId:
            validation.job
              ?.jobId || null
        }
      };
    }

    jobId =
      validation.job.jobId;

    const searchBrief =
      validation.job.query;

    const jobData =
      validation.job.toObject();

    progressEmitter.requestReceived(
      searchBrief
    );

    // ──────────────────────────────────────────────
    // LAYER 2: ICP BUILDER
    // ──────────────────────────────────────────────
    console.log(
      '[Layer2] Starting ICP Builder:',
      jobId
    );

    const icpResult =
      await IcpBuilder.build(
        jobData
      );

    logLayerResult(
      'Layer2',
      icpResult
    );

    if (
      !isLayerSuccess(
        icpResult
      )
    ) {
      await jobRepository.updateJobStatus(
        jobId,
        'failed'
      );

      progressEmitter.failed(
        icpResult.message
      );

      return {
        reply:
          icpResult.message,
        meta: {
          status:
            icpResult.status,
          jobId
        }
      };
    }

    const icp = icpResult.icp;

    progressEmitter.icpReady({
      industry:
        icp?.firmographics
          ?.industries
          ?.primary,
      locations:
        icp?.firmographics
          ?.locations
          ?.must_have
    });

    // ──────────────────────────────────────────────
    // LAYER 3: SEARCH PLANNER
    // ──────────────────────────────────────────────
    console.log(
      '[Layer3] Starting Search Planner:',
      jobId
    );

    progressEmitter.planStarted();

    const planResult =
      await SearchPlanner.plan({
        ...jobData,
        icp
      });

    logLayerResult(
      'Layer3',
      planResult
    );

    if (
      !isLayerSuccess(
        planResult
      )
    ) {
      await jobRepository.updateJobStatus(
        jobId,
        'failed'
      );

      progressEmitter.failed(
        planResult.message
      );

      return {
        reply:
          planResult.message,
        meta: {
          status:
            planResult.status,
          jobId
        }
      };
    }

    const queryCount =
      planResult.plan?.queries
        ?.length || 0;

    progressEmitter.planReady(
      queryCount
    );

    // ──────────────────────────────────────────────
    // LAYER 4: DISCOVERY ENGINE
    // ──────────────────────────────────────────────
    console.log(
      '[Layer4] Starting Discovery Engine:',
      jobId
    );

    progressEmitter.discoveryStarted(
      queryCount
    );

    const discoveryResult =
      await DiscoveryEngine.discover(
        {
          ...jobData,
          icp,
          searchPlan:
            planResult.plan
        },
        {
          searchJobRepository:
            jobRepository
        }
      );

    logLayerResult(
      'Layer4',
      discoveryResult
    );

    if (
      !isLayerSuccess(
        discoveryResult
      ) ||
      discoveryResult.code ===
        'NO_CANDIDATES_FOUND'
    ) {
      await jobRepository.updateJobStatus(
        jobId,
        'failed'
      );

      progressEmitter.failed(
        discoveryResult.message ||
          'No matching companies were found during discovery.'
      );

      return {
        reply:
          discoveryResult.message ||
          'No matching companies were found during discovery.',
        meta: {
          status:
            discoveryResult.status,
          code:
            discoveryResult.code,
          jobId
        }
      };
    }

    const candidateCount =
      discoveryResult.candidateCount ||
      discoveryResult.result
        ?.candidateCount ||
      0;

    progressEmitter.discoveryComplete(
      candidateCount
    );

    // ──────────────────────────────────────────────
    // LAYER 5: DEDUPLICATION ENGINE
    // ──────────────────────────────────────────────
    console.log(
      '[Layer5] Starting Deduplication Engine:',
      jobId
    );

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

    logLayerResult(
      'Layer5',
      deduplicationResult
    );

    if (
      !isLayerSuccess(
        deduplicationResult
      ) ||
      deduplicationResult.code ===
        'NO_CANDIDATES'
    ) {
      await jobRepository.updateJobStatus(
        jobId,
        'failed'
      );

      progressEmitter.failed(
        'No matching companies were found during discovery.'
      );

      return {
        reply:
          'No matching companies were found during discovery. Please try a broader search.',
        meta: {
          status:
            'no_candidates',
          code:
            'NO_CANDIDATES',
          jobId
        }
      };
    }

    const uniqueCount =
      deduplicationResult.uniqueCount ||
      deduplicationResult.result
        ?.uniqueCandidates ||
      candidateCount;

    const duplicateCount =
      deduplicationResult.duplicatesRemoved ||
      deduplicationResult.result
        ?.duplicatesRemoved ||
      0;

    progressEmitter.deduplicationComplete(
      uniqueCount,
      duplicateCount
    );

    // ──────────────────────────────────────────────
    // LAYER 6: ICP SCREENER
    // ──────────────────────────────────────────────
    console.log(
      '[Layer6] Starting ICP Screener:',
      jobId
    );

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

    logLayerResult(
      'Layer6',
      screeningResult
    );

    if (
      !isLayerSuccess(
        screeningResult
      ) ||
      screeningResult.code ===
        'NO_CANDIDATES'
    ) {
      await jobRepository.updateJobStatus(
        jobId,
        'failed'
      );

      progressEmitter.failed(
        'No companies passed ICP screening.'
      );

      return {
        reply:
          'No companies passed ICP screening. Please try a broader search.',
        meta: {
          status:
            'no_candidates',
          code:
            screeningResult.code,
          jobId
        }
      };
    }

    const reviewCount =
      screeningResult.reviewCount ||
      screeningResult.result
        ?.needsReview ||
      uniqueCount;

    const approvedCount =
      screeningResult.approvedCount ||
      screeningResult.result
        ?.approved ||
      0;

    const rejectedCount =
      screeningResult.rejectedCount ||
      screeningResult.result
        ?.rejected ||
      0;

    progressEmitter.screeningComplete(
      reviewCount,
      approvedCount,
      rejectedCount
    );

    // ──────────────────────────────────────────────
    // LAYER 7: DEEP RESEARCHER
    // ──────────────────────────────────────────────
    console.log(
      '[Layer7] Starting Deep Researcher:',
      jobId
    );

    progressEmitter.researchStarted(
      reviewCount
    );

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
            jobRepository,
          searchHistoryRepository:
            jobRepository
        }
      );

    logLayerResult(
      'Layer7',
      researchResult
    );

    if (
      !isLayerSuccess(
        researchResult
      )
    ) {
      await jobRepository.updateJobStatus(
        jobId,
        'failed'
      );

      progressEmitter.failed(
        researchResult.message ||
          'Deep research failed.'
      );

      return {
        reply:
          researchResult.message ||
          'Deep research failed.',
        meta: {
          status:
            researchResult.status,
          jobId
        }
      };
    }

    const completedCount =
      researchResult.completedCount ||
      researchResult.result
        ?.completed ||
      0;

    const partialCount =
      researchResult.partialCount ||
      researchResult.result
        ?.partial ||
      0;

    progressEmitter.researchComplete(
      completedCount,
      partialCount
    );

    // ──────────────────────────────────────────────
    // LAYER 8: PROFILE BUILDER
    // ──────────────────────────────────────────────
    console.log(
      '[Layer8] Starting Profile Builder:',
      jobId
    );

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

    logLayerResult(
      'Layer8',
      profileBuilderResult
    );

    if (
      !isLayerSuccess(
        profileBuilderResult
      )
    ) {
      await jobRepository.updateJobStatus(
        jobId,
        'failed'
      );

      progressEmitter.failed(
        profileBuilderResult.message ||
          'Profile building failed.'
      );

      return {
        reply:
          profileBuilderResult.message ||
          'Profile building failed.',
        meta: {
          status:
            profileBuilderResult
              .status,
          jobId
        }
      };
    }

    const profileCount =
      profileBuilderResult.profileCount ||
      profileBuilderResult.result
        ?.company_profiles
        ?.length ||
      0;

    progressEmitter.profilesCreated(
      profileCount
    );

    // ──────────────────────────────────────────────
    // LAYER 9: VALIDATION & SCORING
    // ──────────────────────────────────────────────
    console.log(
      '[Layer9] Starting Validation & Scoring:',
      jobId
    );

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

    logLayerResult(
      'Layer9',
      validationResult
    );

    if (
      !isLayerSuccess(
        validationResult
      )
    ) {
      await jobRepository.updateJobStatus(
        jobId,
        'failed'
      );

      progressEmitter.failed(
        validationResult.message ||
          'Validation and scoring failed.'
      );

      return {
        reply:
          validationResult.message ||
          'Validation and scoring failed.',
        meta: {
          status:
            validationResult
              .status,
          jobId
        }
      };
    }

    const approvedCompanies =
      validationResult.approvedCount ||
      validationResult.result
        ?.validation_summary
        ?.approved ||
      0;

    const reviewCompanies =
      validationResult.reviewCount ||
      validationResult.result
        ?.validation_summary
        ?.needs_review ||
      0;

    progressEmitter.validationComplete(
      approvedCompanies,
      reviewCompanies
    );

    // ──────────────────────────────────────────────
    // LAYER 10: DELIVERY ENGINE
    // ──────────────────────────────────────────────
    console.log(
      '[Layer10] Starting Delivery Engine:',
      jobId
    );

    const jobAfterValidation =
      await getJob(jobId);

    const finalCompanyCount =
      jobAfterValidation
        ?.validationResult
        ?.final_companies
        ?.length || 0;

    progressEmitter.deliveryStarted(
      finalCompanyCount
    );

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

    logLayerResult(
      'Layer10',
      deliveryResult
    );

    if (
      !isLayerSuccess(
        deliveryResult
      )
    ) {
      await jobRepository.updateJobStatus(
        jobId,
        'failed'
      );

      progressEmitter.failed(
        deliveryResult.message ||
          'Result delivery failed.'
      );

      return {
        reply:
          deliveryResult.message ||
          'Result delivery failed.',
        meta: {
          status:
            deliveryResult.status,
          jobId
        }
      };
    }

    await jobRepository.updateJobStatus(
      jobId,
      'completed'
    );

    console.log(
      '[Pipeline] Completed:',
      jobId
    );

    const deliveredCompanies =
      deliveryResult.result
        ?.companies || [];

    progressEmitter.deliveryComplete(
      deliveredCompanies.length,
      deliveredCompanies
    );

    const {
      companiesDelivered,
      companiesRequested,
      deliveryStatus,
      leadId
    } = deliveryResult;

    const reply =
      deliveryStatus ===
      'completed'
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

    progressEmitter.failed(
      'Something went wrong while processing your company search.'
    );

    if (jobId) {
      try {
        await jobRepository.updateJobStatus(
          jobId,
          'failed'
        );
      } catch (
        updateError
      ) {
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
        error:
          error.message
      }
    };
  }
}

module.exports = {
  generateFreeResponse
};
