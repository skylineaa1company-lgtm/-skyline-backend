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
const EvidenceStore = require('./EvidenceStore');
const LeadGenPolicy = require('./LeadGenPolicy');

const SearchJob = require('./SearchJob');
const Lead = require('./Lead');
const BudgetGuard = require('./BudgetGuard');
const SearchHistory = require('./SearchHistory');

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
  let evidenceStore = null;
  const aiUsage = LeadGenPolicy.createAiUsageTracker();
  const policy = LeadGenPolicy.planFor(creditBudget != null ? creditBudget : DEFAULT_TARGET);
  const aiClient = options?.aiClient || null;
  const progressEmitter = new ProgressEmitter(onProgress);

  // ── DETERMINE TARGET COUNT FROM CREDIT BUDGET ──
  // If creditBudget is provided (from searchLimits.js), use it.
  // Otherwise fallback to default 10 (for internal/test calls).
  const targetCompanies = creditBudget != null ? creditBudget : DEFAULT_TARGET;

  // Safety: Never exceed hard cap of 10 in a single run
  const effectiveTarget = policy.target;

  if (!Number.isFinite(Number(targetCompanies)) || Number(targetCompanies) <= 0 || effectiveTarget <= 0) {
     return { reply: 'Insufficient credits to start a search.', meta: { status: 'blocked', jobId: null } };
  }

  const persistBudget = async () => {
    if (jobId && budget) {
      try { await SearchJob.updateOne({ jobId }, { $set: { searchBudget: budget.toJSON(), leadGenUsage: aiUsage.snapshot(), updatedAt: new Date() } }); }
      catch (err) { console.error('[Orchestrator] Budget persist failed:', err.message); }
    }
  };

  try {
    // ── LAYER 1: REQUEST VALIDATION ──
    const validation = await RequestValidator.validate(message || query, { id: userId, planId: 'free' }, { quotaService, jobRepository });
    jobId = validation.job?.jobId || null;
    if (validation.status !== 'valid') return { reply: validation.message, meta: { status: validation.status, jobId } };
    if (jobId) progressEmitter.jobStarted(jobId);

    const searchBrief = validation.job.query;
    const jobData = validation.job.toObject();
    budget = new SearchBudget(jobId, policy.apiCreditCap);
    evidenceStore = new EvidenceStore();
    progressEmitter.requestReceived(searchBrief);

    try { await SearchHistory.findOneAndUpdate({ userId: jobData.userId, raw_brief: searchBrief.trim().slice(0, 500) }, { $set: { createdAt: new Date() } }, { upsert: true, setDefaultsOnInsert: true }); }
    catch (histErr) { console.warn('[History] Non-blocking save failed:', histErr.message); }

    // ── LAYER 2: ICP BUILDER ──
    const icpResult = await IcpBuilder.build({ ...jobData, requestedCompanyCount: effectiveTarget }, { aiUsage, aiClient });
    if (!isLayerSuccess(icpResult)) { await jobRepository.updateJobStatus(jobId, 'failed'); progressEmitter.failed(icpResult.message); return { reply: icpResult.message, meta: { status: icpResult.status, jobId } }; }
    const icp = icpResult.icp;
    progressEmitter.icpReady();

    // ── LAYER 3: SEARCH PLANNER ──
    const planResult = await SearchPlanner.plan({ ...jobData, icp, requestedCompanyCount: effectiveTarget });
    if (!isLayerSuccess(planResult)) { await jobRepository.updateJobStatus(jobId, 'failed'); progressEmitter.failed(planResult.message); return { reply: planResult.message || 'Search plan failed.', meta: { status: planResult.status, code: planResult.code, jobId } }; }
    progressEmitter.planReady(planResult.plan?.queries?.length || 10);

    // ── LAYER 4: DISCOVERY (CAPPED BY CREDIT BUDGET) ──
    // Pass effectiveTarget to DiscoveryEngine so it stops looking after finding enough candidates
    const discoveryResult = await DiscoveryEngine.discover(
      { ...jobData, icp, searchPlan: planResult.plan, requestedCompanyCount: effectiveTarget },
      { searchJobRepository: jobRepository, budget, targetCount: effectiveTarget, evidenceStore }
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
    const currentCandidates = jobAfterDiscovery.discoveryResult?.candidateCount || 0;

    if (currentCandidates < policy.minimumDiscoveryPool) {
      try {
        const adaptiveResult = await AdaptiveDiscovery.run(jobAfterDiscovery, { searchJobRepository: jobRepository, budget, targetCount: effectiveTarget, evidenceStore });
        if (adaptiveResult.adapted) console.log('[Pipeline] Adaptive discovery added:', adaptiveResult.newCandidatesAdded);
      } catch (err) { console.warn('[Pipeline] Adaptive discovery failed, continuing:', err.message); }
    }

    // ── LAYER 5: SMOKE TEST + VIABLE-POOL REFILL ──
    const jobAfterAdaptive = await getJob(jobId);
    let smokeResult = await SmokeTest.run({ ...jobAfterAdaptive, requestedCompanyCount: effectiveTarget }, { searchJobRepository: jobRepository, evidenceStore });
    // Raw discovery count is not a useful stop signal after strict ICP/location
    // rejection. If free preflight removed too many sites, expand once and test
    // only newly discovered domains; cached pages are never fetched again.
    const jobAfterInitialSmoke = smokeResult.shortlistedCount < policy.researchStrongStop ? await getJob(jobId) : jobAfterAdaptive;
    const initialCandidates = jobAfterInitialSmoke?.discoveryResult?.candidate_pool?.candidates;
    if (smokeResult.shortlistedCount < policy.researchStrongStop && Array.isArray(initialCandidates) && budget.canAfford(1, 'adaptive')) {
      const testedDomains = new Set(initialCandidates.map(c => c.domain));
      const deficit = policy.researchStrongStop - smokeResult.shortlistedCount;
      const targetPool = Math.min(32, initialCandidates.length + Math.max(4, deficit + 3));
      try {
        const refill = await AdaptiveDiscovery.run(jobAfterInitialSmoke, { searchJobRepository: jobRepository, budget, targetCount: effectiveTarget, targetPool, evidenceStore });
        if ((refill.newCandidatesAdded || 0) > 0) {
          const afterRefill = await getJob(jobId);
          const allCandidates = afterRefill.discoveryResult?.candidate_pool?.candidates || [];
          const newCandidates = allCandidates.filter(c => !testedDomains.has(c.domain));
          let newSmokePayload = null;
          const captureRepo = { updateSmokeTestResult: async (_, data) => { newSmokePayload = data.smokeTestResult; } };
          await SmokeTest.run({
            ...afterRefill,
            discoveryResult: { ...afterRefill.discoveryResult, candidate_pool: { ...afterRefill.discoveryResult.candidate_pool, candidates: newCandidates } }
          }, { searchJobRepository: captureRepo, evidenceStore });
          const prior = jobAfterInitialSmoke.smokeTestResult || {};
          const mergedByDomain = new Map([...(prior.shortlisted_candidates || []), ...(newSmokePayload?.shortlisted_candidates || [])].map(c => [c.domain, c]));
          const mergedShortlist = [...mergedByDomain.values()].sort((a, b) => (b.smoke_test?.likelihood || 0) - (a.smoke_test?.likelihood || 0)).slice(0, policy.researchMaximum);
          const mergedRejectionReasons = { ...(prior.smoke_summary?.rejection_reasons || {}) };
          for (const [reason, count] of Object.entries(newSmokePayload?.smoke_summary?.rejection_reasons || {})) mergedRejectionReasons[reason] = (mergedRejectionReasons[reason] || 0) + count;
          const mergedSmoke = {
            ...(newSmokePayload || prior),
            smoke_summary: {
              input_candidates: allCandidates.length,
              passed: (prior.smoke_summary?.passed || 0) + (newSmokePayload?.smoke_summary?.passed || 0),
              failed: (prior.smoke_summary?.failed || 0) + (newSmokePayload?.smoke_summary?.failed || 0),
              shortlisted: mergedShortlist.length,
              tavily_credits_used: 0,
              viable_pool_refilled: true,
              rejection_reasons: mergedRejectionReasons
            },
            shortlisted_candidates: mergedShortlist,
            failed_candidates: [...(prior.failed_candidates || []), ...(newSmokePayload?.failed_candidates || [])],
            updatedAt: new Date().toISOString()
          };
          await jobRepository.updateSmokeTestResult(jobId, { smokeTestResult: mergedSmoke, searchBudget: budget.toJSON() });
          smokeResult = { ...smokeResult, shortlistedCount: mergedShortlist.length };
        }
      } catch (err) { console.warn('[Pipeline] Viable-pool refill failed, continuing:', err.message); }
    }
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
    const researchResult = await DeepResearcher.research({ ...jobAfterSmoke, icp, requestedCompanyCount: effectiveTarget }, { searchJobRepository: jobRepository, budget, evidenceStore, aiUsage, aiClient });
    if (!isLayerSuccess(researchResult)) { await persistBudget(); await jobRepository.updateJobStatus(jobId, 'failed'); progressEmitter.failed('Deep research failed.'); return { reply: 'Deep research failed.', meta: { status: researchResult.status, jobId } }; }
    progressEmitter.researchComplete(researchResult.completedCount || 0, 0);

    // ── LAYER 7: CONTACT RESCUE ──
    const jobAfterResearch = await getJob(jobId);
    try { await ContactRescue.rescue({ ...jobAfterResearch, icp, requestedCompanyCount: effectiveTarget }, { searchJobRepository: jobRepository, budget, evidenceStore, aiUsage, aiClient }); }
    catch (err) { console.error('[Layer7] Contact rescue failed, continuing:', err.message); }

    // ── LAYER 8: PROFILE BUILD + GROWTH SIGNAL + REPAIR ──
    const jobAfterRescue = await getJob(jobId);
    const profileResult = await ProfileBuilder.buildProfiles({ ...jobAfterRescue, icp, requestedCompanyCount: effectiveTarget }, { searchJobRepository: jobRepository, budget, evidenceStore });
    if (!isLayerSuccess(profileResult)) { await persistBudget(); await jobRepository.updateJobStatus(jobId, 'failed'); progressEmitter.failed('Profile building failed.'); return { reply: 'Profile building failed.', meta: { status: profileResult.status, jobId } }; }

    // ── LAYER 9: ZERO-TOLERANCE VALIDATION + BACKFILL ──
    const jobAfterProfiles = await getJob(jobId);
    // Pass effectiveTarget to Validation so it knows exactly how many to aim for
    const validationResult = await ValidationScoringEngine.validate(
      { ...jobAfterProfiles, icp, userId, requestedCompanyCount: effectiveTarget },
      { searchJobRepository: jobRepository, budget, evidenceStore, aiUsage, aiClient }
    );
    if (!isLayerSuccess(validationResult)) { await persistBudget(); await jobRepository.updateJobStatus(jobId, 'failed'); progressEmitter.failed('Validation failed.'); return { reply: 'Validation failed.', meta: { status: validationResult.status, jobId } }; }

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
      apiCreditsMax: policy.apiCreditCap,
      aiUsage: aiUsage.snapshot(),
      userCreditsTarget: effectiveTarget,
      delivered: deliveryResult.companiesDelivered
    });

    // DeliveryEngine wraps its persisted receipt as result.result; older mocks
    // and adapters returned result.companies directly. Accept both without
    // changing the public DeliveryEngine receipt shape.
    const deliveredCompanies = deliveryResult.result?.companies || deliveryResult.result?.result?.companies || [];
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
        aiUsage: aiUsage.snapshot(),
        costEfficiency: {
          searchesPerDeliveredCompany: deliveredCompanies.length ? Number((budget.spent / deliveredCompanies.length).toFixed(2)) : null,
          tokensPerDeliveredCompany: deliveredCompanies.length ? Math.round(aiUsage.snapshot().total_tokens / deliveredCompanies.length) : null
        },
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
  }
}

module.exports = { generateFreeResponse };
