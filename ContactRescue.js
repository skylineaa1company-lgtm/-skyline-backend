// ContactRescue.js
// Layer 7 of the Intelligence Pipeline: Contact & Decision-Maker Rescue.
// Operates ONLY on the ranked Top 10 (+ reserves for backfill).
// Budget: ≤20 email/phone hunts + ≤10 executive hunts = 30 credits max.
// ✅ Every Tavily call goes through SearchBudget. Never fabricates data.

'use strict';

const OpenAI = require('openai');

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
});

const MODEL = 'gpt-4o-mini';

const TOP_N = 10;
const RESERVE_N = 5;              // ranked reserves for the backfill loop
const MAX_CONTACT_SEARCHES = 2;   // per company
const MAX_EXEC_SEARCHES = 1;      // per company
const CONCURRENCY_LIMIT = 3;

const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

const PHONE_REGEXES = [
  /\+?\d{1,3}[\s.-]?\(?\d{2,4}\)?[\s.-]?\d{3,4}[\s.-]?\d{3,4}/g,
  /\(\d{3}\)\s*\d{3}[-.\s]?\d{4}/g
];

const JUNK_EMAIL_DOMAINS = [
  'example.com', 'sentry.io', 'wixpress.com', 'gmail.com',
  'yahoo.com', 'hotmail.com', 'outlook.com', 'aol.com',
  'mail.ru', 'domain.com', 'email.com', 'yourdomain.com'
];

const GENERIC_PREFIXES = [
  'info', 'support', 'contact', 'hello', 'admin',
  'office', 'enquiries', 'inquiries', 'sales', 'hi'
];

const EXEC_TITLES = [
  'ceo', 'chief executive', 'founder', 'co-founder', 'cofounder',
  'managing director', 'managing partner', 'owner', 'president',
  'principal', 'creative director', 'marketing director'
];

const SENIORITY_MAP = [
  { match: ['ceo', 'chief executive', 'president', 'owner'], seniority: 'c_level' },
  { match: ['founder', 'co-founder', 'cofounder'], seniority: 'founder' },
  { match: ['managing director', 'managing partner', 'principal'], seniority: 'director' },
  { match: ['director', 'head of'], seniority: 'director' },
  { match: ['manager', 'lead'], seniority: 'manager' }
];

function isValidEmail(value) {
  if (typeof value !== 'string') return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

function isJunkEmail(email) {
  if (!email || typeof email !== 'string') return true;
  const lower = email.toLowerCase().trim();
  const parts = lower.split('@');
  if (parts.length !== 2) return true;

  const [localPart, domain] = parts;

  if (JUNK_EMAIL_DOMAINS.some(d => domain.includes(d))) return true;
  if (/^[0-9a-f]{12,}$/i.test(localPart)) return true;
  if (lower.includes('******')) return true;

  return false;
}

function isGenericEmail(email) {
  const prefix = String(email || '').split('@')[0].toLowerCase();
  return GENERIC_PREFIXES.includes(prefix);
}

function extractEmails(text) {
  if (typeof text !== 'string') return [];
  const decoded = text
    .replace(/\s*\[\s*at\s*\]\s*/gi, '@')
    .replace(/\s*\(\s*at\s*\)\s*/gi, '@')
    .replace(/\s*\[\s*dot\s*\]\s*/gi, '.')
    .replace(/\s*\(\s*dot\s*\)\s*/gi, '.');

  const matches = decoded.match(EMAIL_REGEX) || [];

  return Array.from(new Set(
    matches
      .map(e => e.toLowerCase().trim())
      .filter(isValidEmail)
      .filter(e => !isJunkEmail(e))
  ));
}

function extractPhones(text) {
  if (typeof text !== 'string') return [];
  const found = new Set();

  for (const regex of PHONE_REGEXES) {
    regex.lastIndex = 0;
    const matches = text.match(regex) || [];
    for (const raw of matches) {
      const digits = raw.replace(/\D/g, '');
      if (digits.length >= 10 && digits.length <= 15) {
        found.add(raw.trim());
      }
    }
  }

  return Array.from(found);
}

function emailConfidence(email, sourceUrl, companyDomain) {
  if (!email) return 0;
  let score = 0.4; // found literally in a source

  const emailDomain = email.split('@')[1] || '';
  if (companyDomain && emailDomain.includes(companyDomain.replace(/^www\./, ''))) {
    score += 0.3; // on the company's own domain
  }
  if (sourceUrl && companyDomain && sourceUrl.includes(companyDomain)) {
    score += 0.2; // found on the company's own website
  }
  if (!isGenericEmail(email)) {
    score += 0.1; // named mailbox, not role-based
  }

  return Math.min(Number(score.toFixed(2)), 1);
}

function classifySeniority(title) {
  const lower = String(title || '').toLowerCase();
  for (const entry of SENIORITY_MAP) {
    if (entry.match.some(m => lower.includes(m))) {
      return entry.seniority;
    }
  }
  return 'unknown';
}

function pickBestEmail(emails, companyDomain) {
  if (emails.length === 0) return null;

  const onDomain = emails.filter(e =>
    companyDomain && (e.split('@')[1] || '').includes(companyDomain)
  );
  const named = onDomain.filter(e => !isGenericEmail(e));

  // Prefer: named on-domain > generic on-domain > any named > any
  return named[0] || onDomain[0] ||
    emails.find(e => !isGenericEmail(e)) || emails[0];
}

/**
 * Runs up to 2 metered contact hunts for one company.
 */
async function huntContacts(dossier, budget) {
  const findings = dossier.findings || {};
  const existingEmail = findings.business_email?.value || null;
  const existingPhone = findings.phone?.value || null;

  const result = {
    email: existingEmail,
    emailStatus: existingEmail
      ? (isGenericEmail(existingEmail) ? 'generic' : 'verified')
      : 'not_found',
    emailConfidence: existingEmail
      ? emailConfidence(existingEmail, findings.business_email?.source_url, dossier.domain)
      : 0,
    emailSourceUrl: findings.business_email?.source_url || null,
    phone: existingPhone,
    phoneStatus: existingPhone ? 'verified' : 'not_found',
    phoneConfidence: existingPhone ? 0.8 : 0,
    phoneSourceUrl: findings.phone?.source_url || null,
    searchesUsed: 0
  };

  if (result.email && result.phone) {
    return result; // nothing to rescue
  }

  const domain = dossier.domain;
  const name = dossier.company_name;

  const hunts = [];

  if (!result.email) {
    hunts.push({
      phase: 'contact_rescue',
      query: `site:${domain} email contact`,
      includeDomains: [domain]
    });
    hunts.push({
      phase: 'contact_rescue',
      query: `"${name}" press release media contact email`,
      includeDomains: []
    });
  } else if (!result.phone) {
    hunts.push({
      phase: 'contact_rescue',
      query: `site:${domain} phone call tel`,
      includeDomains: [domain]
    });
  }

  for (const hunt of hunts.slice(0, MAX_CONTACT_SEARCHES)) {
    if (result.email && result.phone) break;

    const response = await budget.runSearch({
      query: hunt.query,
      phase: hunt.phase,
      includeDomains: hunt.includeDomains,
      maxResults: 5
    });

    if (response.refused) break;
    if (response.ok) result.searchesUsed++;

    for (const r of response.results) {
      const content = [r.title, r.content, r.url].filter(Boolean).join('\n');

      if (!result.email) {
        const emails = extractEmails(content);
        const best = pickBestEmail(emails, domain);
        if (best) {
          result.email = best;
          result.emailStatus = isGenericEmail(best) ? 'generic' : 'verified';
          result.emailConfidence = emailConfidence(best, r.url, domain);
          result.emailSourceUrl = r.url || null;
        }
      }

      if (!result.phone) {
        const phones = extractPhones(content);
        if (phones.length > 0) {
          result.phone = phones[0];
          result.phoneStatus = 'verified';
          result.phoneConfidence = 0.7;
          result.phoneSourceUrl = r.url || null;
        }
      }
    }
  }

  return result;
}

/**
 * One metered executive hunt + AI parse for decision-maker fields.
 */
async function huntDecisionMaker(dossier, budget) {
  const empty = {
    name: null, title: null, seniority: 'not_publicly_available',
    linkedin: null, status: 'not_publicly_available',
    sourceUrl: null, searchesUsed: 0
  };

  const response = await budget.runSearch({
    query: `"${dossier.company_name}" CEO OR founder OR "managing director" site:linkedin.com`,
    phase: 'decision_maker',
    maxResults: 5
  });

  if (response.refused || !response.ok || response.results.length === 0) {
    return empty;
  }

  const context = response.results.map(r => ({
    title: r.title,
    url: r.url,
    content: (r.content || '').slice(0, 400)
  }));

  try {
    const completion = await openai.chat.completions.create({
      model: MODEL,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: `You identify the senior decision-maker of a company from search results.

RULES:
1. Only use people explicitly linked to "${dossier.company_name}" in the results.
2. The person must hold one of these roles: ${EXEC_TITLES.join(', ')}.
3. The LinkedIn URL must appear literally in the results AND be a personal profile (linkedin.com/in/...), not a company page.
4. If no qualifying person is found, return nulls. Never guess.

Return only valid JSON:
{
  "name": "string or null",
  "title": "string or null",
  "linkedin": "https://linkedin.com/in/... or null",
  "source_url": "the result URL supporting this, or null"
}`
        },
        {
          role: 'user',
          content: `Company: ${dossier.company_name}\n\nSearch results:\n${JSON.stringify(context)}`
        }
      ]
    });

    const parsed = JSON.parse(completion.choices?.[0]?.message?.content || '{}');

    const name = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : null;
    const title = typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : null;

    let linkedin = typeof parsed.linkedin === 'string' ? parsed.linkedin.trim() : null;
    if (linkedin && !/^https?:\/\/([a-z]{2,3}\.)?linkedin\.com\/in\//i.test(linkedin)) {
      linkedin = null; // company pages / malformed URLs rejected
    }

    const allowedUrls = new Set(response.results.map(r => r.url));
    const sourceUrl = allowedUrls.has(parsed.source_url) ? parsed.source_url : null;

    if (!name || !title) return { ...empty, searchesUsed: 1 };

    return {
      name,
      title,
      seniority: classifySeniority(title),
      linkedin,
      status: 'verified',
      sourceUrl,
      searchesUsed: 1
    };
  } catch (err) {
    console.warn('[ContactRescue] Exec parse failed:', err.message);
    return { ...empty, searchesUsed: 1 };
  }
}

async function rescueOne(dossier, budget) {
  const contacts = await huntContacts(dossier, budget);
  const exec = await huntDecisionMaker(dossier, budget);

  return {
    candidate_id: dossier.candidate_id || null,
    canonical_company_id: dossier.canonical_company_id || null,
    company_name: dossier.company_name,
    domain: dossier.domain,

    email: contacts.email,
    email_status: contacts.emailStatus,
    email_confidence_score: contacts.emailConfidence,
    email_source_url: contacts.emailSourceUrl,

    phone: contacts.phone,
    phone_status: contacts.phoneStatus,
    phone_confidence_score: contacts.phoneConfidence,
    phone_source_url: contacts.phoneSourceUrl,

    decision_maker_name: exec.name,
    decision_maker_title: exec.title,
    decision_maker_seniority: exec.seniority,
    decision_maker_linkedin: exec.linkedin,
    decision_maker_status: exec.status,
    decision_maker_source_url: exec.sourceUrl,

    searches_used: contacts.searchesUsed + exec.searchesUsed
  };
}

async function runWithConcurrency(items, worker, limit) {
  const results = [];
  let index = 0;

  async function runNext() {
    while (index < items.length) {
      const currentIndex = index++;
      results[currentIndex] = await worker(items[currentIndex]);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, runNext)
  );

  return results;
}

class ContactRescue {
  /**
   * @param {object} job
   * @param {object} dependencies
   * @param {object} dependencies.searchJobRepository
   * @param {SearchBudget} dependencies.budget  ← REQUIRED
   */
  static async rescue(job, dependencies = {}) {
    const { searchJobRepository, budget } = dependencies;

    if (!searchJobRepository) {
      throw new Error('searchJobRepository is required.');
    }
    if (!budget || typeof budget.runSearch !== 'function') {
      throw new Error('SearchBudget instance is required (v2 pipeline).');
    }

    const dossiers = job?.researchResult?.research_dossiers || [];

    // Rank dossiers: completed first, then by evidence richness.
    const rankable = dossiers.filter(d =>
      d.research_status === 'completed' || d.research_status === 'partial'
    );

    const scoreOf = d => {
      const f = d.findings || {};
      let s = d.research_status === 'completed' ? 10 : 0;
      if (f.business_email?.value) s += 3;
      if (f.phone?.value) s += 1;
      if (f.employee_count_range?.value || f.employee_count?.value) s += 1;
      if (f.annual_revenue_range?.value) s += 1;
      s += Math.min((f.icp_match_evidence || []).length, 3);
      return s;
    };

    const ranked = rankable.sort((a, b) => scoreOf(b) - scoreOf(a));

    const top = ranked.slice(0, TOP_N);
    const reserves = ranked.slice(TOP_N, TOP_N + RESERVE_N);

    console.log('[ContactRescue] rescue() called', {
      jobId: job?.jobId,
      dossiers: dossiers.length,
      top: top.length,
      reserves: reserves.length,
      budgetRemaining: budget.remaining()
    });

    if (top.length === 0) {
      const emptyResult = {
        jobId: job.jobId,
        status: 'rescue_complete',
        rescued_companies: [],
        reserve_companies: [],
        summary: { top: 0, reserves: 0, searchesUsed: 0 },
        updatedAt: new Date().toISOString()
      };

      await searchJobRepository.updateContactRescueResult(job.jobId, {
        contactRescueResult: emptyResult,
        searchBudget: budget.toJSON()
      });

      return { status: 'ready', code: 'NO_COMPANIES_TO_RESCUE', rescuedCount: 0 };
    }

    // Top 10 get the full treatment (contacts + exec).
    const rescuedTop = await runWithConcurrency(
      top,
      d => rescueOne(d, budget),
      CONCURRENCY_LIMIT
    );

    // Reserves get contact hunts ONLY if budget allows — no exec spend
    // until they're actually promoted by the backfill loop.
    const rescuedReserves = [];
    for (const reserve of reserves) {
      if (!budget.canAfford(2)) break;
      const contacts = await huntContacts(reserve, budget);
      rescuedReserves.push({
        candidate_id: reserve.candidate_id || null,
        company_name: reserve.company_name,
        domain: reserve.domain,
        email: contacts.email,
        email_status: contacts.emailStatus,
        email_confidence_score: contacts.emailConfidence,
        email_source_url: contacts.emailSourceUrl,
        phone: contacts.phone,
        phone_status: contacts.phoneStatus,
        phone_confidence_score: contacts.phoneConfidence,
        phone_source_url: contacts.phoneSourceUrl,
        decision_maker_name: null,
        decision_maker_title: null,
        decision_maker_seniority: 'not_publicly_available',
        decision_maker_linkedin: null,
        decision_maker_status: 'not_publicly_available',
        decision_maker_source_url: null,
        searches_used: contacts.searchesUsed,
        is_reserve: true
      });
    }

    const searchesUsed =
      rescuedTop.reduce((sum, c) => sum + (c.searches_used || 0), 0) +
      rescuedReserves.reduce((sum, c) => sum + (c.searches_used || 0), 0);

    const result = {
      jobId: job.jobId,
      status: 'rescue_complete',
      rescued_companies: rescuedTop,
      reserve_companies: rescuedReserves,
      summary: {
        top: rescuedTop.length,
        reserves: rescuedReserves.length,
        emailsFound: rescuedTop.filter(c => c.email).length,
        phonesFound: rescuedTop.filter(c => c.phone).length,
        decisionMakersFound: rescuedTop.filter(c => c.decision_maker_name).length,
        linkedinsFound: rescuedTop.filter(c => c.decision_maker_linkedin).length,
        searchesUsed,
        credits_spent_total: budget.spent
      },
      updatedAt: new Date().toISOString()
    };

    console.log('[ContactRescue] Complete', {
      jobId: job.jobId,
      ...result.summary
    });

    await searchJobRepository.updateContactRescueResult(job.jobId, {
      contactRescueResult: result,
      searchBudget: budget.toJSON()
    });

    return {
      status: 'ready',
      code: 'CONTACT_RESCUE_COMPLETE',
      rescuedCount: rescuedTop.length,
      reserveCount: rescuedReserves.length
    };
  }

  /**
   * Promotes a reserve into the Top 10 during backfill:
   * runs the exec hunt only now (1 credit), keeping spend lazy.
   */
  static async promoteReserve(reserve, dossier, budget) {
    const exec = await huntDecisionMaker(dossier, budget);
    return {
      ...reserve,
      decision_maker_name: exec.name,
      decision_maker_title: exec.title,
      decision_maker_seniority: exec.seniority,
      decision_maker_linkedin: exec.linkedin,
      decision_maker_status: exec.status,
      decision_maker_source_url: exec.sourceUrl,
      searches_used: (reserve.searches_used || 0) + exec.searchesUsed,
      is_reserve: false,
      promoted: true
    };
  }
}

module.exports = ContactRescue;
