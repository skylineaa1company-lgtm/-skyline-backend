// ContactRescue.js
// v7 — decision_maker_profile_url with tiered proof.
//   Accepts LinkedIn /in/, company team page, or third-party press/speaker URL.
//   Emits decision_maker_proof_tier so the agency sees which proof they got.
//   decision_maker_linkedin retained as optional metadata when tier 1 found.
'use strict';

const OpenAI = require('openai');
const dns = require('node:dns/promises');

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const MODEL = 'gpt-4o-mini';

const TOP_N = 14;
const RESERVE_N = 12;
const CONCURRENCY_LIMIT = 3;
const MAX_CONTACT_SEARCHES = 4;

const ROLE_PREFIXES = new Set([
  'info', 'support', 'contact', 'hello', 'admin', 'office', 'enquiries',
  'inquiries', 'sales', 'hi', 'hey', 'team', 'mail', 'reception',
  'help', 'service', 'services', 'billing', 'accounts', 'press',
  'media', 'marketing', 'careers', 'jobs', 'hr', 'legal', 'privacy',
  'noreply', 'no-reply', 'donotreply', 'webmaster', 'postmaster'
]);

const JUNK_EMAIL_DOMAINS = [
  'example.com', 'sentry.io', 'wixpress.com', 'domain.com', 'email.com',
  'yourdomain.com', 'sentry-next.wixpress.com', 'godaddy.com', 'schema.org'
];

const PERSONAL_EMAIL_DOMAINS = [
  'gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'aol.com', 'mail.ru', 'icloud.com'
];

const SENIORITY_MAP = [
  { match: ['ceo', 'chief executive', 'president', 'owner'], seniority: 'c_level' },
  { match: ['founder', 'co-founder', 'cofounder'], seniority: 'founder' },
  { match: ['managing director', 'managing partner', 'principal'], seniority: 'director' },
  { match: ['director', 'head of', 'vp', 'vice president'], seniority: 'director' },
  { match: ['manager', 'lead'], seniority: 'manager' }
];

function isValidEmail(v) {
  return typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.trim());
}

function isJunkEmail(email) {
  const lower = String(email || '').toLowerCase().trim();
  const parts = lower.split('@');
  if (parts.length !== 2) return true;
  const [local, domain] = parts;
  if (JUNK_EMAIL_DOMAINS.some(d => domain.includes(d))) return true;
  if (/^[0-9a-f]{12,}$/i.test(local)) return true;
  if (lower.includes('***') || lower.includes('example')) return true;
  if (/\.(png|jpg|jpeg|gif|svg|webp|css|js)$/i.test(lower)) return true;
  return false;
}

function isRoleBased(email) {
  const local = String(email || '').split('@')[0].toLowerCase();
  return ROLE_PREFIXES.has(local);
}

function isPersonalDomain(email) {
  const domain = String(email || '').split('@')[1]?.toLowerCase() || '';
  return PERSONAL_EMAIL_DOMAINS.some(d => domain === d);
}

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

function extractEmails(text) {
  if (typeof text !== 'string') return [];
  const decoded = text
    .replace(/\s*\[\s*at\s*\]\s*/gi, '@')
    .replace(/\s*\(\s*at\s*\)\s*/gi, '@')
    .replace(/\s*\[\s*dot\s*\]\s*/gi, '.')
    .replace(/\s*\(\s*dot\s*\)\s*/gi, '.')
    .replace(/\s+at\s+(?=[a-z0-9-]+\s+dot\s+)/gi, '@')
    .replace(/\s+dot\s+(?=[a-z]{2,})/gi, '.');
  const matches = decoded.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
  return Array.from(new Set(
    matches.map(e => e.toLowerCase().trim()).filter(isValidEmail).filter(e => !isJunkEmail(e))
  ));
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
  return emails
    .filter(e => !isPersonalDomain(e))
    .map(e => {
      const domain = e.split('@')[1] || '';
      const onDomain = companyDomain && (domain === companyDomain || domain.endsWith(`.${companyDomain}`));
      const named = !isRoleBased(e);
      let score = 0;
      if (onDomain) score += 40;
      if (named) score += 30;
      return { email: e, onDomain, named, score };
    })
    .sort((a, b) => b.score - a.score);
}

function emailConfidence(entry, sourceUrl, companyDomain) {
  let score = 0.35;
  if (entry.onDomain) score += 0.3;
  if (entry.named) score += 0.2;
  const srcHost = (() => { try { return new URL(sourceUrl).hostname.replace(/^www\./, ''); } catch { return ''; } })();
  if (companyDomain && srcHost.includes(companyDomain)) score += 0.15;
  return Number(Math.min(score, 1).toFixed(2));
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
  if (!url || typeof url !== 'string') return null;
  const s = url.trim();
  if (!/^https?:\/\//i.test(s)) return null;
  if (/^https?:\/\/([a-z]{2,3}\.)?linkedin\.com\/in\//i.test(s)) return 'linkedin';

  let host = null;
  try { host = new URL(s).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; }
  if (!host) return null;

  const cd = String(companyDomain || '').toLowerCase().replace(/^www\./, '');
  if (cd && (host === cd || host.endsWith(`.${cd}`))) return 'company_team_page';

  // Reject obvious non-profile aggregators as third-party proof.
  const badHosts = ['facebook.com', 'instagram.com', 'twitter.com', 'x.com', 'pinterest.com', 'youtube.com'];
  if (badHosts.some(h => host === h || host.endsWith(`.${h}`))) return null;

  return 'third_party';
}

function emptyContacts() {
  return {
    email: null, email_status: 'not_found', email_confidence_score: 0, email_source_url: null,
    phone: null, phone_status: 'not_found', phone_confidence_score: 0, phone_source_url: null,
    searches_used: 0
  };
}

async function huntContacts(dossier, budget) {
  const findings = dossier.findings || {};
  const domain = dossier.domain;
  const name = dossier.company_name;
  const city = findings.city?.value || '';
  const isProduct = ['product_brand', 'retailer', 'manufacturer'].includes(dossier.business_type);

  const out = emptyContacts();

  if (findings.business_email?.value && findings.business_email?.source_url) {
    const e = String(findings.business_email.value).toLowerCase();
    if (isValidEmail(e) && !isJunkEmail(e) && !isPersonalDomain(e)) {
      out.email = e;
      out.email_status = isRoleBased(e) ? 'role_based' : 'named_verified';
      out.email_confidence_score = findings.business_email.confidence || 0.7;
      out.email_source_url = findings.business_email.source_url;
    }
  }
  if (findings.phone?.value && findings.phone?.source_url) {
    out.phone = String(findings.phone.value).trim();
    out.phone_status = 'verified';
    out.phone_confidence_score = findings.phone.confidence || 0.7;
    out.phone_source_url = findings.phone.source_url;
  }

  const wantNamed = !out.email || out.email_status === 'role_based';
  if (!wantNamed && out.phone) return out;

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
    const needEmail = !out.email || out.email_status === 'role_based';
    if (!needEmail && out.phone) break;
    if (!budget.canAfford(1)) break;

    const resp = await budget.runSearch({
      query: step.q, phase: 'contact_rescue', includeDomains: step.dom, maxResults: 6
    });
    if (resp.refused) break;
    if (resp.ok) out.searches_used++;

    for (const r of resp.results || []) {
      const blob = [r.title, r.content, r.url].filter(Boolean).join('\n');

      if (!out.email || out.email_status === 'role_based') {
        const ranked = rankEmails(extractEmails(blob), domain);
        for (const entry of ranked) {
          if (out.email_status === 'named_verified') break;
          if (entry.named || !out.email) {
            const emailDomain = entry.email.split('@')[1];
            if (!(await hasMx(emailDomain))) continue;
            const better = !out.email || (entry.named && out.email_status === 'role_based');
            if (better) {
              out.email = entry.email;
              out.email_status = entry.named ? 'named_verified' : 'role_based';
              out.email_confidence_score = emailConfidence(entry, r.url, domain);
              out.email_source_url = r.url || null;
            }
            break;
          }
        }
      }

      if (!out.phone) {
        const phones = extractPhones(blob);
        if (phones.length) {
          out.phone = phones[0];
          out.phone_status = 'verified';
          out.phone_confidence_score = 0.7;
          out.phone_source_url = r.url || null;
        }
      }
    }
  }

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
  if (f.business_email?.value) s += 6;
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
    const dm = await huntDecisionMaker(dossier, budget);
    return {
      ...reserve,
      decision_maker_name: dm.decision_maker_name,
      decision_maker_title: dm.decision_maker_title,
      decision_maker_seniority: dm.decision_maker_seniority,
      decision_maker_profile_url: dm.decision_maker_profile_url,
      decision_maker_proof_tier: dm.decision_maker_proof_tier,
      decision_maker_linkedin: dm.decision_maker_linkedin,
      decision_maker_status: dm.decision_maker_status,
      decision_maker_source_url: dm.decision_maker_source_url,
      searches_used: (reserve.searches_used || 0) + dm.searches_used,
      is_reserve: false,
      promoted: true
    };
  }
}

module.exports = ContactRescue;
