// ────────────────────────────────────────────────────────────────
// Free.js — Orchestrator (State Machine + Budget Guard)
// ────────────────────────────────────────────────────────────────
'use strict';

const OpenAI = require('openai');
const BudgetGuard = require('./BudgetGuard');
const Gate = require('./Gate');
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
const MAX_CREDITS = 50; // Hard cap

const STAGE_IDS = {
    DISCOVERING:    's1',
    FILTERING:      's2',
    EXTRACTING:     's3',
    VERIFYING:      's4',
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
    // Email must be verified (not generic) to count as valid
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
            `Email: ${c.email || 'Not found'} ${c.emailStatus === 'generic' ? '(Generic)' : ''}`,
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
    const budget = new BudgetGuard(MAX_CREDITS);
    
    log.start('request', { message, userId: userId || 'anonymous' });
    const emit = typeof onStage === 'function' ? onStage : () => {};

    let state = 'DISCOVERING';
    let candidates = [];
    let validLeads = [];
    let round = 0;
    const maxRounds = 2; // Limit rounds to stay within budget

    try {
        await SearchHistory.findOneAndUpdate(
            { userId, query: leadQuery },
            { $set: { createdAt: new Date() } },
            { upsert: true, new: true }
        );

        while (state !== 'DONE' && state !== 'ERROR' && validLeads.length < TARGET_VALID && round < maxRounds) {
            round++;
            log.progress(`Starting Round ${round}`, { state, validCount: validLeads.length, creditsUsed: budget.getUsed() });

            // ── STATE: DISCOVERING ──
            if (state === 'DISCOVERING') {
                emit(STAGE_IDS.DISCOVERING, { status: 'processing', round });
                try {
                    if (!budget.canSpend(6)) throw new Error('Insufficient credits for discovery');
                    
                    const seekerOutput = await seekerRequest(message, { round, excludeCompanies: validLeads.map(l => l.companyName) });
                    budget.addUsage(6); // 6 queries = 6 credits

                    const candidateOutput = await candidateBuilderRequest(seekerOutput, message);
                    candidates = [...candidates, ...(candidateOutput.companies || [])];
                    state = 'FILTERING';
                    emit(STAGE_IDS.DISCOVERING, { status: 'completed', count: candidateOutput.companies?.length || 0 });
                } catch (err) {
                    log.fail('discovery', err);
                    state = 'ERROR';
                }
            }

            // ── STATE: FILTERING ──
            if (state === 'FILTERING') {
                emit(STAGE_IDS.FILTERING, { status: 'processing' });
                try {
                    const gatePassed = Gate.filter(candidates);
                    log.progress('Gate filter', { before: candidates.length, after: gatePassed.length });

                    const resolvedOutput = await resolverRequest({ companies: gatePassed }, '');
                    // Resolver cost is tracked internally or estimated. For now, we assume ~1 credit per 5 resolves.
                    // In a real app, Resolver should also report back to BudgetGuard.
                    
                    candidates = resolvedOutput.companies || gatePassed;
                    
                    const contactOutput = await contactFinderRequest({ companies: candidates });
                    candidates = contactOutput.companies || [];
                    
                    state = 'EXTRACTING';
                    emit(STAGE_IDS.FILTERING, { status: 'completed', count: candidates.length });
                } catch (err) {
                    log.fail('filtering', err);
                    state = 'ERROR';
                }
            }

            // ── STATE: EXTRACTING ──
            if (state === 'EXTRACTING') {
                emit(STAGE_IDS.EXTRACTING, { status: 'processing' });
                try {
                    // Pass budgetGuard to BatchExtract to track actual URL successes
                    const extractOutput = await batchExtractRequest({ companies: candidates }, budget);
                    const parserOutput = await fieldParserRequest(extractOutput, message);
                    
                    const parsedLeads = parserOutput.companies || [];
                    const newValid = parsedLeads.filter(isValidLead);
                    validLeads = [...validLeads, ...newValid];
                    
                    state = 'VERIFYING';
                    emit(STAGE_IDS.EXTRACTING, { status: 'completed', parsed: parsedLeads.length, valid: newValid.length });
                } catch (err) {
                    log.fail('extraction', err);
                    state = 'ERROR';
                }
            }

            // ── STATE: VERIFYING ──
            if (state === 'VERIFYING') {
                emit(STAGE_IDS.VERIFYING, { status: 'processing' });
                try {
                    // Email Validation (MX Check)
                    const emailsToCheck = validLeads.map(l => l.email).filter(Boolean);
                    if (emailsToCheck.length > 0) {
                        const validationResults = await EmailValidator.validateBatch(emailsToCheck);
                        validLeads.forEach(lead => {
                            const result = validationResults.find(r => r.email === lead.email);
                            if (result && result.quality === 'LOW') lead.emailStatus = 'unverified';
                        });
                    }
                    
                    validLeads = dedupeCompanies(validLeads).slice(0, TARGET_VALID);
                    
                    if (validLeads.length >= TARGET_VALID) {
                        state = 'DONE';
                    } else {
                        state = 'DISCOVERING'; // Loop back if we need more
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
        
        return { 
            reply: formatReply(validLeads), 
            meta: { 
                count: validLeads.length, 
                creditsUsed: budget.getUsed(),
                remainingCredits: budget.getRemaining()
            } 
        };

    } catch (error) {
        log.fail('request', error);
        emit(STAGE_IDS.ERROR, { message: error?.message || 'Pipeline failed' });
        throw error;
    }
}

module.exports = { generateFreeResponse, STAGE_IDS };
