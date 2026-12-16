// ContactRescue.js
// v7 — decision_maker_profile_url with tiered proof.
//   Accepts LinkedIn /in/, company team page, or third-party press/speaker URL.
//   Emits decision_maker_proof_tier so the agency sees which proof they got.
//   decision_maker_linkedin retained as optional metadata when tier 1 found.
'use strict';

const OpenAI = require('openai');
const dns = require('node:dns/promises');
const EmailHygiene = require('./EmailHygiene');
const FieldContract = require('./FieldContract');

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const MODEL = 'gpt-4o-mini';

const TOP_N = 14;
const RESERVE_N = 12;
const CONCURRENCY_LIMIT = 3;
const MAX_CONTACT_SEARCHES = 4;

const SENIORITY_MAP = [
  { match: ['ceo', 'chief executive', 'president', 'owner'], seniority: 'c_level' },
  { match: ['founder', 'co-founder', 'cofounder'], seniority: 'founder' },
  { match: ['managing director', 'managing partner', 'principal'], seniority: 'director' },
  { match: ['director', 'head of', 'vp', 'vice president'], seniority: 'director' },
  { match: ['manager', 'lead'], seniority: 'manager' }
];

const mxCache = new Map();
async function hasMx(domain) {
  if (mxCache.has(domain)) return mxCache.get(domain);
  let ok = false;
  try {
    const records = await dns.resolveMx(domain);
    ok = Array.isArray(records) && records.length > 0;
  } catch {
    ok = false;
  }
  mxCache.set(domain, ok);
  return ok;
}

function extractEmails(text, companyDomain) {
  return EmailHygiene.extractEmails(text, {
    companyDomain: companyDomain || undefined,
    requireDomainMatch: Boolean(companyDomain),
    allowPersonal: false
  });
}

function excerptForEmail(text, email, companyDomain) {
  return EmailHygiene.evidenceExcerpt(text, email, { companyDomain, requireDomainMatch: Boolean(companyDomain), allowPersonal: false });
}

function isOfficialSource(sourceUrl, companyDomain) {
  try {
    const parsed = new URL(sourceUrl);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return false;
    return EmailHygiene.domainMatches(parsed.hostname, companyDomain);
  } catch { return false; }
}

function extractPhones(text) {
  if (typeof text !== 'string') return [];
  const found = new Set();
  const patterns = [
    /(?:tel|phone|call|mob|mobile)\s*:?\s*(\+?[\d][\d\s().-]{7,18}\d)/gi,
    /href\s*=\s*["']tel:([^"']+)["']/gi,
    /\+\d{1,3}[\s.-]?\(?\d{1,4}\)?[\s.-]?\d{2,4}[\s.-]?\d{2,4}[\s.-]?\d{0,4}/g,
    /\(\d{3}\)\s*\d{3}[-.\s]?\d{4}/g
  ];
  for (const re of patterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const raw = (m[1] || m[0]).trim();
      const digits = raw.replace(/\D/g, '');
      if (digits.length < 8 || digits.length > 15) continue;
      if (/^(19|20)\d{2}$/.test(digits)) continue;
      if (/^(\d)\1+$/.test(digits)) continue;
      found.add(raw);
    }
  }
  return Array.from(found);
}

function rankEmails(emails, companyDomain) {
  const seen = new Set();
  return emails
    .map(raw => EmailHygiene.inspectEmail(raw, { companyDomain, requireDomainMatch: true, allowPersonal: false }))
    .filter(parsed => {
      if (!parsed.ok || seen.has(parsed.email)) return false;
      seen.add(parsed.email);
      return true;
    })
    .map(parsed => ({
      email: parsed.email,
      onDomain: true,
      named: parsed.kind !== 'role_based',
      score: parsed.kind === 'role_based' ? 40 : 70
    }))
    .sort((a, b) => b.score - a.score || a.email.localeCompare(b.email));
}

function emailConfidence(entry, sourceUrl, companyDomain) {
  const official = isOfficialSource(sourceUrl, companyDomain);
  if (entry.named) return official ? 0.95 : 0.8;
  return official ? 0.88 : 0.7;
}

function classifySeniority(title) {
  const lower = String(title || '').toLowerCase();
  for (const entry of SENIORITY_MAP) {
    if (entry.match.some(m => lower.includes(m))) return entry.seniority;
  }
  return 'unknown';
}

/**
 * Tiered proof classification for a decision-maker profile URL.
 * Returns 'linkedin' | 'company_team_page' | 'third_party' | null
 */
function classifyProofTier(url, companyDomain) {
  return FieldContract.classifyProfileProof(url, companyDomain);
}

function emptyContacts() {
  return {
    email: null, email_status: 'not_found', email_confidence_score: 0, email_source_url: null, email_evidence: null,
    email_hygiene_rejected: false, email_rejection_reasons: [],
    email_recovery_attempted: false, email_recovery_status: 'not_needed', email_recovery_searches: 0,
    phone: null, phone_status: 'not_found', phone_confidence_score: 0, phone_source_url: null,
    searches_used: 0
  };
}

// One exact, official-domain-only replacement search per company/dossier. The
// same deterministic query is also cached by SearchBudget, so later repair or
// reserve promotion cannot purchase it twice. Never synthesize an address.
async function recoverOfficialEmail(dossier, budget, options = {}) {
  const domain = EmailHygiene.normalizeDomain(dossier.domain);
  const query = EmailHygiene.companyEmailSearchQuery(domain);
  const result = { attempted: true, recovered: false, refused: false, searchesUsed: 0, reasons: [] };
  if (!query || !budget?.runSearch) return { ...result, refused: true, reasons: ['missing_company_domain'] };
  const resp = await budget.runSearch({ query, phase: 'contact_rescue', includeDomains: [domain], maxResults: 8, useCache: true });
  if (resp.refused) return { ...result, refused: true, reasons: [resp.reason || 'refused_budget'] };
  if (!resp.ok) return { ...result, reasons: ['search_failed'] };
  result.searchesUsed = resp.cached ? 0 : 1;

  const named = [], roles = [];
  const checkMx = options.checkMx || hasMx;
  for (const page of resp.results || []) {
    if (!page?.url || !isOfficialSource(page.url, domain)) continue;
    const text = [page.title, page.content, page.raw_content].filter(Boolean).join('\n');
    for (const raw of EmailHygiene.extractEmailCandidates(text)) {
      const parsed = EmailHygiene.parseEmailCandidate(raw, { companyDomain: domain, requireDomainMatch: true, allowPersonal: false });
      if (!parsed.ok) { result.reasons.push(parsed.reason); continue; }
      if (!(await checkMx(parsed.domain))) { result.reasons.push('no_mx'); continue; }
      const candidate = {
        email: parsed.email,
        email_status: parsed.kind === 'role_based' ? 'role_based' : 'named_verified',
        email_confidence_score: parsed.kind === 'role_based' ? 0.88 : 0.95,
        email_source_url: page.url,
        email_evidence: excerptForEmail(text, parsed.email, domain),
        source_type: 'official_company_domain'
      };
      if (!candidate.email_evidence) continue;
      if (parsed.kind === 'role_based') {
        if (!roles.some(c => c.email === candidate.email)) roles.push(candidate);
      } else {
        if (!named.some(c => c.email === candidate.email)) named.push(candidate);
      }
    }
    // Named-first within and across official results; never take a role inbox
    // from an early result when a later official page has a named contact.
  }
  const best = named[0] || roles[0];
  if (!best) return { ...result, reasons: [...new Set(result.reasons.length ? result.reasons : ['no_valid_official_email'])].slice(0, 8) };
  return { ...result, recovered: true, candidate: best, reasons: [...new Set(result.reasons)].slice(0, 8) };
}

async function huntContacts(dossier, budget, options = {}) {
  const findings = dossier.findings || {};
  const domain = EmailHygiene.normalizeDomain(dossier.domain);
  const name = dossier.company_name;
  const city = findings.city?.value || '';
  const isProduct = ['product_brand', 'retailer', 'manufacturer'].includes(dossier.business_type);
  const out = emptyContacts();
  const reasons = new Set(dossier.email_rejection_reasons || findings.business_email?.rejection_reasons || []);

  if (findings.business_email?.value && findings.business_email?.source_url) {
    const parsed = EmailHygiene.inspectEmail(findings.business_email.value, { companyDomain: domain, requireDomainMatch: true, allowPersonal: false });
    const groundedEvidence = parsed.ok ? EmailHygiene.evidenceExcerpt(findings.business_email.evidence || '', parsed.email, { companyDomain: domain, requireDomainMatch: true, allowPersonal: false }) : null;
    if (parsed.ok && groundedEvidence) {
      out.email = parsed.email;
      out.email_status = parsed.kind === 'role_based' ? 'role_based' : 'named_verified';
      out.email_confidence_score = Math.max(emailConfidence({ onDomain: true, named: out.email_status === 'named_verified' }, findings.business_email.source_url, domain), Number(findings.business_email.confidence) || 0);
      out.email_source_url = findings.business_email.source_url;
      out.email_evidence = groundedEvidence;
    } else reasons.add(parsed.ok ? 'missing_verbatim_evidence' : parsed.reason);
  }
  if (dossier.email_hygiene_rejected) out.email_hygiene_rejected = true;
  if (findings.phone?.value && findings.phone?.source_url) {
    out.phone = String(findings.phone.value).trim();
    out.phone_status = 'verified';
    out.phone_confidence_score = findings.phone.confidence || 0.7;
    out.phone_source_url = findings.phone.source_url;
  }

  // Valid existing named email + phone: no recovery or contact search spend.
  if (out.email && out.email_status === 'named_verified' && out.phone) {
    out.email_hygiene_rejected = reasons.size > 0;
    out.email_rejection_reasons = [...reasons].slice(0, 8);
    return out;
  }

  const alreadyAttempted = Boolean(dossier.email_recovery_attempted || dossier._emailRecoveryAttempted);
  if (!out.email && !alreadyAttempted) {
    const claimed = typeof budget?.claimCompanyEmailRecovery === 'function'
      ? budget.claimCompanyEmailRecovery(domain)
      : true;
    dossier._emailRecoveryAttempted = true;
    out.email_recovery_attempted = true;
    if (!claimed) {
      out.email_recovery_status = 'not_retried';
    } else {
      const recovery = await recoverOfficialEmail(dossier, budget, options);
      out.email_recovery_searches = recovery.searchesUsed;
      out.searches_used += recovery.searchesUsed;
      out.email_recovery_status = recovery.recovered ? 'recovered' : recovery.refused ? 'budget_refused' : 'not_found';
      recovery.reasons.forEach(reason => reasons.add(reason));
      if (recovery.recovered) Object.assign(out, recovery.candidate);
    }
    if (out.email && out.phone) {
      out.email_hygiene_rejected = reasons.size > 0;
      out.email_rejection_reasons = [...reasons].slice(0, 8);
      return out;
    }
  } else if (alreadyAttempted) {
    out.email_recovery_attempted = true;
    out.email_recovery_status = out.email ? 'already_recovered' : 'not_retried';
  }

  const hadInvalidClaim = out.email_hygiene_rejected || reasons.size > 0;
  // Persistent garbage gets the single dedicated attempt above, not another
  // four-query email retry loop. A phone-only lookup may still run when useful.
  const allowEmailLadder = !hadInvalidClaim;
  const ladder = isProduct
    ? [
        { q: `site:${domain} contact "press inquiries" "get in touch"`, dom: [domain] },
        { q: `"${name}" founder designer interview email contact`, dom: [] },
        { q: `"${name}" press release media contact "@${domain}"`, dom: [] },
        { q: `"${name}" ${city} phone number headquarters contact`, dom: [] }
      ]
    : [
        { q: `site:${domain} team leadership "our people" "meet the team"`, dom: [domain] },
        { q: `site:${domain} contact "tel:" "phone:" "get in touch"`, dom: [domain] },
        { q: `"${name}" founder CEO director email contact interview`, dom: [] },
        { q: `"${name}" ${city} phone number office contact`, dom: [] }
      ];

  for (const step of ladder.slice(0, MAX_CONTACT_SEARCHES)) {
    const needEmail = allowEmailLadder && (!out.email || out.email_status === 'role_based');
    if (!needEmail && out.phone) break;
    if (!budget.canAfford(1)) break;
    const resp = await budget.runSearch({ query: step.q, phase: 'contact_rescue', includeDomains: step.dom, maxResults: 6 });
    if (resp.refused) break;
    if (resp.ok && !resp.cached) out.searches_used++;
    for (const r of resp.results || []) {
      const blob = [r.title, r.content, r.raw_content, r.url].filter(Boolean).join('\n');
      if (needEmail) {
        for (const entry of rankEmails(extractEmails(blob, domain), domain)) {
          if (out.email_status === 'named_verified') break;
          if (!(await (options.checkMx || hasMx)(entry.email.split('@')[1]))) continue;
          if (!out.email || entry.named && out.email_status === 'role_based') {
            out.email = entry.email;
            out.email_status = entry.named ? 'named_verified' : 'role_based';
            out.email_confidence_score = emailConfidence(entry, r.url, domain);
            out.email_source_url = r.url || null;
            out.email_evidence = excerptForEmail(blob, entry.email, domain);
          }
          if (entry.named) break;
        }
      }
      if (!out.phone) {
        const phones = extractPhones(blob);
        if (phones.length) {
          out.phone = phones[0]; out.phone_status = 'verified'; out.phone_confidence_score = 0.7; out.phone_source_url = r.url || null;
        }
      }
    }
  }
  out.email_hygiene_rejected = reasons.size > 0;
  out.email_rejection_reasons = [...reasons].slice(0, 8);
  return out;
}

function emptyDecisionMaker() {
  return {
    decision_maker_name: null,
    decision_maker_title: null,
    decision_maker_seniority: null,
    decision_maker_profile_url: null,
    decision_maker_proof_tier: null,
    decision_maker_linkedin: null,       // optional metadata, tier 1 only
    decision_maker_status: 'not_found',
    decision_maker_source_url: null,
    searches_used: 0
  };
}

async function huntDecisionMaker(dossier, budget) {
  const out = emptyDecisionMaker();
  if (!budget.canAfford(1)) return out;

  const name = dossier.company_name;
  const domain = dossier.domain;

  // Three-rung ladder. Rung 1 LinkedIn, rung 2 own team page, rung 3 press/speaker.
  const ladder = [
    { q: `"${name}" CEO founder "managing director" site:linkedin.com/in`, dom: [], rung: 1 },
    { q: `site:${domain} team leadership founder "about us" director`, dom: [domain], rung: 2 },
    { q: `"${name}" founder CEO interview speaker profile`, dom: [], rung: 3 }
  ];

  for (const step of ladder) {
    // Stop once we have a name AND any acceptable proof URL.
    if (out.decision_maker_name && out.decision_maker_profile_url) break;
    if (!budget.canAfford(1)) break;

    const resp = await budget.runSearch({
      query: step.q, phase: 'decision_maker', includeDomains: step.dom, maxResults: 6
    });
    if (resp.refused) break;
    if (resp.ok) out.searches_used++;
    if (!resp.results?.length) continue;

    const allowed = new Set(resp.results.map(r => r.url));

    try {
      const completion = await openai.chat.completions.create({
        model: MODEL,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: `Identify ONE senior decision-maker at "${name}" (domain ${domain}).

Rules:
1. The person must be explicitly tied to this company in the results.
2. Senior role only: CEO, founder, owner, president, managing director,
   partner, principal, or a department head/director.
3. profile_url must be a URL that appears literally in the results and that
   identifies this person. Acceptable, in order of preference:
   a) a personal LinkedIn profile (linkedin.com/in/...)
   b) a page on ${domain} that shows this person (team, about, leadership)
   c) a third-party page naming this person and their role at this company
      (press article, conference speaker bio, author byline, interview)
   Company LinkedIn pages (/company/) are NOT acceptable.
   Social media profiles are NOT acceptable.
4. source_url must be one of the result URLs supporting the person.
5. If nothing qualifies, return nulls. Never guess a name or URL.

Return JSON only:
{"name":null,"title":null,"profile_url":null,"source_url":null}`
          },
          {
            role: 'user',
            content: `Company: ${name}\nDomain: ${domain}\n\nResults:\n${JSON.stringify(
              resp.results.map(r => ({ title: r.title, url: r.url, content: String(r.content || '').slice(0, 500) }))
            )}`
          }
        ]
      });

      const p = JSON.parse(completion.choices?.[0]?.message?.content || '{}');
      const personName = typeof p.name === 'string' && p.name.trim() ? p.name.trim() : null;
      const title = typeof p.title === 'string' && p.title.trim() ? p.title.trim() : null;

      let profileUrl = typeof p.profile_url === 'string' ? p.profile_url.trim() : null;
      if (profileUrl && !allowed.has(profileUrl)) {
        const match = resp.results.find(r => r.url && r.url.split('?')[0] === profileUrl.split('?')[0]);
        profileUrl = match ? match.url : null;
      }

      const sourceUrl = allowed.has(p.source_url) ? p.source_url : null;
      const tier = classifyProofTier(profileUrl, domain);

      if (personName && title && sourceUrl && tier) {
        const currentTier = out.decision_maker_proof_tier;
        const rank = { linkedin: 1, company_team_page: 2, third_party: 3 };
        const isBetter = !currentTier || rank[tier] < rank[currentTier];

        if (isBetter) {
          out.decision_maker_name = personName;
          out.decision_maker_title = title;
          out.decision_maker_seniority = classifySeniority(title);
          out.decision_maker_profile_url = profileUrl;
          out.decision_maker_proof_tier = tier;
          out.decision_maker_source_url = sourceUrl;
          out.decision_maker_status = 'verified';
          out.decision_maker_linkedin = tier === 'linkedin' ? profileUrl : null;
        }
      }
    } catch (err) {
      console.warn('[ContactRescue] DM parse failed:', err.message);
    }
  }

  return out;
}

async function rescueOne(dossier, budget) {
  const contacts = await huntContacts(dossier, budget);
  const dm = await huntDecisionMaker(dossier, budget);

  return {
    candidate_id: dossier.candidate_id || null,
    canonical_company_id: dossier.canonical_company_id || null,
    company_name: dossier.company_name,
    domain: dossier.domain,
    business_type: dossier.business_type || null,

    email: contacts.email,
    email_status: contacts.email_status,
    email_confidence_score: contacts.email_confidence_score,
    email_source_url: contacts.email_source_url,
    email_evidence: contacts.email_evidence,
    email_hygiene_rejected: contacts.email_hygiene_rejected,
    email_rejection_reasons: contacts.email_rejection_reasons,
    email_recovery_attempted: contacts.email_recovery_attempted,
    email_recovery_status: contacts.email_recovery_status,
    email_recovery_searches: contacts.email_recovery_searches,

    phone: contacts.phone,
    phone_status: contacts.phone_status,
    phone_confidence_score: contacts.phone_confidence_score,
    phone_source_url: contacts.phone_source_url,

    decision_maker_name: dm.decision_maker_name,
    decision_maker_title: dm.decision_maker_title,
    decision_maker_seniority: dm.decision_maker_seniority,
    decision_maker_profile_url: dm.decision_maker_profile_url,
    decision_maker_proof_tier: dm.decision_maker_proof_tier,
    decision_maker_linkedin: dm.decision_maker_linkedin,
    decision_maker_status: dm.decision_maker_status,
    decision_maker_source_url: dm.decision_maker_source_url,

    searches_used: contacts.searches_used + dm.searches_used,
    is_reserve: false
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
        console.error('[ContactRescue] worker failed:', err.message);
        results[i] = {
          candidate_id: items[i].candidate_id,
          company_name: items[i].company_name,
          domain: items[i].domain,
          ...emptyContacts(),
          ...emptyDecisionMaker(),
          searches_used: 0,
          is_reserve: false,
          error: err.message
        };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, next));
  return results;
}

function scoreDossier(d) {
  const f = d.findings || {};
  let s = 0;
  if (d.research_status === 'completed') s += 20;
  else if (d.research_status === 'partial') s += 8;
  if (f.industry?.value) s += 4;
  if (f.city?.value) s += 2;
  if (f.country?.value) s += 2;
  if (EmailHygiene.inspectEmail(f.business_email?.value, { companyDomain: d.domain, requireDomainMatch: true, allowPersonal: false }).ok) s += 6;
  if (f.phone?.value) s += 4;
  if (Array.isArray(f.service_lines?.value) && f.service_lines.value.length) s += 5;
  if (Array.isArray(f.key_clients?.value) && f.key_clients.value.length) s += 4;
  if (f.employee_count_range?.value) s += 1; // metadata only, small weight
  s += Math.min((f.icp_match_evidence || []).length, 4);
  return s;
}

class ContactRescue {
  static async rescue(job, dependencies = {}) {
    const { searchJobRepository, budget } = dependencies;
    if (!searchJobRepository) throw new Error('searchJobRepository is required.');
    if (!budget?.runSearch) throw new Error('SearchBudget instance is required.');

    const dossiers = job?.researchResult?.research_dossiers || [];

    const eligible = dossiers.filter(d =>
      d.company_name && d.domain &&
      d.findings &&
      d.findings.is_valid_marketing_agency !== false &&
      ['completed', 'partial'].includes(d.research_status)
    );

    const excluded = dossiers.length - eligible.length;
    const ranked = eligible.sort((a, b) => scoreDossier(b) - scoreDossier(a));
    const top = ranked.slice(0, TOP_N);
    const reserves = ranked.slice(TOP_N, TOP_N + RESERVE_N);

    console.log('[ContactRescue] rescue()', {
      jobId: job?.jobId,
      dossiers: dossiers.length,
      eligible: eligible.length,
      excludedNonCompanies: excluded,
      top: top.length,
      reserves: reserves.length,
      budgetRemaining: budget.remaining()
    });

    if (top.length === 0) {
      const empty = {
        jobId: job.jobId,
        status: 'rescue_complete',
        rescued_companies: [],
        reserve_companies: [],
        summary: { top: 0, reserves: 0, excluded_non_companies: excluded, searchesUsed: 0 },
        updatedAt: new Date().toISOString()
      };
      await searchJobRepository.updateContactRescueResult(job.jobId, {
        contactRescueResult: empty, searchBudget: budget.toJSON()
      });
      return { status: 'ready', code: 'NO_COMPANIES_TO_RESCUE', rescuedCount: 0, reserveCount: 0 };
    }

    const rescuedTop = await runWithConcurrency(top, d => rescueOne(d, budget), CONCURRENCY_LIMIT);

    const rescuedReserves = [];
    for (const dossier of reserves) {
      if (!budget.canAfford(2)) break;
      const contacts = await huntContacts(dossier, budget);
      rescuedReserves.push({
        candidate_id: dossier.candidate_id || null,
        company_name: dossier.company_name,
        domain: dossier.domain,
        business_type: dossier.business_type || null,
        ...contacts,
        ...emptyDecisionMaker(),
        is_reserve: true
      });
    }

    const searchesUsed =
      rescuedTop.reduce((s, c) => s + (c.searches_used || 0), 0) +
      rescuedReserves.reduce((s, c) => s + (c.searches_used || 0), 0);

    const tierCounts = rescuedTop.reduce((acc, c) => {
      const t = c.decision_maker_proof_tier;
      if (t) acc[t] = (acc[t] || 0) + 1;
      return acc;
    }, {});

    const summary = {
      top: rescuedTop.length,
      reserves: rescuedReserves.length,
      excluded_non_companies: excluded,
      namedEmailsFound: rescuedTop.filter(c => c.email_status === 'named_verified').length,
      roleBasedEmailsFound: rescuedTop.filter(c => c.email_status === 'role_based').length,
      emailRecoveriesAttempted: [...rescuedTop, ...rescuedReserves].filter(c => c.email_recovery_attempted).length,
      emailRecoveriesSucceeded: [...rescuedTop, ...rescuedReserves].filter(c => c.email_recovery_status === 'recovered').length,
      phonesFound: rescuedTop.filter(c => c.phone).length,
      decisionMakersFound: rescuedTop.filter(c => c.decision_maker_name).length,
      profileUrlsFound: rescuedTop.filter(c => c.decision_maker_profile_url).length,
      proof_tiers: tierCounts,
      searchesUsed,
      credits_spent_total: budget.spent
    };

    const result = {
      jobId: job.jobId,
      status: 'rescue_complete',
      rescued_companies: rescuedTop,
      reserve_companies: rescuedReserves,
      summary,
      updatedAt: new Date().toISOString()
    };

    console.log('[ContactRescue] Complete', { jobId: job.jobId, ...summary });

    await searchJobRepository.updateContactRescueResult(job.jobId, {
      contactRescueResult: result, searchBudget: budget.toJSON()
    });

    return {
      status: 'ready',
      code: 'CONTACT_RESCUE_COMPLETE',
      rescuedCount: rescuedTop.length,
      reserveCount: rescuedReserves.length
    };
  }

  static async promoteReserve(reserve, dossier, budget) {
    // Re-run contact hygiene as well as DM discovery. A reserve can carry a
    // previously rejected claim; promotion must never bypass email recovery.
    const contacts = await huntContacts({
      ...dossier,
      findings: {
        ...(dossier.findings || {}),
        business_email: reserve.email ? {
          value: reserve.email, source_url: reserve.email_source_url,
          confidence: reserve.email_confidence_score, evidence: reserve.email_evidence
        } : dossier.findings?.business_email,
        phone: reserve.phone ? {
          value: reserve.phone, source_url: reserve.phone_source_url,
          confidence: reserve.phone_confidence_score
        } : dossier.findings?.phone
      },
      email_hygiene_rejected: Boolean(reserve.email_hygiene_rejected || dossier.email_hygiene_rejected),
      email_rejection_reasons: reserve.email_rejection_reasons || dossier.email_rejection_reasons,
      email_recovery_attempted: Boolean(reserve.email_recovery_attempted)
    }, budget);
    const dm = await huntDecisionMaker(dossier, budget);
    return {
      ...reserve,
      ...contacts,
      decision_maker_name: dm.decision_maker_name,
      decision_maker_title: dm.decision_maker_title,
      decision_maker_seniority: dm.decision_maker_seniority,
      decision_maker_profile_url: dm.decision_maker_profile_url,
      decision_maker_proof_tier: dm.decision_maker_proof_tier,
      decision_maker_linkedin: dm.decision_maker_linkedin,
      decision_maker_status: dm.decision_maker_status,
      decision_maker_source_url: dm.decision_maker_source_url,
      searches_used: (reserve.searches_used || 0) + contacts.searches_used + dm.searches_used,
      is_reserve: false,
      promoted: true
    };
  }
}

ContactRescue._private = {
  huntContacts, recoverOfficialEmail, rankEmails, excerptForEmail, isOfficialSource, scoreDossier,
  validEmail: (email, domain) => EmailHygiene.isValidEmail(email, { companyDomain: domain, requireDomainMatch: true, allowPersonal: false })
};
module.exports = ContactRescue;
