// Free.js
// v4.2 Orchestrator — Credit-Capped Pipeline.
// Reads req.creditBudget to limit discovery target.
// Layers: Validate → ICP → Plan → Discover(capped) → Adaptive → SmokeTest
//         → DeepResearch(funnel) → ContactRescue → GrowthSignalHunter
//         → ProfileBuild(+Repair) → Validation+Backfill → Deliver
'use strict';

const RequestValidator = require('./RequestValidator');
const IcpBuilder = require('./IcpBuilder');
const SearchPlanner = require('./SearchPlanner');
const DiscoveryEngine = require('./DiscoveryEngine');
const AdaptiveDiscovery = require('./AdaptiveDiscovery');
const SmokeTest = require('./SmokeTest');
const DeepResearcher = require('./DeepResearcher');
const ContactRescue = require('./ContactRescue');
const GrowthSignalHunter = require('./GrowthSignalHunter');
const ProfileBuilder = require('./ProfileBuilder');
const FieldRepairLoop = require('./FieldRepairLoop');
const ValidationScoringEngine = require('./ValidationScoringEngine');
const DeliveryEngine = require('./DeliveryEngine');
const ProgressEmitter = require('./ProgressEmitter');
const SearchBudget = require('./SearchBudget');

const SearchJob = require('./SearchJob');
const Lead = require('./Lead');
const BudgetGuard = require('./BudgetGuard');
const SearchHistory = require('./SearchHistory');
const runQueue = require('./runQueue');

const MAX_SEARCH_CREDITS = 280; // Internal API cost ceiling per search run
const DEFAULT_TARGET = 10;      // Fallback if no budget passed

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
      { $set: { jobId: job.jobId, userId: job.userId, query: job.query, planId: job.planId, status: job.status, pipelineVersion: 'v4.2', schemaVersion: 'v4', createdAt: job.createdAt, updatedAt: new Date() } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ),
  updateJobStatus: async (jobId, status) => {
    const updatedJob = await SearchJob.findOneAndUpdate(
      { jobId }, { $set: { status, updatedAt: new Date() } },
      { new: true, writeConcern: { w: 'majority' } }
    );
    if (!updatedJob) throw new Error(`Could not save status "${status}": SearchJob ${jobId} was not found.`);
    console.log('[SearchJob] Status saved:', { jobId, status });
    return updatedJob;
  },
  updateDiscoveryResult: async (jobId, data) => await SearchJob.findOneAndUpdate({ jobId }, { $set: { ...data, updatedAt: new Date() } }, { new: true }),
  updateSmokeTestResult: async (jobId, data) => await SearchJob.findOneAndUpdate({ jobId }, { $set: { ...data, updatedAt: new Date() } }, { new: true }),
  updateResearchResult: async (jobId, data) => await SearchJob.findOneAndUpdate({ jobId }, { $set: { ...data, updatedAt: new Date() } }, { new: true }),
  updateContactRescueResult: async (jobId, data) => await SearchJob.findOneAndUpdate({ jobId }, { $set: { ...data, updatedAt: new Date() } }, { new: true }),
  updateProfileBuilderResult: async (jobId, data) => await SearchJob.findOneAndUpdate({ jobId }, { $set: { ...data, updatedAt: new Date() } }, { new: true }),
  updateValidationResult: async (jobId, data) => await SearchJob.findOneAndUpdate({ jobId }, { $set: { ...data, updatedAt: new Date() } }, { new: true }),
  updateDeduplicationResult: async (jobId, data) => await SearchJob.findOneAndUpdate({ jobId }, { $set: { ...data, updatedAt: new Date() } }, { new: true }),
  updateScreeningResult: async (jobId, data) => await SearchJob.findOneAndUpdate({ jobId }, { $set: { ...data, updatedAt: new Date() } }, { new: true }),
  updateContactEnrichmentResult: async (jobId, data) => await SearchJob.findOneAndUpdate({ jobId }, { $set: { ...data, updatedAt: new Date() } }, { new: true })
};

const leadRepository = {
  upsertLead: async (leadData) => await Lead.findOneAndUpdate({ jobId: leadData.jobId }, leadData, { new: true, upsert: true, setDefaultsOnInsert: true })
};

async function getJob(jobId) {
  const job = await SearchJob.findOne({ jobId });
  if (!job) throw new Error(`Job ${jobId} could not be loaded.`);
  return job.toObject();
}

function isLayerSuccess(result) {
  return ['ready', 'complete', 'completed', 'discovery_complete', 'smoke_test_complete', 'research_complete', 'rescue_complete', 'profile_building_complete', 'validation_complete', 'delivery_complete'].includes(result?.status);
}

async function generateFreeResponse(message, history, userProfile, onProgress, options = {}, onStage = () => {}, userId = null, query = null, creditBudget = null) {
  let jobId = null;
  let budget = null;
  const progressEmitter = new ProgressEmitter(onProgress);

  // ── DETERMINE TARGET COUNT FROM CREDIT BUDGET ──
  // If creditBudget is provided (from searchLimits.js), use it.
  // Otherwise fallback to default 10 (for internal/test calls).
  const targetCompanies = creditBudget != null ? creditBudget : DEFAULT_TARGET;
  
  // Safety: Never exceed hard cap of 10 in a single run
  const effectiveTarget = Math.min(targetCompanies, 10);

  if (effectiveTarget <= 0) {
     return { reply: 'Insufficient credits to start a search.', meta: { status: 'blocked', jobId: null } };
  }

  // ── RUN QUEUE: over-capacity runs wait politely instead of crashing ──
  const queueSlot = await runQueue.acquire((position) => {
    try { progressEmitter.stage('queued', `Your run is #${position} in line — starting shortly`); } catch (_) {}
  });

  const persistBudget = async () => {
    if (jobId && budget) {
      try { await SearchJob.updateOne({ jobId }, { $set: { searchBudget: budget.toJSON(), updatedAt: new Date() } }); }
      catch (err) { console.error('[Orchestrator] Budget persist failed:', err.message); }
    }
  };

  try {
    // ── LAYER 1: REQUEST VALIDATION ──
    const validation = await RequestValidator.validate(message || query, { id: userId, planId: 'free' }, {
      quotaService,
      jobRepository,
      templateSnapshot: options?.templateSnapshot || null
    });
    jobId = validation.job?.jobId || null;
    if (validation.status !== 'valid') return { reply: validation.message, meta: { status: validation.status, jobId } };
    if (jobId) progressEmitter.jobStarted(jobId);

    const searchBrief = validation.job.query;
    const jobData = validation.job.toObject();
    budget = new SearchBudget(jobId, MAX_SEARCH_CREDITS);
    progressEmitter.requestReceived(searchBrief);

    try { await SearchHistory.findOneAndUpdate({ userId: jobData.userId, raw_brief: searchBrief.trim().slice(0, 500) }, { $set: { createdAt: new Date() } }, { upsert: true, setDefaultsOnInsert: true }); }
    catch (histErr) { console.warn('[History] Non-blocking save failed:', histErr.message); }

    // ── LAYER 2: ICP BUILDER OR TRUSTED UNLOCKED TEMPLATE ──
    // templateSnapshot is injected by searchController only after it verifies
    // the authenticated user's unlock. RequestValidator has schema-validated it.
    const icpResult = jobData.templateId && jobData.icp
      ? { status: 'ready', icp: jobData.icp }
      : await IcpBuilder.build(jobData);
    if (!isLayerSuccess(icpResult)) { await jobRepository.updateJobStatus(jobId, 'failed'); progressEmitter.failed(icpResult.message); return { reply: icpResult.message, meta: { status: icpResult.status, jobId } }; }
    const icp = icpResult.icp;
    progressEmitter.icpReady();

    // ── LAYER 3: SEARCH PLANNER ──
    const planResult = await SearchPlanner.plan({ ...jobData, icp });
    if (!isLayerSuccess(planResult)) { await jobRepository.updateJobStatus(jobId, 'failed'); progressEmitter.failed(planResult.message); return { reply: planResult.message || 'Search plan failed.', meta: { status: planResult.status, code: planResult.code, jobId } }; }
    progressEmitter.planReady(planResult.plan?.queries?.length || 10);

    // ── LAYER 4: DISCOVERY (CAPPED BY CREDIT BUDGET) ──
    // Pass effectiveTarget to DiscoveryEngine so it stops looking after finding enough candidates
    const discoveryResult = await DiscoveryEngine.discover(
      { ...jobData, icp, searchPlan: planResult.plan }, 
      { searchJobRepository: jobRepository, budget, targetCount: effectiveTarget, progressEmitter }
    );
    
    if (!isLayerSuccess(discoveryResult) || discoveryResult.code === 'NO_CANDIDATES_FOUND') { 
      await persistBudget(); 
      await jobRepository.updateJobStatus(jobId, 'failed'); 
      progressEmitter.failed('No candidates found.'); 
      return { reply: 'No matching companies found. Try a broader search.', meta: { status: 'no_candidates', jobId } }; 
    }
    progressEmitter.discoveryComplete(discoveryResult.candidateCount || 0);

    // ── LAYER 4.5: ADAPTIVE DISCOVERY ──
    // Only run adaptive if we haven't hit the target yet AND have budget left
    const jobAfterDiscovery = await getJob(jobId);
    const poolArr = jobAfterDiscovery.discoveryResult?.candidate_pool?.candidates || [];
    const currentCandidates = jobAfterDiscovery.discoveryResult?.candidateCount || poolArr.length || 0;
    // Smart yield: size the pool from funnel math (~6 candidates per delivered lead).
    const poolNeeded = Math.min(90, Math.max(40, effectiveTarget * 6));

    if (poolArr.length < poolNeeded) {
      try {
        const adaptiveResult = await AdaptiveDiscovery.run(jobAfterDiscovery, { searchJobRepository: jobRepository, budget, targetCount: effectiveTarget, progressEmitter, targetPool: poolNeeded });
        if (adaptiveResult.adapted) console.log('[Pipeline] Adaptive discovery added:', adaptiveResult.newCandidatesAdded);
      } catch (err) { console.warn('[Pipeline] Adaptive discovery failed, continuing:', err.message); }
    }

    // ── LAYER 5: SMOKE TEST ──
    const jobAfterAdaptive = await getJob(jobId);
    const smokeResult = await SmokeTest.run(jobAfterAdaptive, { searchJobRepository: jobRepository });
    if (!isLayerSuccess(smokeResult) || smokeResult.shortlistedCount === 0) { 
      await persistBudget(); 
      await jobRepository.updateJobStatus(jobId, 'failed'); 
      progressEmitter.failed('No live sites passed verification.'); 
      return { reply: 'No live company websites found.', meta: { status: 'no_candidates', jobId } }; 
    }

    // ── LAYER 6: CORE PROFILING ──
    const jobAfterSmoke = await getJob(jobId);
    // DeepResearcher processes shortlisted candidates. 
    // Note: We don't cap DeepResearcher directly here because SmokeTest already filtered down to viable sites.
    // But we ensure ProfileBuilder/Validation respects the final delivery count.
    const researchResult = await DeepResearcher.research({ ...jobAfterSmoke, icp }, { searchJobRepository: jobRepository, budget, progressEmitter });
    if (!isLayerSuccess(researchResult)) { await persistBudget(); await jobRepository.updateJobStatus(jobId, 'failed'); progressEmitter.failed('Deep research failed.'); return { reply: 'Deep research failed.', meta: { status: researchResult.status, jobId } }; }
    progressEmitter.researchComplete(researchResult.completedCount || 0, 0);

    // ── LAYER 7: CONTACT RESCUE ──
    const jobAfterResearch = await getJob(jobId);
    try { await ContactRescue.rescue({ ...jobAfterResearch, icp }, { searchJobRepository: jobRepository, budget, progressEmitter }); }
    catch (err) { console.error('[Layer7] Contact rescue failed, continuing:', err.message); }

    // ── LAYER 8: PROFILE BUILD + GROWTH SIGNAL + REPAIR ──
    const jobAfterRescue = await getJob(jobId);
    const profileResult = await ProfileBuilder.buildProfiles({ ...jobAfterRescue, icp }, { searchJobRepository: jobRepository, budget, progressEmitter });
    if (!isLayerSuccess(profileResult)) { await persistBudget(); await jobRepository.updateJobStatus(jobId, 'failed'); progressEmitter.failed('Profile building failed.'); return { reply: 'Profile building failed.', meta: { status: profileResult.status, jobId } }; }

    // ── LAYER 9: ZERO-TOLERANCE VALIDATION + BACKFILL ──
    const jobAfterProfiles = await getJob(jobId);
    // Pass effectiveTarget to Validation so it knows exactly how many to aim for
    const validationResult = await ValidationScoringEngine.validate(
      { ...jobAfterProfiles, icp, userId, requestedCompanyCount: effectiveTarget }, 
      { searchJobRepository: jobRepository, budget, progressEmitter }
    );
    if (!isLayerSuccess(validationResult)) { await persistBudget(); await jobRepository.updateJobStatus(jobId, 'failed'); progressEmitter.failed('Validation failed.'); return { reply: 'Validation failed.', meta: { status: validationResult.status, jobId } }; }

    // ── LAYER 9.5: SMART YIELD — TOP-UP WAVES ──
    // If honest validation landed short of target, widen the REAL net (more genuine
    // candidates, never a lowered bar) and re-run the funnel for the shortfall only.
    let lastValidation = validationResult;
    for (let wave = 1; wave <= 2 && (lastValidation.finalDeliveryCount || 0) < effectiveTarget; wave++) {
      if (!budget.canAfford(12)) { console.warn('[Wave] Budget guard — skipping top-up'); break; }
      const shortBy = effectiveTarget - (lastValidation.finalDeliveryCount || 0);
      progressEmitter.stage('searching', '🌊 Wave ' + (wave + 1) + ' — widening the search to secure ' + shortBy + ' more verified ' + (shortBy === 1 ? 'company' : 'companies') + '…');
      try {
        await AdaptiveDiscovery.run(await getJob(jobId), { searchJobRepository: jobRepository, budget, targetCount: effectiveTarget, progressEmitter, targetPool: 90, force: true, widen: true });
        await SmokeTest.run(await getJob(jobId), { searchJobRepository: jobRepository });
        await DeepResearcher.research({ ...(await getJob(jobId)), icp }, { searchJobRepository: jobRepository, budget, progressEmitter });
        try { await ContactRescue.rescue({ ...(await getJob(jobId)), icp }, { searchJobRepository: jobRepository, budget, progressEmitter }); }
        catch (rerr) { console.warn('[Wave] Contact rescue skipped:', rerr.message); }
        await ProfileBuilder.buildProfiles({ ...(await getJob(jobId)), icp }, { searchJobRepository: jobRepository, budget, progressEmitter });
        lastValidation = await ValidationScoringEngine.validate(
          { ...(await getJob(jobId)), icp, userId, requestedCompanyCount: effectiveTarget },
          { searchJobRepository: jobRepository, budget, progressEmitter }
        );
        console.log('[Wave] Top-up result:', { wave, delivered: lastValidation.finalDeliveryCount, target: effectiveTarget });
      } catch (err) {
        console.warn('[Wave] Top-up failed, continuing with what we have:', err.message);
        break;
      }
    }

    // ── LAYER 10: DELIVERY ──
    const jobAfterValidation = await getJob(jobId);
    const deliveryResult = await DeliveryEngine.deliver(
      { ...jobAfterValidation, icp, userId, query: searchBrief, requestedCompanyCount: effectiveTarget, searchCreditsUsed: budget.spent }, 
      { leadRepository }
    );
    if (!isLayerSuccess(deliveryResult)) { await persistBudget(); await jobRepository.updateJobStatus(jobId, 'failed'); progressEmitter.failed('Delivery failed.'); return { reply: 'Delivery failed.', meta: { status: deliveryResult.status, jobId } }; }

    await persistBudget();
    await jobRepository.updateJobStatus(jobId, 'completed');

    console.log('[Pipeline] Completed:', jobId, { 
      apiCreditsSpent: budget.spent, 
      apiCreditsMax: MAX_SEARCH_CREDITS, 
      userCreditsTarget: effectiveTarget,
      delivered: deliveryResult.companiesDelivered 
    });

    const deliveredCompanies = deliveryResult.result?.companies || [];
    progressEmitter.deliveryComplete(deliveredCompanies.length, deliveredCompanies);

    const { companiesDelivered, companiesRequested, deliveryStatus, leadId } = deliveryResult;
    const reply = deliveryStatus === 'completed'
      ? `✅ Search complete. Delivered ${companiesDelivered} verified companies.`
      : `✅ Search complete. Delivered ${companiesDelivered} of ${companiesRequested} companies meeting quality standard.`;

    return { 
      reply, 
      meta: { 
        status: 'completed', 
        jobId, 
        leadId, 
        deliveryStatus, 
        companiesDelivered, 
        companiesRequested, 
        searchCreditsUsed: budget.spent, 
        nextStep: 'View saved companies or download CSV.' 
      } 
    };

  } catch (error) {
    console.error('[Orchestrator] Pipeline failed:', { jobId, message: error?.message, stack: error?.stack });
    await persistBudget();
    let failureSaved = false;
    if (jobId) { try { await jobRepository.updateJobStatus(jobId, 'failed'); failureSaved = true; } catch (e) { console.error('[Orchestrator] CRITICAL: failure persist failed:', e?.message); } }
    try { progressEmitter.failed('Something went wrong while processing your search.'); } catch {}
    return { reply: 'Something went wrong. Please try again.', meta: { status: 'failed', jobId, failureSaved, searchCreditsUsed: budget?.spent || 0, error: error?.message || 'Unknown error' } };
  } finally {
    queueSlot.release();
  }
}

module.exports = { generateFreeResponse };
