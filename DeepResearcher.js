const { mapLimit } = require('./concurrency');
// DeepResearcher.js
// v7.2 — Detects tech_stack from the homepage HTML already fetched.
//   employee_count_range removed from extraction (replaced by tech_stack).
//   fetchEntitySignal returns headHtml; parseTechStack runs on it at zero cost.
//   Summary reports tech_stack_found so availability can be verified, not assumed.
'use strict';

const OpenAI = require('openai');
const FieldContract = require('./FieldContract');
const EmailHygiene = require('./EmailHygiene');
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const MODEL = 'gpt-4o-mini';

const CONCURRENCY_LIMIT = 4;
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

const IDENTITY_PROMPT = `You extract company identity AND service offerings from search results about ONE company.

RULES:
1. Only facts explicitly stated in the results. Never infer, never estimate.
2. Every field needs value, confidence (0-1), source_url, evidence (short quote).
3. If a fact is not stated, return value null and confidence 0.
4. is_operating_business is false if this is an article, list page, directory,
   association, trade show, school, or category page rather than a company.
5. business_type: "b2b_service" | "product_brand" | "retailer" | "manufacturer" | "other".
6. service_lines: the services or product categories this company OFFERS, taken
   from navigation menus, services pages, or homepage copy. Return an array of
   short strings (2-4 words each). Examples for an agency: ["Brand Strategy",
   "Web Design", "SEO", "Paid Media"]. For a clothing brand: ["Menswear",
   "Denim", "Accessories"]. Only include what is literally listed. Do NOT
   invent services they might plausibly offer. Max 12 items.

Return JSON only:
{
  "is_operating_business": true,
  "business_type": "b2b_service",
  "company_name": {"value":null,"confidence":0,"source_url":null,"evidence":""},
  "description": {...},
  "industry": {...},
  "city": {...},
  "country": {...},
  "service_lines": {"value":[],"confidence":0,"source_url":null,"evidence":""}
}`;

const DETAIL_PROMPT = `You extract contact details and client evidence from search results about ONE company.

RULES:
1. Only facts explicitly stated. NEVER estimate.
2. business_email: only an address literally shown in the results.
3. phone: only a number labelled tel/phone/call. Never a date, ID or postcode.
4. key_clients: named organisations this company has worked with or supplies.
   Sources: case studies, testimonial sections, "trusted by" strips, client logos
   with alt text, stockist lists, retail partner lists, press mentions naming a
   partnership. Return an array of objects: [{"name":"...","kind":"client"}].
   kind must be one of: "client", "stockist", "retail_partner", "press_mention".
   For a product brand or retailer, stockists and retail partners count as valid
   client evidence. Only include names literally present. Never guess. Max 10.
5. founded_year: ONLY if a founding year is explicitly stated. Optional metadata.
6. Every field needs value, confidence, source_url, evidence.
7. Do NOT extract revenue or employee counts. Those fields do not exist in this contract.

Return JSON only:
{
  "business_email": {"value":null,"confidence":0,"source_url":null,"evidence":""},
  "phone": {...},
  "key_clients": {"value":[],"confidence":0,"source_url":null,"evidence":""},
  "founded_year": {...},
  "icp_match_evidence": ["short factual reasons this matches the ICP"],
  "supporting_sources": ["urls"]
}`;

function normalizeFinding(f) {
  if (!f || typeof f !== 'object') {
    return { value: null, confidence: 0, source_url: null, evidence: '' };
  }
  const v = f.value;
  const present = v !== null && v !== undefined && v !== '' &&
    !(Array.isArray(v) && v.length === 0);
  return {
    value: present ? v : null,
    confidence: present ? Math.min(Math.max(Number(f.confidence) || 0, 0), 1) : 0,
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

function sourceIsAcceptable(sourceUrl, allowedUrls) {
  if (!sourceUrl || !allowedUrls.has(sourceUrl)) return false;
  return Boolean(domainOf(sourceUrl));
}

function sanitizeFindings(raw, keys, allowedUrls) {
  const out = {};
  for (const key of keys) {
    const f = normalizeFinding(raw?.[key]);
    if (f.source_url && !sourceIsAcceptable(f.source_url, allowedUrls)) {
      f.source_url = null;
      f.confidence = 0;
      f.value = null;
    }
    if (f.value !== null && !f.source_url) {
      f.value = null;
      f.confidence = 0;
    }
    out[key] = f;
  }
  return out;
}

function officialResult(url, domain) {
  const host = domainOf(url);
  const expected = EmailHygiene.normalizeDomain(domain);
  return Boolean(host && expected && (host === expected || host.endsWith(`.${expected}`)));
}
function sourceExcerpt(text, raw, email, companyDomain) {
  return EmailHygiene.evidenceExcerpt(text, email, { companyDomain, requireDomainMatch: true, allowPersonal: false }) || '';
}

// Deterministically pre-scan every supplied result. AI may select only an
// address that appears in a supplied document; its source is re-attributed to
// the exact document containing the accepted candidate.
function groundBusinessEmail(aiFinding, results, companyDomain) {
  const domain = EmailHygiene.normalizeDomain(companyDomain);
  const rejectionReasons = new Set();
  const candidates = [];
  for (const result of Array.isArray(results) ? results : []) {
    if (!result?.url) continue;
    const text = [result.title, result.content, result.raw_content].filter(Boolean).join('\n');
    const official = officialResult(result.url, domain);
    for (const raw of EmailHygiene.extractEmailCandidates(text)) {
      const parsed = EmailHygiene.parseEmailCandidate(raw, { companyDomain: domain || undefined, requireDomainMatch: true, allowPersonal: false });
      if (!parsed.ok) {
        if (official) rejectionReasons.add(parsed.reason);
        continue;
      }
      const status = parsed.kind === 'role_based' ? 'role_based' : 'named_verified';
      candidates.push({
        value: parsed.email, status, official,
        confidence: status === 'named_verified' ? (official ? 0.95 : 0.8) : (official ? 0.88 : 0.7),
        source_url: result.url,
        evidence: sourceExcerpt(text, raw, parsed.email, domain)
      });
    }
  }
  candidates.sort((a, b) => Number(b.status === 'named_verified') - Number(a.status === 'named_verified') || Number(b.official) - Number(a.official) || b.confidence - a.confidence);

  const rawAi = aiFinding?.value;
  if (rawAi) {
    const parsed = EmailHygiene.inspectEmail(rawAi, { companyDomain: domain || undefined, requireDomainMatch: true, allowPersonal: false });
    if (!parsed.ok) rejectionReasons.add(parsed.reason);
    else {
      const exact = candidates.find(c => c.value === parsed.email && c.source_url === aiFinding.source_url)
        || candidates.find(c => c.value === parsed.email);
      if (exact) return { finding: { value: exact.value, confidence: Math.max(exact.confidence, Number(aiFinding.confidence) || 0), source_url: exact.source_url, evidence: exact.evidence }, rejectionReasons: [...rejectionReasons].slice(0, 8) };
      rejectionReasons.add('not_grounded_in_source');
    }
  }

  const best = candidates[0];
  if (best) {
    return {
      finding: { value: best.value, confidence: best.confidence, source_url: best.source_url, evidence: best.evidence },
      rejectionReasons: [...rejectionReasons].slice(0, 8)
    };
  }
  const reasons = [...rejectionReasons].slice(0, 8);
  return {
    finding: { value: null, confidence: 0, source_url: null, evidence: reasons.length ? `email_rejected:${reasons[0]}` : '' },
    rejectionReasons: reasons
  };
}

/**
 * Returns headHtml alongside signals. ProfileBuilder parses meta tags from it;
 * researchCandidate runs tech-stack detection on it. Zero extra HTTP requests.
 */
async function fetchEntitySignal(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ENTITY_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SkylineResearch/7.2)' },
      signal: controller.signal
    });
    if (!res.ok) return { ok: false, reason: `http_${res.status}`, headHtml: null };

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
      return { ok: false, reason: 'non_business_title', title, headHtml: head };
    }
    const hits = BUSINESS_SIGNALS.filter(s => lower.includes(s)).length;
    if (hits < 2) return { ok: false, reason: 'no_business_navigation', title, headHtml: head };

    return { ok: true, title, signalCount: hits, headHtml: head };
  } catch {
    return { ok: false, reason: 'unreachable', headHtml: null };
  } finally {
    clearTimeout(timer);
  }
}

async function runQueries(queryConfigs, budget) {
  const results = [];
  const logs = [];
  let stopped = false;
  await mapLimit(queryConfigs, 2, async (qc) => {
    if (stopped) return;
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
    if (resp.refused) { stopped = true; return; }
    if (resp.results?.length) results.push(...resp.results);
  });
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

async function researchCandidate(candidate, icp, budget, emit = () => {}, idx = 0, total = 0) {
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

  // GATE 0: free entity check — captures headHtml for enrichment + tech stack
  const entity = await fetchEntitySignal(website);
  if (!entity.ok) {
    return {
      ...base,
      research_status: 'rejected',
      failure_reason: `entity_check:${entity.reason}`,
      entity_check: { ok: false, reason: entity.reason, title: entity.title || null },
      findings: null
    };
  }

  // Zero-cost tech stack detection on the HTML we just fetched
  const techStack = FieldContract.parseTechStack(entity.headHtml);

  const icpBrief = JSON.stringify({
    industry: icp?.firmographics?.industries?.primary || null,
    locations: icp?.firmographics?.locations?.must_have || []
  });

  // GATE 1: identity + service_lines, 1 credit
  const identityRun = await runQueries([
    { name: 'identity', query: `"${name}" ${domain} services about company location` }
  ], budget);

  base.search_logs.push(...identityRun.logs);

  if (identityRun.results.length === 0) {
    return {
      ...base,
      research_status: 'needs_more_research',
      failure_reason: 'identity_no_results',
      tech_stack: techStack,
      homepage_head_html: entity.headHtml,
      findings: null
    };
  }

  const identityUrls = new Set([...identityRun.results.map(r => r.url), website]);
  let identity;
  try {
    emit({ index: idx, total, name: candidate.name || candidate.company_name || candidate.domain || 'Company', state: 'eval', message: 'Evaluating identity & fit' });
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
    ['company_name', 'description', 'industry', 'city', 'country', 'service_lines'],
    identityUrls
  );

  const identityStrong =
    identityFields.industry.value !== null &&
    identityFields.industry.confidence >= MIN_IDENTITY_CONFIDENCE &&
    (identityFields.city.value !== null || identityFields.country.value !== null);

  if (!identityStrong) {
    return {
      ...base,
      research_status: 'partial',
      failure_reason: 'weak_identity',
      business_type: identity.business_type || null,
      homepage_head_html: entity.headHtml,
      tech_stack: techStack,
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
      homepage_head_html: entity.headHtml,
      tech_stack: techStack,
      findings: {
        ...identityFields,
        is_valid_marketing_agency: true,
        business_type: identity.business_type || null,
        icp_match_evidence: [],
        supporting_sources: [website]
      }
    };
  }

  const isProduct = ['product_brand', 'retailer', 'manufacturer'].includes(identity.business_type);

  // GATE 2: contact + client evidence, 2 credits
  const detailRun = await runQueries([
    {
      name: 'contact',
      query: isProduct
        ? `"${name}" press contact email phone headquarters`
        : `"${name}" ${domain} contact email phone address`
    },
    {
      name: 'clients',
      query: isProduct
        ? `"${name}" stockists retailers stocked by partners`
        : `"${name}" case studies clients "trusted by" testimonials`,
      phase: 'client_hunt'
    }
  ], budget);

  base.search_logs.push(...detailRun.logs);

  const allResults = [...identityRun.results, ...detailRun.results];
  const allUrls = new Set([...allResults.map(r => r.url), website]);

  let detail = {};
  if (detailRun.results.length > 0) {
    try {
      emit({ index: idx, total, name: candidate.name || candidate.company_name || candidate.domain || 'Company', state: 'validating', message: 'Validating services, clients & contacts' });
      detail = await askModel(DETAIL_PROMPT,
        `Company: ${name}\nDomain: ${domain}\nIndustry: ${identityFields.industry.value}\nBusiness type: ${identity.business_type || 'unknown'}\nICP: ${icpBrief}\n\nResults:\n${JSON.stringify(toContext(detailRun.results))}`
      );
    } catch (err) {
      base.search_logs.push({ name: 'detail_ai', error: err.message });
    }
  }

  const detailFields = sanitizeFindings(
    detail,
    ['business_email', 'phone', 'key_clients', 'founded_year'],
    allUrls
  );

  const groundedEmail = groundBusinessEmail(detailFields.business_email, allResults, domain);
  detailFields.business_email = groundedEmail.finding;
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
  const hasServices = Array.isArray(findings.service_lines.value) && findings.service_lines.value.length > 0;
  const hasClients = Array.isArray(findings.key_clients.value) && findings.key_clients.value.length > 0;

  let status = 'partial';
  if (hasContact && hasServices && evidence.length > 0) status = 'completed';
  else if (!hasContact && !hasServices) status = 'needs_more_research';

  return {
    ...base,
    research_status: status,
    business_type: identity.business_type || null,
    email_hygiene_rejected: groundedEmail.rejectionReasons.length > 0,
    email_rejection_reasons: groundedEmail.rejectionReasons,
    has_clients: hasClients,
    homepage_head_html: entity.headHtml,
    tech_stack: techStack,
    findings
  };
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
    const { searchJobRepository, budget, progressEmitter } = dependencies;
    const emit = (d) => { try { if (progressEmitter && typeof progressEmitter.company === 'function') progressEmitter.company(d); } catch (_) {} };
    if (!searchJobRepository) throw new Error('searchJobRepository is required.');
    if (!budget?.runSearch) throw new Error('SearchBudget instance is required.');

    const candidates = job?.smokeTestResult?.shortlisted_candidates || [];
    const icp = job?.icp;

    if (!icp?.firmographics) {
      return { status: 'failed', code: 'INVALID_ICP', message: 'ICP firmographics are required.' };
    }

    // Smart yield: re-entrant — never re-research a company that already has a dossier.
    const priorDossiers = job?.researchResult?.research_dossiers || [];
    const doneIds = new Set(priorDossiers.map(d => d.candidate_id));
    const batch = candidates.filter(c => !doneIds.has(c.candidate_id)).slice(0, MAX_CANDIDATES);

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
        research_dossiers: priorDossiers,
        updatedAt: new Date().toISOString()
      };
      await searchJobRepository.updateResearchResult(job.jobId, {
        researchResult: empty, searchBudget: budget.toJSON()
      });
      return { status: 'ready', code: 'NO_RESEARCH_CANDIDATES', researched_count: 0, completed_count: 0 };
    }

    let companyCounter = 0;
    const nameOf = (c) => c.name || c.company_name || c.domain || 'Company';
    const dossiers = await runWithConcurrency(batch, async (c) => {
      const idx = ++companyCounter;
      const total = batch.length;
      emit({ index: idx, total, name: nameOf(c), state: 'searching', message: 'Searching the web' });
      const d = await researchCandidate(c, icp, budget, emit, idx, total);
      const fin = d.research_status === 'completed' ? 'done' : (d.research_status === 'partial' ? 'partial' : 'rejected');
      emit({
        index: idx, total, name: nameOf(c), state: fin,
        message: fin === 'done' ? 'Verified' : (fin === 'partial' ? 'Mostly verified' : 'Did not meet criteria'),
        chips: {
          site: Boolean(d.homepage_head_html || d.findings),
          phone: Boolean(d.findings?.phone?.value || d.findings?.phone_number?.value),
          email: Boolean(d.findings?.email?.value || d.findings?.email_address?.value)
        }
      });
      return d;
    }, CONCURRENCY_LIMIT);

    const mergedDossiers = [...priorDossiers, ...dossiers];

    const count = s => mergedDossiers.filter(d => d.research_status === s).length;
    const rejectionReasons = mergedDossiers
      .filter(d => d.failure_reason)
      .reduce((acc, d) => {
        acc[d.failure_reason] = (acc[d.failure_reason] || 0) + 1;
        return acc;
      }, {});

    const withServices = mergedDossiers.filter(d => Array.isArray(d.findings?.service_lines?.value) && d.findings.service_lines.value.length).length;
    const withClients = mergedDossiers.filter(d => Array.isArray(d.findings?.key_clients?.value) && d.findings.key_clients.value.length).length;
    const withHeadHtml = mergedDossiers.filter(d => d.homepage_head_html).length;

    // ── Tech stack availability — measures the claim instead of assuming it ──
    const withTechStack = mergedDossiers.filter(d => d.tech_stack && Array.isArray(d.tech_stack.all) && d.tech_stack.all.length).length;
    const techFrequency = {};
    const techByCategory = { cms: 0, analytics: 0, marketing: 0, framework: 0, commerce: 0, support: 0, infra: 0 };
    mergedDossiers.forEach(d => {
      if (!d.tech_stack) return;
      (d.tech_stack.all || []).forEach(label => {
        techFrequency[label] = (techFrequency[label] || 0) + 1;
      });
      Object.keys(techByCategory).forEach(cat => {
        if (Array.isArray(d.tech_stack[cat]) && d.tech_stack[cat].length) techByCategory[cat]++;
      });
    });
    const topTech = Object.entries(techFrequency).sort((a, b) => b[1] - a[1]).slice(0, 10);
    const techStackRate = mergedDossiers.length ? Math.round((withTechStack / mergedDossiers.length) * 100) : 0;

    const summary = {
      input_candidates: batch.length,
      completed: count('completed'),
      partial: count('partial'),
      needs_more_research: count('needs_more_research'),
      rejected: count('rejected'),
      failed: count('failed'),
      service_lines_found: withServices,
      key_clients_found: withClients,
      homepage_head_captured: withHeadHtml,
      tech_stack_found: withTechStack,
      tech_stack_rate_pct: techStackRate,
      tech_stack_by_category: techByCategory,
      top_technologies: topTech,
      rejection_reasons: rejectionReasons,
      credits_spent_total: budget.spent
    };

    const result = {
      jobId: job.jobId,
      status: 'research_complete',
      research_summary: summary,
      research_dossiers: mergedDossiers,
      updatedAt: new Date().toISOString()
    };

    console.log('[DeepResearcher] Complete:', { jobId: job.jobId, ...summary });
    console.log('[DeepResearcher] Tech stack coverage:', {
      found: withTechStack,
      of: dossiers.length,
      rate: `${techStackRate}%`,
      byCategory: techByCategory,
      top: topTech
    });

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

DeepResearcher._private = { groundBusinessEmail, researchCandidate, sanitizeFindings };
module.exports = DeepResearcher;
