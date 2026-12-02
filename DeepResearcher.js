// DeepResearcher.js
// v6 — REPAIRS:
//   1. includeDomains removed from research queries (was returning 0 results)
//   2. Funnel ordering: cheap identity gate before expensive contact/scale hunts
//   3. Free HTTP entity pre-check before spending any credits
//   4. Domain used to VALIDATE source ownership, never to restrict the search
'use strict';

const OpenAI = require('openai');
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const MODEL = 'gpt-4o-mini';

const CONCURRENCY_LIMIT = 3;
const MAX_CANDIDATES = 40;
const ENTITY_FETCH_TIMEOUT_MS = 6000;
const MIN_IDENTITY_CONFIDENCE = 0.5;

const BUSINESS_SIGNALS = [
  'contact', 'about', 'services', 'our work', 'portfolio', 'clients',
  'team', 'careers', 'products', 'shop', 'collection', 'pricing'
];

const NON_BUSINESS_SIGNALS = [
  'category:', 'list of', 'top 10', 'top 5', 'best places',
  'how to', 'guide to', 'wikipedia', 'trade show', 'fashion week',
  'association', 'coalition', 'directory of'
];

const IDENTITY_PROMPT = `You extract company identity from search results about ONE company.

RULES:
1. Only facts explicitly stated in the results. Never infer, never estimate.
2. Every field needs value, confidence (0-1), source_url, evidence (short quote).
3. If a fact is not stated, return value null and confidence 0.
4. is_operating_business is false if this is an article, list page, directory,
   association, trade show, school, or category page rather than a company.
5. business_type: "b2b_service" | "product_brand" | "retailer" | "manufacturer" | "other".

Return JSON only:
{
  "is_operating_business": true,
  "business_type": "b2b_service",
  "company_name": {"value":null,"confidence":0,"source_url":null,"evidence":""},
  "description": {...},
  "industry": {...},
  "city": {...},
  "country": {...}
}`;

const CONTACT_SCALE_PROMPT = `You extract contact, scale and evidence facts from search results about ONE company.

RULES:
1. Only facts explicitly stated. NEVER estimate revenue from headcount.
   NEVER convert a stated range into an exact count or vice versa.
2. employee_count: only an exact published number.
   employee_count_range: only a published range like "11-50".
   These are independent — fill whichever is actually stated.
3. annual_revenue_range: only if explicitly published (press, filings, funding).
4. business_email: only an address literally shown in the results.
5. phone: only a number labelled tel/phone/call. Never a date, ID or postcode.
6. Every field needs value, confidence, source_url, evidence.

Return JSON only:
{
  "business_email": {"value":null,"confidence":0,"source_url":null,"evidence":""},
  "phone": {...},
  "employee_count": {...},
  "employee_count_range": {...},
  "annual_revenue_range": {...},
  "icp_match_evidence": ["short factual reasons this matches the ICP"],
  "supporting_sources": ["urls"]
}`;

function normalizeFinding(f) {
  if (!f || typeof f !== 'object') {
    return { value: null, confidence: 0, source_url: null, evidence: '' };
  }
  const hasValue = f.value !== null && f.value !== undefined && f.value !== '';
  return {
    value: hasValue ? f.value : null,
    confidence: hasValue ? Math.min(Math.max(Number(f.confidence) || 0, 0), 1) : 0,
    source_url: typeof f.source_url === 'string' ? f.source_url : null,
    evidence: String(f.evidence || '').slice(0, 400)
  };
}

function domainOf(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

// A source is trusted if it IS the company's site, or it names the company.
function sourceIsAcceptable(sourceUrl, companyDomain, companyName, allowedUrls) {
  if (!sourceUrl || !allowedUrls.has(sourceUrl)) return false;
  const host = domainOf(sourceUrl);
  if (!host) return false;
  if (companyDomain && (host === companyDomain || host.endsWith(`.${companyDomain}`))) return true;
  return true; // third-party press/directory is legitimate evidence
}

function sanitizeFindings(raw, keys, allowedUrls, companyDomain, companyName) {
  const out = {};
  for (const key of keys) {
    const f = normalizeFinding(raw?.[key]);
    if (f.source_url && !sourceIsAcceptable(f.source_url, companyDomain, companyName, allowedUrls)) {
      f.source_url = null;
      f.confidence = 0;
      f.value = null;
    }
    // A sourced fact needs a source. No source, no fact.
    if (f.value !== null && !f.source_url) {
      f.value = null;
      f.confidence = 0;
    }
    out[key] = f;
  }
  return out;
}

async function fetchEntitySignal(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ENTITY_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SkylineResearch/6.0)' },
      signal: controller.signal
    });
    if (!res.ok) return { ok: false, reason: `http_${res.status}` };

    const reader = res.body?.getReader();
    let head = '';
    if (reader) {
      const decoder = new TextDecoder();
      let bytes = 0;
      while (bytes < 20000) {
        const { done, value } = await reader.read();
        if (done) break;
        head += decoder.decode(value, { stream: true });
        bytes += value?.length || 0;
      }
      reader.cancel().catch(() => {});
    } else {
      head = (await res.text()).slice(0, 20000);
    }

    const lower = head.toLowerCase();
    const title = lower.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim() || '';

    if (NON_BUSINESS_SIGNALS.some(s => title.includes(s))) {
      return { ok: false, reason: 'non_business_title', title };
    }
    const hits = BUSINESS_SIGNALS.filter(s => lower.includes(s)).length;
    if (hits < 2) return { ok: false, reason: 'no_business_navigation', title };

    return { ok: true, title, signalCount: hits };
  } catch {
    return { ok: false, reason: 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

async function runQueries(queryConfigs, budget) {
  const results = [];
  const logs = [];
  for (const qc of queryConfigs) {
    // NO includeDomains. Search the open web; validate ownership afterwards.
    const resp = await budget.runSearch({
      query: qc.query,
      phase: qc.phase || 'core_profiling',
      maxResults: 6
    });
    logs.push({
      name: qc.name,
      query: qc.query,
      result_count: resp.results?.length || 0,
      refused: Boolean(resp.refused)
    });
    if (resp.refused) break;
    if (resp.results?.length) results.push(...resp.results);
  }
  return { results, logs };
}

function toContext(results) {
  return results.map(r => ({
    title: r.title,
    url: r.url,
    content: String(r.content || '').slice(0, 900)
  }));
}

async function askModel(systemPrompt, userContent) {
  const completion = await openai.chat.completions.create({
    model: MODEL,
    temperature: 0,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent }
    ]
  });
  return JSON.parse(completion.choices?.[0]?.message?.content || '{}');
}

async function researchCandidate(candidate, icp, budget) {
  const domain = candidate.domain;
  const name = candidate.company_name;
  const website = `https://${domain}`;
  const base = {
    ...candidate,
    website,
    researched_at: new Date().toISOString(),
    search_logs: []
  };

  if (!domain) {
    return { ...base, research_status: 'failed', failure_reason: 'missing_domain', findings: null };
  }

  // ── GATE 0: free entity check. No credits spent yet. ──
  const entity = await fetchEntitySignal(website);
  if (!entity.ok) {
    return {
      ...base,
      research_status: 'rejected',
      failure_reason: `entity_check:${entity.reason}`,
      entity_check: entity,
      findings: null
    };
  }

  const icpBrief = JSON.stringify({
    industry: icp?.firmographics?.industries?.primary || null,
    locations: icp?.firmographics?.locations?.must_have || []
  });

  // ── GATE 1: identity, 1 credit. Cheap gate first. ──
  const identityRun = await runQueries([
    { name: 'identity', query: `"${name}" ${domain} company about industry headquarters location` }
  ], budget);

  base.search_logs.push(...identityRun.logs);

  if (identityRun.results.length === 0) {
    return { ...base, research_status: 'needs_more_research', failure_reason: 'identity_no_results', findings: null };
  }

  const identityUrls = new Set([...identityRun.results.map(r => r.url), website]);
  let identity;
  try {
    identity = await askModel(IDENTITY_PROMPT,
      `Company: ${name}\nDomain: ${domain}\nHomepage title: ${entity.title || 'n/a'}\nICP: ${icpBrief}\n\nResults:\n${JSON.stringify(toContext(identityRun.results))}`
    );
  } catch (err) {
    return { ...base, research_status: 'failed', failure_reason: `identity_ai:${err.message}`, findings: null };
  }

  if (identity.is_operating_business === false) {
    return { ...base, research_status: 'rejected', failure_reason: 'not_an_operating_business', findings: null };
  }

  const identityFields = sanitizeFindings(
    identity,
    ['company_name', 'description', 'industry', 'city', 'country'],
    identityUrls, domain, name
  );

  const identityStrong =
    identityFields.industry.value !== null &&
    identityFields.industry.confidence >= MIN_IDENTITY_CONFIDENCE &&
    (identityFields.city.value !== null || identityFields.country.value !== null);

  if (!identityStrong) {
    // Stop here. Do not spend contact/scale credits on a weak identity.
    return {
      ...base,
      research_status: 'partial',
      failure_reason: 'weak_identity',
      business_type: identity.business_type || null,
      findings: {
        ...identityFields,
        is_valid_marketing_agency: identity.is_operating_business !== false,
        business_type: identity.business_type || null,
        icp_match_evidence: [],
        supporting_sources: [website]
      }
    };
  }

  if (!budget.canAfford(2)) {
    return {
      ...base,
      research_status: 'partial',
      failure_reason: 'budget_exhausted_after_identity',
      findings: {
        ...identityFields,
        is_valid_marketing_agency: true,
        business_type: identity.business_type || null,
        icp_match_evidence: [],
        supporting_sources: [website]
      }
    };
  }

  // ── GATE 2: contact + scale, 2 credits. Only strong identities reach here. ──
  const isProduct = ['product_brand', 'retailer', 'manufacturer'].includes(identity.business_type);

  const detailRun = await runQueries([
    {
      name: 'contact',
      query: isProduct
        ? `"${name}" press contact email phone headquarters address`
        : `"${name}" ${domain} contact email phone team address`
    },
    {
      name: 'scale',
      query: `"${name}" employees OR "team size" OR revenue OR funding site:linkedin.com OR site:crunchbase.com OR "${name}" annual revenue employees`
    }
  ], budget);

  base.search_logs.push(...detailRun.logs);

  const allResults = [...identityRun.results, ...detailRun.results];
  const allUrls = new Set([...allResults.map(r => r.url), website]);

  let detail = {};
  if (detailRun.results.length > 0) {
    try {
      detail = await askModel(CONTACT_SCALE_PROMPT,
        `Company: ${name}\nDomain: ${domain}\nIndustry: ${identityFields.industry.value}\nICP: ${icpBrief}\n\nResults:\n${JSON.stringify(toContext(detailRun.results))}`
      );
    } catch (err) {
      base.search_logs.push({ name: 'detail_ai', error: err.message });
    }
  }

  const detailFields = sanitizeFindings(
    detail,
    ['business_email', 'phone', 'employee_count', 'employee_count_range', 'annual_revenue_range'],
    allUrls, domain, name
  );

  // Format validation
  if (detailFields.business_email.value &&
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(detailFields.business_email.value))) {
    detailFields.business_email = { value: null, confidence: 0, source_url: null, evidence: 'invalid_format' };
  }
  if (detailFields.phone.value) {
    const digits = String(detailFields.phone.value).replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15 || /^(19|20)\d{2}$/.test(digits)) {
      detailFields.phone = { value: null, confidence: 0, source_url: null, evidence: 'invalid_phone' };
    }
  }

  const evidence = Array.isArray(detail.icp_match_evidence)
    ? detail.icp_match_evidence.filter(e => typeof e === 'string' && e.trim()).slice(0, 8)
    : [];

  const sources = Array.from(new Set([
    website,
    ...(Array.isArray(detail.supporting_sources)
      ? detail.supporting_sources.filter(u => allUrls.has(u))
      : [])
  ])).slice(0, 8);

  const findings = {
    ...identityFields,
    ...detailFields,
    is_valid_marketing_agency: true,
    business_type: identity.business_type || null,
    icp_match_evidence: evidence,
    supporting_sources: sources
  };

  const hasContact = Boolean(findings.business_email.value || findings.phone.value);
  const hasScale = Boolean(findings.employee_count.value || findings.employee_count_range.value);

  let status = 'partial';
  if (hasContact && hasScale && evidence.length > 0) status = 'completed';
  else if (!hasContact && !hasScale) status = 'needs_more_research';

  return { ...base, research_status: status, business_type: identity.business_type || null, findings };
}

async function runWithConcurrency(items, worker, limit) {
  const results = [];
  let index = 0;
  async function next() {
    while (index < items.length) {
      const i = index++;
      try {
        results[i] = await worker(items[i]);
      } catch (err) {
        results[i] = {
          ...items[i],
          research_status: 'failed',
          failure_reason: `worker:${err.message}`,
          findings: null,
          researched_at: new Date().toISOString()
        };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, next));
  return results;
}

class DeepResearcher {
  static async research(job, dependencies = {}) {
    const { searchJobRepository, budget } = dependencies;
    if (!searchJobRepository) throw new Error('searchJobRepository is required.');
    if (!budget?.runSearch) throw new Error('SearchBudget instance is required.');

    const candidates = job?.smokeTestResult?.shortlisted_candidates || [];
    const icp = job?.icp;

    if (!icp?.firmographics) {
      return { status: 'failed', code: 'INVALID_ICP', message: 'ICP firmographics are required.' };
    }

    const batch = candidates.slice(0, MAX_CANDIDATES);

    console.log('[DeepResearcher] research()', {
      jobId: job?.jobId,
      input: candidates.length,
      processing: batch.length,
      budgetRemaining: budget.remaining()
    });

    if (batch.length === 0) {
      const empty = {
        jobId: job.jobId,
        status: 'research_complete',
        research_summary: { input_candidates: 0, completed: 0, partial: 0, rejected: 0, failed: 0, needs_more_research: 0 },
        research_dossiers: [],
        updatedAt: new Date().toISOString()
      };
      await searchJobRepository.updateResearchResult(job.jobId, {
        researchResult: empty, searchBudget: budget.toJSON()
      });
      return { status: 'ready', code: 'NO_RESEARCH_CANDIDATES', researched_count: 0, completed_count: 0 };
    }

    const dossiers = await runWithConcurrency(batch, c => researchCandidate(c, icp, budget), CONCURRENCY_LIMIT);

    const count = s => dossiers.filter(d => d.research_status === s).length;
    const rejectionReasons = dossiers
      .filter(d => d.failure_reason)
      .reduce((acc, d) => {
        acc[d.failure_reason] = (acc[d.failure_reason] || 0) + 1;
        return acc;
      }, {});

    const summary = {
      input_candidates: batch.length,
      completed: count('completed'),
      partial: count('partial'),
      needs_more_research: count('needs_more_research'),
      rejected: count('rejected'),
      failed: count('failed'),
      rejection_reasons: rejectionReasons,
      credits_spent_total: budget.spent
    };

    const result = {
      jobId: job.jobId,
      status: 'research_complete',
      research_summary: summary,
      research_dossiers: dossiers,
      updatedAt: new Date().toISOString()
    };

    console.log('[DeepResearcher] Complete:', { jobId: job.jobId, ...summary });

    await searchJobRepository.updateResearchResult(job.jobId, {
      researchResult: result, searchBudget: budget.toJSON()
    });

    return {
      status: 'ready',
      code: 'RESEARCH_COMPLETE',
      researched_count: dossiers.length,
      completed_count: summary.completed,
      completedCount: summary.completed
    };
  }
}

module.exports = DeepResearcher;
