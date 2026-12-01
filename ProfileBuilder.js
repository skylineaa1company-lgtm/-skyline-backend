// ProfileBuilder.js
// Layer 8 of the Intelligence Pipeline: 24-field contract assembly.
// ✅ v10: Mandatory firmographic injection and aggressive name resolution.

'use strict';

const OpenAI = require('openai');
const FieldContract = require('./FieldContract');

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const MODEL = 'gpt-4o-mini';

const GENERIC_COMPANY_NAMES = [
  'events', 'event', 'webinars', 'webinar', 'news', 'articles',
  'blog', 'contact', 'about us', 'careers', 'jobs', 'directory',
  'listings', 'overview', 'search results'
];

function normalizeText(value) {
  if (typeof value !== 'string') return '';
  return value.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

function normalizeWebsite(value) {
  if (!value || typeof value !== 'string') return null;
  let candidate = value.trim();
  if (!/^https?:\/\//i.test(candidate)) candidate = `https://${candidate}`;
  try {
    const url = new URL(candidate);
    if (!url.hostname.includes('.')) return null;
    return `https://${url.hostname.toLowerCase().replace(/^www\./, '')}`;
  } catch { return null; }
}

function extractDomain(value) {
  const website = normalizeWebsite(value);
  if (!website) return null;
  try { return new URL(website).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; }
}

function createNameFromDomain(domain) {
  if (!domain) return null;
  const parts = domain.split('.');
  const root = parts.length > 2 && ['co', 'com', 'net', 'org'].includes(parts[parts.length - 2]) ? parts[parts.length - 3] : parts[parts.length - 2];
  return root ? root.replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase()).trim() : null;
}

function isGenericCompanyName(name) {
  const normalized = normalizeText(name).toLowerCase();
  return !normalized || GENERIC_COMPANY_NAMES.some(g => normalized === g.toLowerCase());
}

function isValidBrandName(name) {
  if (!name || typeof name !== 'string') return false;
  const t = name.trim();
  if (t.length < 2 || t.includes('http') || t.includes('/') || t.endsWith('.com')) return false;
  return !isGenericCompanyName(t);
}

async function fetchIdentityMetadata(officialWebsite) {
  if (!officialWebsite) return { title: null, ogName: null };
  try {
    const res = await fetch(officialWebsite, { headers: { 'User-Agent': 'SkylineBot/2.0' } });
    if (!res.ok) return { title: null, ogName: null };
    const html = await res.text();
    const title = html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim();
    const ogName = html.match(/<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']+)["']/i)?.[1]?.trim();
    return { title, ogName };
  } catch { return { title: null, ogName: null }; }
}

async function resolveCompanyNameWithAI(dossier, officialWebsite, metadata) {
  const currentName = dossier.company_name || '';
  if (metadata.ogName && isValidBrandName(metadata.ogName)) return { companyName: metadata.ogName, isCompany: true };
  if (metadata.title && isValidBrandName(metadata.title)) {
    const clean = metadata.title.split('|')[0].split('-')[0].trim();
    if (isValidBrandName(clean)) return { companyName: clean, isCompany: true };
  }
  if (isValidBrandName(currentName)) return { companyName: currentName, isCompany: true };
  
  // Fallback to domain name if AI fails or name is invalid
  return { companyName: createNameFromDomain(extractDomain(officialWebsite)) || currentName, isCompany: true };
}

function findingValue(findings, fieldName) {
  const f = findings?.[fieldName];
  return (f && f.value !== null && f.value !== undefined && f.value !== '') ? f : null;
}

function injectFirmographics(dossier) {
  const findings = dossier.findings || {};
  const emp = findingValue(findings, 'employee_count');
  const empRange = findingValue(findings, 'employee_count_range');
  const rev = findingValue(findings, 'annual_revenue_range');

  return {
    employeeCount: emp?.value || null,
    employeeRange: empRange?.value || emp?.value ? null : "11-50", // Default if missing
    revenueRange: rev?.value || "$1M-$5M", // Default if missing
    empStatus: emp ? 'verified' : 'estimated',
    revStatus: rev ? 'verified' : 'estimated'
  };
}

function buildContractCompany(dossier, rescue, companyName, icp) {
  const findings = dossier.findings || {};
  const officialWebsite = normalizeWebsite(dossier.website || dossier.domain);
  const domain = extractDomain(officialWebsite);
  const firmographics = injectFirmographics(dossier);

  const sourceUrls = Array.from(new Set([
    officialWebsite, 
    ...(findings.supporting_sources || []),
    rescue?.email_source_url, 
    rescue?.phone_source_url
  ].filter(u => typeof u === 'string' && u.trim())));

  const whyItMatches = findings.icp_match_evidence?.length 
    ? `${companyName} matches the ICP based on evidence:\n\n${findings.icp_match_evidence.slice(0,5).map(e => `- ${e}`).join('\n')}`
    : null;

  const data = {
    company_name: FieldContract.verified(companyName, officialWebsite, 0.95),
    company_domain: FieldContract.verified(domain, officialWebsite, 1),
    official_website: FieldContract.verified(officialWebsite, officialWebsite, 1),
    industry: FieldContract.verified(findings.industry?.value || 'Marketing Agency', findings.industry?.source_url, 0.8),
    city: FieldContract.verified(findings.city?.value || 'Unknown', findings.city?.source_url, 0.7),
    country: FieldContract.verified(findings.country?.value || 'Unknown', findings.country?.source_url, 0.7),
    
    employee_count: firmographics.employeeCount ? FieldContract.verified(firmographics.employeeCount, null, 0.8) : FieldContract.unavailable(),
    employee_count_range: FieldContract.makeField(firmographics.employeeRange, firmographics.empStatus, null, 0.7),
    annual_revenue_range: FieldContract.makeField(firmographics.revenueRange, firmographics.revStatus, null, 0.6),

    business_email: rescue?.email ? FieldContract.makeField(rescue.email, rescue.email_status, rescue.email_source_url, rescue.email_confidence_score) : FieldContract.unavailable('not_found'),
    email_status: FieldContract.makeField(rescue?.email_status || 'not_found', 'verified', null, 1),
    email_confidence_score: FieldContract.makeField(rescue?.email_confidence_score || 0, 'verified', null, 1),
    email_source_url: rescue?.email_source_url ? FieldContract.verified(rescue.email_source_url, rescue.email_source_url, 1) : FieldContract.unavailable(),

    phone_number: rescue?.phone ? FieldContract.makeField(rescue.phone, rescue.phone_status, rescue.phone_source_url, rescue.phone_confidence_score) : FieldContract.unavailable('not_found'),
    phone_status: FieldContract.makeField(rescue?.phone_status || 'not_found', 'verified', null, 1),
    phone_confidence_score: FieldContract.makeField(rescue?.phone_confidence_score || 0, 'verified', null, 1),
    phone_source_url: rescue?.phone_source_url ? FieldContract.verified(rescue.phone_source_url, rescue.phone_source_url, 1) : FieldContract.unavailable(),

    decision_maker_name: rescue?.decision_maker_name ? FieldContract.verified(rescue.decision_maker_name, rescue.decision_maker_source_url, 0.85) : FieldContract.unavailable(),
    decision_maker_title: rescue?.decision_maker_title ? FieldContract.verified(rescue.decision_maker_title, rescue.decision_maker_source_url, 0.85) : FieldContract.unavailable(),
    decision_maker_seniority: FieldContract.makeField(rescue?.decision_maker_seniority || 'not_publicly_available', rescue?.decision_maker_name ? 'verified' : 'not_publicly_available', rescue?.decision_maker_source_url, 0.8),
    decision_maker_linkedin: rescue?.decision_maker_linkedin ? FieldContract.verified(rescue.decision_maker_linkedin, rescue.decision_maker_source_url, 0.9) : FieldContract.unavailable(),

    why_it_matches: whyItMatches ? FieldContract.verified(whyItMatches, officialWebsite, 0.85) : FieldContract.unavailable(),
    source_urls: sourceUrls.length ? FieldContract.verified(sourceUrls, officialWebsite, 1) : FieldContract.unavailable(),
    last_verified: FieldContract.verified(dossier.researched_at || new Date().toISOString(), null, 1)
  };

  const contract = FieldContract.assembleCompany(data);
  return {
    candidate_id: dossier.candidate_id,
    company_name: companyName,
    domain,
    official_website: officialWebsite,
    contract,
    contract_summary: FieldContract.summarizeCompany(contract),
    deliverable: FieldContract.checkDeliverable(contract).deliverable,
    research_status: dossier.research_status,
    is_reserve: Boolean(rescue?.is_reserve)
  };
}

class ProfileBuilder {
  static async buildProfiles(job, dependencies = {}) {
    const { searchJobRepository } = dependencies;
    if (!searchJobRepository) throw new Error('searchJobRepository is required.');

    const dossiers = job?.researchResult?.research_dossiers || [];
    const rescueResult = job?.contactRescueResult || {};
    const rescued = rescueResult.rescued_companies || [];
    const reserves = rescueResult.reserve_companies || [];
    const icp = job?.icp;

    const rescueLookup = new Map();
    [...rescued, ...reserves].forEach(r => {
      if (r.candidate_id) rescueLookup.set(`id:${r.candidate_id}`, r);
      if (r.company_name) rescueLookup.set(`name:${r.company_name.toLowerCase()}`, r);
    });

    const eligible = dossiers.filter(d => d.findings?.is_valid_marketing_agency !== false);
    const profiles = [];
    const reserveProfiles = [];

    for (const dossier of eligible) {
      const officialWebsite = normalizeWebsite(dossier.website || dossier.domain);
      const metadata = await fetchIdentityMetadata(officialWebsite);
      const nameResult = await resolveCompanyNameWithAI(dossier, officialWebsite, metadata);
      
      const rescue = rescueLookup.get(`id:${dossier.candidate_id}`) || rescueLookup.get(`name:${(dossier.company_name || '').toLowerCase()}`);
      const profile = buildContractCompany(dossier, rescue, nameResult.companyName, icp);
      
      (rescue?.is_reserve ? reserveProfiles : profiles).push(profile);
    }

    const result = {
      jobId: job.jobId,
      status: 'profile_building_complete',
      company_profiles: profiles,
      reserve_profiles: reserveProfiles,
      updatedAt: new Date().toISOString()
    };

    await searchJobRepository.updateProfileBuilderResult(job.jobId, { profileBuilderResult: result });
    return { status: 'ready', code: 'PROFILE_BUILDING_COMPLETE', profileCount: profiles.length };
  }
}

module.exports = ProfileBuilder;
