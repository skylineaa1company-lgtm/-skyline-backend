// DeepResearcher.js
// ✅ v5: Top 30 profiling. Real data only. Source URLs mandatory.
'use strict';

const OpenAI = require('openai');
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const MODEL = 'gpt-4o-mini';
const CONCURRENCY_LIMIT = 3;
const SEARCHES_PER_CANDIDATE = 3;

const RESEARCH_SYSTEM_PROMPT = `You are a careful B2B company researcher.
RULES:
1. Extract ONLY facts explicitly stated in search results. Never invent or estimate.
2. For every field provide value, confidence, source_url, and evidence.
3. If unsupported, return null for value and 0 for confidence.
4. Prefer official website over directories.
5. For employee_count/range: ONLY if explicitly stated. Do NOT convert counts to ranges or vice versa.
6. For annual_revenue_range: ONLY if explicitly stated. NEVER estimate from employee count.
7. For business_email: only accept emails explicitly shown. No guessing.
8. For phone: only actual telephone numbers labeled as phone/tel/call. Never dates or IDs.
9. If not a real marketing/advertising agency, set is_valid_marketing_agency to false.
Return JSON: { is_valid_marketing_agency, company_type, description:{value,confidence,source_url,evidence}, industry:{...}, city:{...}, country:{...}, business_email:{...}, phone:{...}, employee_count:{...}, employee_count_range:{...}, annual_revenue_range:{...}, icp_match_evidence:[], supporting_sources:[] }`;

function normalizeFinding(f) {
  if (!f || typeof f !== 'object') return { value: null, confidence: 0, source_url: null, evidence: '' };
  return { value: f.value ?? null, confidence: Math.min(Math.max(Number(f.confidence)||0,0),1), source_url: f.source_url || null, evidence: String(f.evidence||'').slice(0,500) };
}

function validateFindings(findings, allowedUrls, officialWebsite) {
  if (!findings || typeof findings !== 'object') return null;
  const n = {};
  for (const key of ['is_valid_marketing_agency','company_type']) n[key] = findings[key] ?? null;
  for (const key of ['description','industry','city','country','business_email','phone','employee_count','employee_count_range','annual_revenue_range']) {
    n[key] = normalizeFinding(findings[key]);
    if (n[key].source_url && !allowedUrls.has(n[key].source_url)) { n[key].source_url = null; n[key].confidence = 0; }
  }
  // Email validation
  if (n.business_email.value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(n.business_email.value)) {
    n.business_email = { value: null, confidence: 0, source_url: null, evidence: 'Invalid email format.' };
  }
  // Phone validation
  if (n.phone.value) {
    const digits = String(n.phone.value).replace(/\D/g,'');
    if (digits.length < 7 || digits.length > 15 || /^\d{4}$/.test(digits)) {
      n.phone = { value: null, confidence: 0, source_url: null, evidence: 'Phone failed validation.' };
    }
  }
  n.icp_match_evidence = Array.isArray(findings.icp_match_evidence) ? findings.icp_match_evidence.filter(e => typeof e === 'string').slice(0,10) : [];
  let sources = Array.isArray(findings.supporting_sources) ? findings.supporting_sources.filter(u => allowedUrls.has(u)).slice(0,6) : [];
  if (officialWebsite && !sources.includes(officialWebsite)) sources = [officialWebsite, ...sources];
  n.supporting_sources = Array.from(new Set(sources));
  return n;
}

function getResearchStatus(f) {
  if (!f) return 'failed';
  if (f.is_valid_marketing_agency === false) return 'rejected';
  const hasCore = f.description?.value && f.industry?.value && f.city?.value && f.country?.value && f.supporting_sources?.length > 0;
  if (hasCore && f.business_email?.value && f.icp_match_evidence?.length > 0) return 'completed';
  if (f.description?.value || f.industry?.value) return 'partial';
  return 'needs_more_research';
}

async function researchCandidate(candidate, icp, budget) {
  const domain = candidate.domain;
  if (!domain) return { ...candidate, research_status: 'failed', failure_reason: 'missing_domain', findings: null, researched_at: new Date().toISOString() };

  const officialWebsite = `https://${domain}`;
  const queries = [
    { name: 'identity', query: `${candidate.company_name} about services industry location`, includeDomains: [domain] },
    { name: 'contact', query: `${candidate.company_name} contact email phone address`, includeDomains: [domain] },
    { name: 'scale', query: `"${candidate.company_name}" employees team size revenue`, includeDomains: [] }
  ];

  const allResults = [], searchLogs = [];
  for (const qc of queries) {
    const resp = await budget.runSearch({ query: qc.query, phase: 'core_profiling', includeDomains: qc.includeDomains, maxResults: 5 });
    searchLogs.push({ query_name: qc.name, query: qc.query, result_count: resp.results?.length || 0, refused: Boolean(resp.refused) });
    if (resp.results) allResults.push(...resp.results);
  }

  if (allResults.length === 0) return { ...candidate, research_status: 'needs_more_research', failure_reason: 'no_results', findings: null, search_logs: searchLogs, researched_at: new Date().toISOString() };

  const allowedUrls = new Set([...allResults.map(r => r.url), officialWebsite]);
  try {
    const completion = await openai.chat.completions.create({
      model: MODEL, temperature: 0, response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: RESEARCH_SYSTEM_PROMPT },
        { role: 'user', content: `Company: ${candidate.company_name}\nDomain: ${domain}\nWebsite: ${officialWebsite}\nICP: ${JSON.stringify(icp.firmographics)}\n\nResults:\n${JSON.stringify(allResults.map(r => ({ title: r.title, url: r.url, content: r.content })))}` }
      ]
    });
    const raw = JSON.parse(completion.choices?.[0]?.message?.content || '{}');
    const findings = validateFindings(raw, allowedUrls, officialWebsite);
    return { ...candidate, research_status: getResearchStatus(findings), findings, search_logs: searchLogs, researched_at: new Date().toISOString() };
  } catch (err) {
    console.error('[DeepResearcher] AI failed:', err.message);
    return { ...candidate, research_status: 'partial', failure_reason: 'ai_failed', findings: null, search_logs: searchLogs, researched_at: new Date().toISOString() };
  }
}

async function runWithConcurrency(items, worker, limit) {
  const results = []; let idx = 0;
  async function next() { while (idx < items.length) { const i = idx++; results[i] = await worker(items[i]); } }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, next));
  return results;
}

class DeepResearcher {
  static async research(job, dependencies = {}) {
    const { searchJobRepository, budget } = dependencies;
    if (!searchJobRepository) throw new Error('searchJobRepository required.');
    if (!budget?.runSearch) throw new Error('SearchBudget required.');

    const candidates = job?.smokeTestResult?.shortlisted_candidates || [];
    const icp = job?.icp;
    if (!icp?.firmographics) return { status: 'failed', code: 'INVALID_ICP', message: 'ICP required.' };

    console.log('[DeepResearcher] research()', { jobId: job?.jobId, candidates: candidates.length, budgetRemaining: budget.remaining() });

    if (candidates.length === 0) {
      const empty = { jobId: job.jobId, status: 'research_complete', research_summary: { input_candidates: 0, completed: 0, partial: 0, needs_more_research: 0, rejected: 0, failed: 0 }, research_dossiers: [], updatedAt: new Date().toISOString() };
      await searchJobRepository.updateResearchResult(job.jobId, { researchResult: empty, searchBudget: budget.toJSON() });
      return { status: 'ready', code: 'NO_RESEARCH_CANDIDATES', researched_count: 0, completed_count: 0 };
    }

    // Process top 30
    const top30 = candidates.slice(0, 30);
    const dossiers = await runWithConcurrency(top30, c => researchCandidate(c, icp, budget), CONCURRENCY_LIMIT);
    const completed = dossiers.filter(d => d.research_status === 'completed').length;

    const result = {
      jobId: job.jobId, status: 'research_complete',
      research_summary: { input_candidates: top30.length, completed, partial: dossiers.filter(d => d.research_status === 'partial').length, needs_more_research: dossiers.filter(d => d.research_status === 'needs_more_research').length, rejected: dossiers.filter(d => d.research_status === 'rejected').length, failed: dossiers.filter(d => d.research_status === 'failed').length, credits_spent_total: budget.spent },
      research_dossiers: dossiers, updatedAt: new Date().toISOString()
    };

    console.log('[DeepResearcher] Complete:', { jobId: job.jobId, completed, credits: budget.spent });
    await searchJobRepository.updateResearchResult(job.jobId, { researchResult: result, searchBudget: budget.toJSON() });
    return { status: 'ready', code: 'RESEARCH_COMPLETE', researched_count: dossiers.length, completed_count: completed, completedCount: completed };
  }
}
module.exports = DeepResearcher;
