// Free.js
// ✅ v12 Orchestrator — Intelligence Pipeline with Adaptive Discovery + 21/24 Repair Loop.
// Layers: Validate → ICP → Plan(10q) → Discover(10cr) → AdaptiveDiscover → SmokeTest(0cr)
//         → CoreProfile(≤60cr) → ContactRescue(≤30cr) → ContractProfiles(+Repair)
//         → Validation+Backfill → Delivery. Hard ceiling: 100 credits.

'use strict';

const RequestValidator = require('./RequestValidator');
const IcpBuilder = require('./IcpBuilder');
const SearchPlanner = require('./SearchPlanner');
const DiscoveryEngine = require('./DiscoveryEngine');
const AdaptiveDiscovery = require('./AdaptiveDiscovery');
const SmokeTest = require('./SmokeTest');
const DeepResearcher = require('./DeepResearcher');
const ContactRescue = require('./ContactRescue');
const ProfileBuilder = require('./ProfileBuilder');
const ValidationScoringEngine = require('./ValidationScoringEngine');
const DeliveryEngine = require('./DeliveryEngine');
const ProgressEmitter = require('./ProgressEmitter');
const SearchBudget = require('./SearchBudget');

const SearchJob = require('./SearchJob');
const Lead = require('./Lead');
const BudgetGuard = require('./BudgetGuard');
const SearchHistory = require('./SearchHistory');

const MAX_SEARCH_CREDITS = 100;

const budgetGuard = new BudgetGuard(50);

const quotaService = {
  reserveSearch: async (userId) => budgetGuard.reserveSearch(userId),
  rollbackSearch: async (userId, amount) => budgetGuard.rollbackSearch(userId, amount),
  confirmUsage: async (userId, amount) => budgetGuard.confirmUsage(userId, amount)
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
          pipelineVersion: job.pipelineVersion || 'v2',
          schemaVersion: job.schemaVersion || 'v2',
          createdAt: job.createdAt,
          updatedAt: new Date()
        }
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ),

  updateJobStatus: async (jobId, status) => {
    const updatedJob = await SearchJob.findOneAndUpdate(
      { jobId },
      { $set: { status, updatedAt: new Date() } },
      { new: true, writeConcern: { w: 'majority' } }
    );
    if (!updatedJob) {
      throw new Error(`Could not save status "${status}": SearchJob ${jobId} was not found.`);
    }
    console.log('[SearchJob] Status saved:', { jobId, status });
    return updatedJob;
  },

  updateDiscoveryResult: async (jobId, data) =>
    await SearchJob.findOneAndUpdate(
      { jobId },
      { $set: { ...data, updatedAt: new Date() } },
      { new: true }
    ),

  updateSmokeTestResult: async (jobId, data) =>
    await SearchJob.findOneAndUpdate(
      { jobId },
      { $set: { ...data, updatedAt: new Date() } },
      { new: true }
    ),

  updateResearchResult: async (jobId, data) =>
    await SearchJob.findOneAndUpdate(
      { jobId },
      { $set: { ...data, updatedAt: new Date() } },
      { new: true }
    ),

  updateContactRescueResult: async (jobId, data) =>
    await SearchJob.findOneAndUpdate(
      { jobId },
      { $set: { ...data, updatedAt: new Date() } },
      { new: true }
    ),

  updateProfileBuilderResult: async (jobId, data) =>
    await SearchJob.findOneAndUpdate(
      { jobId },
      { $set: { ...data, updatedAt: new Date() } },
      { new: true }
    ),

  updateValidationResult: async (jobId, data) =>
    await SearchJob.findOneAndUpdate(
      { jobId },
      { $set: { ...data, updatedAt: new Date() } },
      { new: true }
    ),

  // Legacy slots kept so old admin queries never break.
  updateDeduplicationResult: async (jobId, data) =>
    await SearchJob.findOneAndUpdate(
      { jobId },
      { $set: { ...data, updatedAt: new Date() } },
      { new: true }
    ),

  updateScreeningResult: async (jobId, data) =>
    await SearchJob.findOneAndUpdate(
      { jobId },
      { $set: { ...data, updatedAt: new Date() } },
      { new: true }
    ),

  updateContactEnrichmentResult: async (jobId, data) =>
    await SearchJob.findOneAndUpdate(
      { jobId },
      { $set: { ...data, updatedAt: new Date() } },
      { new: true }
    )
};

const leadRepository = {
  upsertLead: async (leadData) =>
    await Lead.findOneAndUpdate(
      { jobId: leadData.jobId },
      leadData,
      { new: true, upsert: true, setDefaultsOnInsert: true }
    )
};

async function getJob(jobId) {
  const job = await SearchJob.findOne({ jobId });
  if (!job) throw new Error(`Job ${jobId} could not be loaded.`);
  return job.toObject();
}

function isLayerSuccess(result) {
  return [
    'ready', 'complete', 'completed',
    'discovery_complete', 'smoke_test_complete',
    'research_complete', 'rescue_complete',
    'profile_building_complete', 'validation_complete',
    'delivery_complete'
  ].includes(result?.status);
}

async function generateFreeResponse(
  message, history, userProfile, onProgress,
  options = {}, onStage = () => {}, userId = null, query = null
) {
  let jobId = null;
  let budget = null;
  const progressEmitter = new ProgressEmitter(onProgress);

  // Persists the ledger even on failure — you can always audit spend.
  const persistBudget = async () => {
    if (jobId && budget) {
      try {
        await SearchJob.updateOne(
          { jobId },
          { $set: { searchBudget: budget.toJSON(), updatedAt: new Date() } }
        );
      } catch (err) {
        console.error('[Orchestrator] Budget persist failed:', err.message);
      }
    }
  };

  try {
    // ── LAYER 1: REQUEST VALIDATION ──
    const validation = await RequestValidator.validate(
      message || query,
      { id: userId, planId: 'free' },
      { quotaService, jobRepository }
    );

    jobId = validation.job?.jobId || null;

    if (validation.status !== 'valid') {
      return {
        reply: validation.message,
        meta: { status: validation.status, jobId }
      };
    }

    const searchBrief = validation.job.query;
    const jobData = validation.job.toObject();

    // ✅ Instantiate the hard 100-credit ledger for this request.
    budget = new SearchBudget(jobId, MAX_SEARCH_CREDITS);

    progressEmitter.requestReceived(searchBrief);

    try {
      await SearchHistory.findOneAndUpdate(
        { userId: jobData.userId, raw_brief: searchBrief.trim().slice(0, 500) },
        { $set: { createdAt: new Date() } },
        { upsert: true, setDefaultsOnInsert: true }
      );
    } catch (histErr) {
      console.warn('[History] Non-blocking save failed:', histErr.message);
    }

    // ── LAYER 2: ICP BUILDER ──
    const icpResult = await IcpBuilder.build(jobData);
    if (!isLayerSuccess(icpResult)) {
      await jobRepository.updateJobStatus(jobId, 'failed');
      progressEmitter.failed(icpResult.message);
      return { reply: icpResult.message, meta: { status: icpResult.status, jobId } };
    }
    const icp = icpResult.icp;
    progressEmitter.icpReady();

    // ── LAYER 3: SEARCH PLANNER (10 queries) ──
    const planResult = await SearchPlanner.plan({ ...jobData, icp });
    if (!isLayerSuccess(planResult)) {
      const isLocationRequired = planResult.code === 'CITY_REQUIRED' || planResult.code === 'LOCATION_REQUIRED';
      await jobRepository.updateJobStatus(jobId, 'failed');
      progressEmitter.failed(planResult.message);
      return {
        reply: planResult.message || 'We could not prepare the search plan.',
        meta: { status: isLocationRequired ? 'needs_location' : planResult.status, code: planResult.code, jobId }
      };
    }
    progressEmitter.planReady(planResult.plan?.queries?.length || 10);

    // ── LAYER 4: DISCOVERY (10 credits) ──
    const discoveryResult = await DiscoveryEngine.discover(
      { ...jobData, icp, searchPlan: planResult.plan },
      { searchJobRepository: jobRepository, budget }
    );

    if (!isLayerSuccess(discoveryResult) || discoveryResult.code === 'NO_CANDIDATES_FOUND') {
      await persistBudget();
      await jobRepository.updateJobStatus(jobId, 'failed');
      progressEmitter.failed('No matching companies were found during discovery.');
      return {
        reply: 'No matching companies were found. Please try a broader search.',
        meta: { status: 'no_candidates', code: discoveryResult.code, jobId }
      };
    }
    progressEmitter.discoveryComplete(discoveryResult.candidateCount || 0);

    // ── ✅ LAYER 3.5: ADAPTIVE DISCOVERY (NEW) ──
    // If fewer than 15 candidates, automatically broaden the search.
    const jobAfterDiscovery = await getJob(jobId);
    try {
      const adaptiveResult = await AdaptiveDiscovery.run(jobAfterDiscovery, {
        searchJobRepository: jobRepository,
        budget
      });
      if (adaptiveResult.adapted) {
        console.log('[Pipeline] Adaptive discovery added candidates:', adaptiveResult.newCandidatesAdded);
      }
    } catch (adaptiveErr) {
      // Adaptive discovery is additive — never fatal
      console.warn('[Pipeline] Adaptive discovery failed, continuing:', adaptiveErr.message);
    }

    // ── LAYER 5: SMOKE TEST (0 credits) ──
    const jobAfterAdaptive = await getJob(jobId);
    const smokeResult = await SmokeTest.run(jobAfterAdaptive, {
      searchJobRepository: jobRepository
    });

    if (!isLayerSuccess(smokeResult) || smokeResult.shortlistedCount === 0) {
      await persistBudget();
      await jobRepository.updateJobStatus(jobId, 'failed');
      progressEmitter.failed('No live company websites passed verification.');
      return {
        reply: 'No live company websites were found. Please try a broader search.',
        meta: { status: 'no_candidates', code: 'SMOKE_TEST_EMPTY', jobId }
      };
    }

    // ── LAYER 6: CORE PROFILING (≤60 credits) ──
    const jobAfterSmoke = await getJob(jobId);
    const researchResult = await DeepResearcher.research(
      { ...jobAfterSmoke, icp },
      { searchJobRepository: jobRepository, budget }
    );

    if (!isLayerSuccess(researchResult)) {
      await persistBudget();
      await jobRepository.updateJobStatus(jobId, 'failed');
      progressEmitter.failed(researchResult.message || 'Deep research failed.');
      return {
        reply: researchResult.message || 'Deep research failed.',
        meta: { status: researchResult.status, jobId }
      };
    }
    progressEmitter.researchComplete(researchResult.completedCount || 0, 0);

    // ── LAYER 7: CONTACT & DECISION-MAKER RESCUE (≤30 credits) ──
    const jobAfterResearch = await getJob(jobId);
    try {
      await ContactRescue.rescue(
        { ...jobAfterResearch, icp },
        { searchJobRepository: jobRepository, budget }
      );
    } catch (rescueError) {
      // Rescue is additive — never fatal
      console.error('[Layer7] Contact rescue failed, continuing:', rescueError.message);
    }

    // ── LAYER 8: CONTRACT PROFILE ASSEMBLY + REPAIR LOOP (0 credits + repair budget) ──
    const jobAfterRescue = await getJob(jobId);
    const profileResult = await ProfileBuilder.buildProfiles(
      { ...jobAfterRescue, icp },
      { searchJobRepository: jobRepository, budget }  // ✅ budget passed for repair loop
    );

    if (!isLayerSuccess(profileResult)) {
      await persistBudget();
      await jobRepository.updateJobStatus(jobId, 'failed');
      progressEmitter.failed(profileResult.message || 'Profile building failed.');
      return {
        reply: profileResult.message || 'Profile building failed.',
        meta: { status: profileResult.status, jobId }
      };
    }

    // ── LAYER 9: VALIDATION + BACKFILL (≤ reserve slack) ──
    const jobAfterProfiles = await getJob(jobId);
    const validationResult = await ValidationScoringEngine.validate(
      { ...jobAfterProfiles, icp, userId, requestedCompanyCount: 10 },
      { searchJobRepository: jobRepository, budget }
    );

    if (!isLayerSuccess(validationResult)) {
      await persistBudget();
      await jobRepository.updateJobStatus(jobId, 'failed');
      progressEmitter.failed(validationResult.message || 'Validation failed.');
      return {
        reply: validationResult.message || 'Validation failed.',
        meta: { status: validationResult.status, jobId }
      };
    }

    // ── LAYER 10: DELIVERY ──
    const jobAfterValidation = await getJob(jobId);
    const deliveryResult = await DeliveryEngine.deliver(
      {
        ...jobAfterValidation,
        icp, userId,
        query: searchBrief,
        requestedCompanyCount: 10,
        searchCreditsUsed: budget.spent
      },
      { leadRepository }
    );

    if (!isLayerSuccess(deliveryResult)) {
      await persistBudget();
      await jobRepository.updateJobStatus(jobId, 'failed');
      progressEmitter.failed(deliveryResult.message || 'Result delivery failed.');
      return {
        reply: deliveryResult.message || 'Result delivery failed.',
        meta: { status: deliveryResult.status, jobId }
      };
    }

    await persistBudget();
    await jobRepository.updateJobStatus(jobId, 'completed');

    console.log('[Pipeline] Completed:', jobId, {
      creditsSpent: budget.spent,
      creditsMax: MAX_SEARCH_CREDITS,
      delivered: deliveryResult.companiesDelivered
    });

    const deliveredCompanies = deliveryResult.result?.companies || [];
    progressEmitter.deliveryComplete(deliveredCompanies.length, deliveredCompanies);

    const { companiesDelivered, companiesRequested, deliveryStatus, leadId } = deliveryResult;

    const reply = deliveryStatus === 'completed'
      ? `✅ Search complete. Delivered ${companiesDelivered} verified companies (${budget.spent}/${MAX_SEARCH_CREDITS} search credits used).`
      : `✅ Search complete. Delivered ${companiesDelivered} of ${companiesRequested} requested companies that met the quality standard (${budget.spent}/${MAX_SEARCH_CREDITS} credits used).`;

    return {
      reply,
      meta: {
        status: 'completed',
        jobId, leadId, deliveryStatus,
        companiesDelivered, companiesRequested,
        searchCreditsUsed: budget.spent,
        nextStep: 'View saved companies or download CSV.'
      }
    };
  } catch (error) {
    console.error('[Orchestrator] Pipeline failed:', {
      jobId, message: error?.message, stack: error?.stack
    });

    await persistBudget();

    let failureSaved = false;
    if (jobId) {
      try {
        await jobRepository.updateJobStatus(jobId, 'failed');
        failureSaved = true;
      } catch (updateError) {
        console.error('[Orchestrator] CRITICAL: failure persist failed:', updateError?.message);
      }
    }

    try {
      progressEmitter.failed('Something went wrong while processing your company search.');
    } catch {}

    return {
      reply: 'Something went wrong while processing your company search. Please try again.',
      meta: {
        status: 'failed', jobId, failureSaved,
        searchCreditsUsed: budget?.spent || 0,
        error: error?.message || 'Unknown pipeline error'
      }
    };
  }
}

module.exports = { generateFreeResponse };
