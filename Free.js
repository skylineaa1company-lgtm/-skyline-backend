// ────────────────────────────────────────────────────────────────
// Free.js — Orchestrator (State Machine + Budget Guard)
// ────────────────────────────────────────────────────────────────
'use strict';

const OpenAI = require('openai');
const BudgetGuard = require('./BudgetGuard');
const Gate = require('./Gate');
const LightFetcher = require('./LightFetcher');
const EmailValidator = require('./EmailValidator');

const seekerRequest           = require('./Seeker');
const candidateBuilderRequest = require('./CandidateBuilder');
const resolverRequest         = require('./Resolver');
const contactFinderRequest    = require('./ContactFinder');
const batchExtractRequest     = require('./BatchExtract');
const fieldParserRequest      = require('./FieldParser');
const Lead                    = require('./Lead');
const SearchHistory           = require('./SearchHistory');

const TTL_MS = 90 * 24 * 60 * 60 * 1000;
const TARGET_VALID = 10;
const MAX_TAVILY_SEARCHES = 50; // Hard cap for safety

const STAGE_IDS = {
    DISCOVERING:    's1',
    FILTERING:      's2',
    CHECK_BUDGET:   's3',
    EXTRACTING:     's4',
    VERIFYING:      's5',
    DONE:           'done',
    ERROR:          'error',
};

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// ────────────────────────────────────────────────────────────────
// UTILS
// ────────────────────────────────────────────────────────────────

function makeLogger(context) {
    const start = Date.now();
    return {
        start(msg, extra = {}) { console.log(`[${context}] ${msg} START`, extra); },
        progress(msg, extra = {}) { console.log(`[${context}] ${msg}`, extra); },
        done(msg, extra = {}) { console.log(`[${context}] ${msg} DONE (${Date.now() - start}ms)`, extra); },
        fail(msg, err) { console.error(`[${context}] ${msg} FAILED`, err?.message || err); },
    };
}

function normDomain(v) {
    if (typeof v !== 'string') return '';
    return v.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
}

function hasText(v) { return typeof v === 'string' && v.trim().length > 0; }
function hasRealText(v) { return hasText(v) && v.trim() !== 'Not confirmed.' && v.trim() !== 'Not found.'; }

function missingRequiredFields(c) {
    if (!c || typeof c !== 'object') return ['everything'];
    const missing = [];
    if (!hasText(c.companyName) || c.companyName === 'Unknown Company') missing.push('companyName');
    if (!hasText(c.officialWebsite)) missing.push('officialWebsite');
    if (!hasRealText(c.companyInformation)) missing.push('companyInformation');
    if (!hasRealText(c.industry)) missing.push('industry');
    if (!hasRealText(c.location)) missing.push('location');
    if (!hasText(c.email) || c.emailStatus !== 'verified') missing.push('email');
    if (!hasText(c.whyMatched)) missing.push('whyMatched');
    if (!Array.isArray(c.sourceUrls) || c.sourceUrls.length === 0) missing.push('sourceUrls');
    if (!hasText(c.lastVerified)) missing.push('lastVerified');
    return missing;
}

function isValidLead(c) { return missingRequiredFields(c).length === 0; }

function dedupeCompanies(list) {
    const seen = new Set();
    const out = [];
    for (const c of list) {
        const key = normDomain(c?.officialWebsite) || (c?.companyName || '').trim().toLowerCase();
        if (key && seen.has(key)) continue;
        if (key) seen.add(key);
        out.push(c);
    }
    return out;
}

function formatReply(companies) {
    if (!Array.isArray(companies) || companies.length === 0) return '⚠️ No company data was returned.';
    const blocks = [];
    for (let i = 0; i < companies.length; i++) {
        const c = companies[i] || {};
        blocks.push([
            `**Company ${i + 1}**`,
            `Name: ${c.companyName || 'Unknown'}`,
            `Website: ${c.officialWebsite || 'Not confirmed.'}`,
            `Industry: ${c.industry || 'Not confirmed.'}`,
            `Location: ${c.location || 'Not confirmed.'}`,
            `Email: ${c.email || 'Not found'} ${c.emailStatus === 'predicted' ? '(predicted)' : ''}`,
            `Why it matched: ${c.whyMatched || 'No explanation.'}`,
        ].join('\n'));
    }
    return blocks.join('\n\n');
}

async function saveLeadBeforeEmit(userId, query, companies, log) {
    if (!userId || !Array.isArray(companies) || companies.length === 0) return null;
    try {
        const expiresAt = new Date(Date.now() + TTL_MS);
        await Lead.findOneAndUpdate(
            { userId, query: query.trim() },
            { $set: { companies, createdAt: new Date(), expiresAt }, $setOnInsert: { userId, query: query.trim() } },
            { upsert: true, new: true }
        );
        log.done('save lead', { count: companies.length });
    } catch (err) { log.fail('save lead', err); }
}

// ────────────────────────────────────────────────────────────────
// ORCHESTRATOR
// ────────────────────────────────────────────────────────────────

async function generateFreeResponse(message, history, userProfile, onProgress, options = {}, onStage = () => {}, userId = null, query = null) {
    const searchId = Math.random().toString(36).slice(2, 10);
    const log = makeLogger(`search:${searchId}`);
    const leadQuery = (query || message || '').trim();
    const budget = new BudgetGuard(MAX_TAVILY_SEARCHES);
    
    log.start('request', { message, userId: userId || 'anonymous' });
    const emit = typeof onStage === 'function' ? onStage : () => {};

    // State Machine Variables
    let state = 'DISCOVERING';
    let candidates = [];
    let validLeads = [];
    let round = 0;
    const maxRounds = 3; // Prevent infinite loops

    try {
        await SearchHistory.findOneAndUpdate(
            { userId, query: leadQuery },
            { $set: { createdAt: new Date() } },
            { upsert: true, new: true }
        );

        while (state !== 'DONE' && state !== 'ERROR' && validLeads.length < TARGET_VALID && round < maxRounds) {
            round++;
            log.progress(`Starting Round ${round}`, { state, validCount: validLeads.length });

            // ── STATE: DISCOVERING ──
            if (state === 'DISCOVERING') {
                emit(STAGE_IDS.DISCOVERING, { status: 'processing', round });
                try {
                    // Reserve credits for Seeker (6 queries)
                    if (!budget.reserve(6)) throw new Error('Insufficient credits for discovery');
                    
                    const seekerOutput = await seekerRequest(message, { round, excludeCompanies: validLeads.map(l => l.companyName) });
                    budget.confirmSpend(seekerOutput.searches?.length || 6);

                    const candidateOutput = await candidateBuilderRequest(seekerOutput, message);
                    const rawCandidates = candidateOutput.companies || [];
                    
                    // Add to pool
                    candidates = [...candidates, ...rawCandidates];
                    state = 'FILTERING';
                    emit(STAGE_IDS.DISCOVERING, { status: 'completed', count: rawCandidates.length });
                } catch (err) {
                    log.fail('discovery', err);
                    state = 'ERROR';
                }
            }

            // ── STATE: FILTERING (Gate + LightFetcher) ──
            if (state === 'FILTERING') {
                emit(STAGE_IDS.FILTERING, { status: 'processing' });
                try {
                    // 1. Gate.js (Cheap string matching)
                    const gatePassed = Gate.filter(candidates);
                    log.progress('Gate filter', { before: candidates.length, after: gatePassed.length });

                    // 2. Resolver (Only for those missing domains)
                    const toResolve = gatePassed.filter(c => !c.likelyDomain);
                    if (toResolve.length > 0) {
                        if (!budget.reserve(toResolve.length)) throw new Error('Insufficient credits for resolution');
                        const resolved = await resolverRequest({ companies: gatePassed }, '');
                        budget.confirmSpend(toResolve.length);
                        // Update candidates with resolved domains
                        candidates = gatePassed.map(c => {
                            const r = resolved.companies?.find(rc => rc.name === c.name);
                            return r || c;
                        });
                    } else {
                        candidates = gatePassed;
                    }

                    // 3. LightFetcher (Zero-cost HTTP check)
                    const lightChecked = [];
                    for (const c of candidates) {
                        if (c.likelyDomain) {
                            const check = await LightFetcher.check(`https://${c.likelyDomain}`);
                            if (check.isValid) lightChecked.push(c);
                        }
                    }
                    candidates = lightChecked;
                    
                    // 4. ContactFinder
                    const contactOutput = await contactFinderRequest({ companies: candidates });
                    candidates = contactOutput.companies || [];
                    
                    state = 'CHECK_BUDGET';
                    emit(STAGE_IDS.FILTERING, { status: 'completed', count: candidates.length });
                } catch (err) {
                    log.fail('filtering', err);
                    state = 'ERROR';
                }
            }

            // ── STATE: CHECK_BUDGET ──
            if (state === 'CHECK_BUDGET') {
                emit(STAGE_IDS.CHECK_BUDGET, { status: 'processing' });
                const estimatedCost = Math.ceil((candidates.length * 5) / 20); // 5 URLs per company, 20 per extract call
                if (budget.canSpend(estimatedCost)) {
                    budget.reserve(estimatedCost);
                    state = 'EXTRACTING';
                    emit(STAGE_IDS.CHECK_BUDGET, { status: 'completed', reserved: estimatedCost });
                } else {
                    log.progress('Budget insufficient for extraction', { available: budget.getAvailable(), needed: estimatedCost });
                    state = 'DONE'; // Stop gracefully
                }
            }

            // ── STATE: EXTRACTING ──
            if (state === 'EXTRACTING') {
                emit(STAGE_IDS.EXTRACTING, { status: 'processing' });
                try {
                    const extractOutput = await batchExtractRequest({ companies: candidates });
                    const parserOutput = await fieldParserRequest(extractOutput, message);
                    
                    const parsedLeads = parserOutput.companies || [];
                    const cost = Math.ceil((candidates.length * 5) / 20);
                    budget.confirmSpend(cost);
                    
                    // Add to valid pool if they meet criteria
                    const newValid = parsedLeads.filter(isValidLead);
                    validLeads = [...validLeads, ...newValid];
                    
                    state = 'VERIFYING';
                    emit(STAGE_IDS.EXTRACTING, { status: 'completed', parsed: parsedLeads.length, valid: newValid.length });
                } catch (err) {
                    log.fail('extraction', err);
                    budget.release(Math.ceil((candidates.length * 5) / 20)); // Release reserved credits on failure
                    state = 'ERROR';
                }
            }

            // ── STATE: VERIFYING ──
            if (state === 'VERIFYING') {
                emit(STAGE_IDS.VERIFYING, { status: 'processing' });
                try {
                    // Email Validation
                    const emailsToCheck = validLeads.map(l => l.email).filter(Boolean);
                    if (emailsToCheck.length > 0) {
                        const validationResults = await EmailValidator.validateBatch(emailsToCheck);
                        // Update leads with validation status
                        validLeads.forEach(lead => {
                            const result = validationResults.find(r => r.email === lead.email);
                            if (result) {
                                lead.emailQuality = result.quality;
                                if (result.quality === 'LOW') lead.emailStatus = 'unverified';
                            }
                        });
                    }
                    
                    // Final Dedup and Cap
                    validLeads = dedupeCompanies(validLeads).slice(0, TARGET_VALID);
                    
                    if (validLeads.length >= TARGET_VALID) {
                        state = 'DONE';
                    } else {
                        // Loop back to discovery if we need more
                        state = 'DISCOVERING';
                    }
                    emit(STAGE_IDS.VERIFYING, { status: 'completed', finalCount: validLeads.length });
                } catch (err) {
                    log.fail('verification', err);
                    state = 'ERROR';
                }
            }
        }

        // ── FINAL ASSEMBLY ──
        await saveLeadBeforeEmit(userId, leadQuery, validLeads, log);
        emit(STAGE_IDS.DONE, { completed: true, companies: validLeads });
        
        return { reply: formatReply(validLeads), meta: { count: validLeads.length, creditsUsed: MAX_TAVILY_SEARCHES - budget.getAvailable() } };

    } catch (error) {
        log.fail('request', error);
        emit(STAGE_IDS.ERROR, { message: error?.message || 'Pipeline failed' });
        throw error;
    }
}

module.exports = { generateFreeResponse, STAGE_IDS };
