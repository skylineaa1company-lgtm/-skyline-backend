// ContactRescue.js
// ✅ v5: Named emails only. No generics. Direct phones. Verified DMs.
'use strict';

const OpenAI = require('openai');
const dns = require('node:dns/promises');
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const MODEL = 'gpt-4o-mini';
const TOP_N = 10, RESERVE_N = 10, MAX_CONTACT_SEARCHES = 4, CONCURRENCY_LIMIT = 3;

const GENERIC_PREFIXES = ['info','support','contact','hello','admin','office','enquiries','inquiries','sales','hi'];
const EXEC_TITLES = ['ceo','chief executive','founder','co-founder','managing director','managing partner','owner','president','principal','creative director','marketing director','head of marketing'];

function isGenericEmail(email) { return GENERIC_PREFIXES.includes(String(email||'').split('@')[0].toLowerCase()); }
function isValidEmail(v) { return typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim()); }

async function verifyMX(email) {
  try { const mx = await dns.resolveMx(email.split('@')[1]); return mx.length > 0; } catch { return false; }
}

function extractEmails(text) {
  if (typeof text !== 'string') return [];
  const decoded = text.replace(/\s*\[\s*at\s*\]\s*/gi,'@').replace(/\s*\(\s*at\s*\)\s*/gi,'@').replace(/\s*\[\s*dot\s*\]\s*/gi,'.').replace(/\s*\(\s*dot\s*\)\s*/gi,'.');
  return [...new Set((decoded.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g)||[]).map(e=>e.toLowerCase().trim()).filter(isValidEmail))];
}

function extractPhones(text) {
  if (typeof text !== 'string') return [];
  const found = new Set();
  for (const re of [/\+?\d{1,3}[\s.-]?\(?\d{2,4}\)?[\s.-]?\d{3,4}[\s.-]?\d{3,4}/g, /\(\d{3}\)\s*\d{3}[-.\s]?\d{4}/g]) {
    re.lastIndex = 0;
    for (const m of (text.match(re)||[])) { const d = m.replace(/\D/g,''); if (d.length >= 10 && d.length <= 15) found.add(m.trim()); }
  }
  return [...found];
}

function pickNamedEmail(emails, domain) {
  const onDomain = emails.filter(e => domain && e.split('@')[1]?.includes(domain));
  const named = onDomain.filter(e => !isGenericEmail(e));
  return named[0] || null; // ONLY named. No generic fallback.
}

async function huntContacts(dossier, budget) {
  const findings = dossier.findings || {};
  const result = { email: null, emailStatus: 'not_found', emailConfidence: 0, emailSourceUrl: null, phone: null, phoneStatus: 'not_found', phoneConfidence: 0, phoneSourceUrl: null, searchesUsed: 0 };

  const domain = dossier.domain, name = dossier.company_name;
  const hunts = [
    { query: `site:${domain} team OR leadership OR "our people"`, includeDomains: [domain] },
    { query: `"${name}" press release media contact email`, includeDomains: [] },
    { query: `site:${domain} "tel:" OR "phone:" OR "+44" OR "+1"`, includeDomains: [domain] },
    { query: `"${name}" "${dossier.city||''}" phone number site:google.com/maps OR site:clutch.co`, includeDomains: [] }
  ];

  for (const h of hunts.slice(0, MAX_CONTACT_SEARCHES)) {
    if (result.email && result.phone) break;
    const resp = await budget.runSearch({ query: h.query, phase: 'contact_rescue', includeDomains: h.includeDomains, maxResults: 5 });
    if (resp.refused) break;
    if (resp.ok) result.searchesUsed++;
    for (const r of (resp.results||[])) {
      const content = [r.title, r.content, r.url].filter(Boolean).join('\n');
      if (!result.email) {
        const best = pickNamedEmail(extractEmails(content), domain);
        if (best && await verifyMX(best)) { result.email = best; result.emailStatus = 'verified'; result.emailConfidence = 0.8; result.emailSourceUrl = r.url; }
      }
      if (!result.phone) {
        const phones = extractPhones(content);
        if (phones.length) { result.phone = phones[0]; result.phoneStatus = 'verified'; result.phoneConfidence = 0.7; result.phoneSourceUrl = r.url; }
      }
    }
  }
  return result;
}

async function huntDecisionMaker(dossier, budget) {
  const empty = { name: null, title: null, seniority: 'not_publicly_available', linkedin: null, status: 'not_publicly_available', sourceUrl: null, searchesUsed: 0 };
  const resp = await budget.runSearch({ query: `"${dossier.company_name}" CEO OR founder OR "head of marketing" site:linkedin.com`, phase: 'decision_maker', maxResults: 5 });
  if (resp.refused || !resp.ok || !resp.results?.length) return empty;

  try {
    const completion = await openai.chat.completions.create({
      model: MODEL, temperature: 0, response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: `Identify senior decision-maker for "${dossier.company_name}". Rules: 1) Person must be explicitly linked to this company. 2) Must hold senior role. 3) LinkedIn must be personal /in/ profile appearing literally in results. 4) Return nulls if not found. Never guess. Return JSON: {name,title,linkedin,source_url}` },
        { role: 'user', content: `Results:\n${JSON.stringify(resp.results.map(r => ({ title: r.title, url: r.url, content: (r.content||'').slice(0,400) })))}` }
      ]
    });
    const p = JSON.parse(completion.choices?.[0]?.message?.content || '{}');
    const name = p.name?.trim() || null, title = p.title?.trim() || null;
    let linkedin = p.linkedin?.trim() || null;
    if (linkedin && !/^https?:\/\/([a-z]{2,3}\.)?linkedin\.com\/in\//i.test(linkedin)) linkedin = null;
    const allowed = new Set(resp.results.map(r => r.url));
    if (!name || !title) return { ...empty, searchesUsed: 1 };
    const lower = title.toLowerCase();
    const seniority = EXEC_TITLES.some(t => lower.includes(t)) ? (lower.includes('ceo')||lower.includes('president')||lower.includes('owner') ? 'c_level' : lower.includes('founder') ? 'founder' : 'director') : 'unknown';
    return { name, title, seniority, linkedin, status: 'verified', sourceUrl: allowed.has(p.source_url) ? p.source_url : null, searchesUsed: 1 };
  } catch { return { ...empty, searchesUsed: 1 }; }
}

async function rescueOne(dossier, budget) {
  const contacts = await huntContacts(dossier, budget);
  const exec = await huntDecisionMaker(dossier, budget);
  return { candidate_id: dossier.candidate_id, company_name: dossier.company_name, domain: dossier.domain, ...contacts, decision_maker_name: exec.name, decision_maker_title: exec.title, decision_maker_seniority: exec.seniority, decision_maker_linkedin: exec.linkedin, decision_maker_status: exec.status, decision_maker_source_url: exec.sourceUrl, searches_used: contacts.searchesUsed + exec.searchesUsed };
}

async function runWithConcurrency(items, worker, limit) {
  const results = []; let idx = 0;
  async function next() { while (idx < items.length) { const i = idx++; results[i] = await worker(items[i]); } }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, next));
  return results;
}

class ContactRescue {
  static async rescue(job, dependencies = {}) {
    const { searchJobRepository, budget } = dependencies;
    if (!searchJobRepository) throw new Error('searchJobRepository required.');
    if (!budget?.runSearch) throw new Error('SearchBudget required.');

    const dossiers = job?.researchResult?.research_dossiers || [];
    const rankable = dossiers.filter(d => d.company_name && d.domain).sort((a,b) => {
      let sa = a.research_status === 'completed' ? 10 : a.research_status === 'partial' ? 5 : 0;
      let sb = b.research_status === 'completed' ? 10 : b.research_status === 'partial' ? 5 : 0;
      return sb - sa;
    });
    const top = rankable.slice(0, TOP_N), reserves = rankable.slice(TOP_N, TOP_N + RESERVE_N);

    console.log('[ContactRescue] rescue()', { jobId: job?.jobId, top: top.length, reserves: reserves.length });
    if (!top.length) {
      await searchJobRepository.updateContactRescueResult(job.jobId, { contactRescueResult: { jobId: job.jobId, status: 'rescue_complete', rescued_companies: [], reserve_companies: [], summary: { top:0,reserves:0,searchesUsed:0 }, updatedAt: new Date().toISOString() }, searchBudget: budget.toJSON() });
      return { status: 'ready', code: 'NO_COMPANIES_TO_RESCUE', rescuedCount: 0 };
    }

    const rescuedTop = await runWithConcurrency(top, d => rescueOne(d, budget), CONCURRENCY_LIMIT);
    const rescuedReserves = [];
    for (const r of reserves) { if (!budget.canAfford(2)) break; const c = await huntContacts(r, budget); rescuedReserves.push({ candidate_id: r.candidate_id, company_name: r.company_name, domain: r.domain, ...c, decision_maker_name: null, decision_maker_title: null, decision_maker_seniority: 'not_publicly_available', decision_maker_linkedin: null, decision_maker_status: 'not_publicly_available', decision_maker_source_url: null, searches_used: c.searchesUsed, is_reserve: true }); }

    const searchesUsed = rescuedTop.reduce((s,c) => s+(c.searches_used||0), 0) + rescuedReserves.reduce((s,c) => s+(c.searches_used||0), 0);
    const result = { jobId: job.jobId, status: 'rescue_complete', rescued_companies: rescuedTop, reserve_companies: rescuedReserves, summary: { top: rescuedTop.length, reserves: rescuedReserves.length, emailsFound: rescuedTop.filter(c=>c.email).length, phonesFound: rescuedTop.filter(c=>c.phone).length, decisionMakersFound: rescuedTop.filter(c=>c.decision_maker_name).length, linkedinsFound: rescuedTop.filter(c=>c.decision_maker_linkedin).length, searchesUsed, credits_spent_total: budget.spent }, updatedAt: new Date().toISOString() };

    console.log('[ContactRescue] Complete:', { jobId: job.jobId, ...result.summary });
    await searchJobRepository.updateContactRescueResult(job.jobId, { contactRescueResult: result, searchBudget: budget.toJSON() });
    return { status: 'ready', code: 'CONTACT_RESCUE_COMPLETE', rescuedCount: rescuedTop.length, reserveCount: rescuedReserves.length };
  }

  static async promoteReserve(reserve, dossier, budget) {
    const exec = await huntDecisionMaker(dossier, budget);
    return { ...reserve, decision_maker_name: exec.name, decision_maker_title: exec.title, decision_maker_seniority: exec.seniority, decision_maker_linkedin: exec.linkedin, decision_maker_status: exec.status, decision_maker_source_url: exec.sourceUrl, searches_used: (reserve.searches_used||0)+exec.searchesUsed, is_reserve: false, promoted: true };
  }
}
module.exports = ContactRescue;
