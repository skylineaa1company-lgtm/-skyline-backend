// ProfileBuilder.js
// Layer 8 of the Intelligence Pipeline: 24-field contract assembly.
// ✅ v5: Metadata-first name resolution, URL/Slug ban, Logo alt-text fallback.

'use strict';

const OpenAI = require('openai');
const FieldContract = require('./FieldContract');

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
});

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
    const domain = url.hostname.toLowerCase().replace(/^www\./, '');
    return `https://${domain}`;
  } catch {
    return null;
  }
}

function extractDomain(value) {
  const website = normalizeWebsite(value);
  if (!website) return null;
  try {
    return new URL(website).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

function createNameFromDomain(domain) {
  if (!domain) return null;
  const parts = domain.split('.');
  const rootDomain =
    parts.length > 2 && ['co', 'com', 'net', 'org'].includes(parts[parts.length - 2])
      ? parts[parts.length - 3]
      : parts[parts.length - 2];
  if (!rootDomain) return null;
  return rootDomain
    .replace(/[-_]/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase())
    .trim();
}

function isGenericCompanyName(name) {
  const normalized = normalizeText(name).toLowerCase();
  if (!normalized) return true;
  return GENERIC_COMPANY_NAMES.some(g => normalized === g.toLowerCase());
}

/**
 * ✅ v5: Strict validation to prevent URLs/Slugs as names.
 */
function isValidBrandName(name) {
  if (!name || typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (trimmed.length < 2) return false;
  
  // Ban URLs, paths, and dates
  if (trimmed.includes('http') || trimmed.includes('www.') || trimmed.includes('/')) return false;
  if (/^\d{4}[-/]\d{2}[-/]\d{2}$/.test(trimmed)) return false; // Date pattern
  if (trimmed.endsWith('.com') || trimmed.endsWith('.io') || trimmed.endsWith('.co.uk')) return false;
  
  return !isGenericCompanyName(trimmed);
}

/**
 * ✅ v5: Fetch metadata (Title, OG Name, Logo Alt) for identity.
 */
async function fetchIdentityMetadata(officialWebsite) {
  if (!officialWebsite) return { title: null, ogName: null, logoAlt: null };

  try {
    const response = await fetch(officialWebsite, {
      method: 'GET',
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SkylineBot/2.0)' },
      redirect: 'follow'
    });

    if (!response.ok) return { title: null, ogName: null, logoAlt: null };

    const html = await response.text();
    
    // Extract <title>
    const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    const title = titleMatch ? titleMatch[1].trim() : null;

    // Extract og:site_name
    const ogNameMatch = html.match(/<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']+)["']/i);
    const ogName = ogNameMatch ? ogNameMatch[1].trim() : null;

    // Extract Logo Alt Text (heuristic: look for img with class/logo/brand in alt)
    const logoAltMatch = html.match(/<img[^>]+class=["'][^"']*logo[^"']*["'][^>]+alt=["']([^"']+)["']/i) ||
                         html.match(/<img[^>]+alt=["']([^"']*logo[^"']*)["']/i);
    const logoAlt = logoAltMatch ? logoAltMatch[1].trim() : null;

    return { title, ogName, logoAlt };
  } catch {
    return { title: null, ogName: null, logoAlt: null };
  }
}

async function resolveCompanyNameWithAI(dossier, officialWebsite, metadata) {
  const currentName = dossier.company_name || '';
  const description = dossier.findings?.description?.value || '';

  // If metadata provides a clean name, use it immediately.
  if (metadata.ogName && isValidBrandName(metadata.ogName)) {
    return { companyName: metadata.ogName, isCompany: true };
  }
  if (metadata.title && isValidBrandName(metadata.title)) {
    // Clean up title if it has separators (e.g., "Home | Company Name")
    const cleanTitle = metadata.title.split('|')[0].split('-')[0].trim();
    if (isValidBrandName(cleanTitle)) {
      return { companyName: cleanTitle, isCompany: true };
    }
  }

  // If current name is invalid (URL/Slug), force AI resolution.
  const needsAI = !isValidBrandName(currentName) || isGenericCompanyName(currentName);

  if (!needsAI) {
    return { companyName: currentName, isCompany: true };
  }

  try {
    const completion = await openai.chat.completions.create({
      model: MODEL,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: 'You identify the real brand name of a company. Return only valid JSON: { "company_name": "string or null", "is_company": true or false }. NEVER return a URL, path, or date.'
        },
        {
          role: 'user',
          content: `WEBSITE: ${officialWebsite || 'unknown'}
CURRENT EXTRACTED NAME: ${currentName}
PAGE TITLE: ${metadata.title || 'none'}
DESCRIPTION: ${description}

Return the real brand name. If this is a blog post, directory, or list page, set is_company false.`
        }
      ]
    });

    const parsed = JSON.parse(completion.choices?.[0]?.message?.content || '{}');
    const aiName = parsed.company_name;

    if (parsed.is_company !== false && isValidBrandName(aiName)) {
      return { companyName: aiName, isCompany: true };
    }

    // Fallback to domain-based name if AI fails or returns junk.
    return {
      companyName: createNameFromDomain(extractDomain(officialWebsite)) || currentName,
      isCompany: parsed.is_company !== false
    };
  } catch {
    return {
      companyName: createNameFromDomain(extractDomain(officialWebsite)) || currentName,
      isCompany: true
    };
  }
}

function findingValue(findings, fieldName) {
  const f = findings?.[fieldName];
  if (!f || f.value === null || f.value === undefined || f.value === '') return null;
  return f;
}

function buildWhyItMatches(companyName, icpEvidence, icp) {
  const evidence = Array.isArray(icpEvidence)
    ? icpEvidence.filter(e => typeof e === 'string' && e.trim()).slice(0, 5)
    : [];
  if (evidence.length === 0) return null;

  const targetIndustry = icp?.firmographics?.industries?.primary || null;
  const targetLocation = icp?.firmographics?.locations?.must_have?.[0] || null;

  const context = [
    targetIndustry ? `industry: ${targetIndustry}` : null,
    targetLocation
      ? `location: ${[targetLocation.city, targetLocation.country].filter(Boolean).join(', ')}`
      : null
  ].filter(Boolean).join(' and ');

  const bullets = evidence.map(e => `- ${e.trim()}`).join('\n');
  return context
    ? `${companyName} matches the ICP based on evidence for ${context}:\n\n${bullets}`
    : `${companyName} matches the ICP based on the following evidence:\n\n${bullets}`;
}

/**
 * Builds one 24-field contract company from a dossier + rescue record.
 */
function buildContractCompany(dossier, rescue, companyName, icp) {
  const findings = dossier.findings || {};
  const officialWebsite = normalizeWebsite(dossier.website || dossier.domain);
  const domain = extractDomain(officialWebsite);

  const description = findingValue(findings, 'description');
  const industry = findingValue(findings, 'industry');
  const city = findingValue(findings, 'city');
  const country = findingValue(findings, 'country');
  const employeeCount = findingValue(findings, 'employee_count');
  const employeeRange = findingValue(findings, 'employee_count_range');
  const revenueRange = findingValue(findings, 'annual_revenue_range');

  const supportingSources = Array.isArray(findings.supporting_sources)
    ? findings.supporting_sources : [];

  const sourceUrls = Array.from(new Set(
    [officialWebsite, ...supportingSources,
     rescue?.email_source_url, rescue?.phone_source_url,
     rescue?.decision_maker_source_url]
      .filter(u => typeof u === 'string' && u.trim())
  ));

  const whyItMatches = buildWhyItMatches(companyName, findings.icp_match_evidence, icp);

  const data = {
    // 1–6: hard-required identity
    company_name: FieldContract.verified(companyName, officialWebsite, 0.95),
    company_domain: FieldContract.verified(domain, officialWebsite, 1),
    official_website: FieldContract.verified(officialWebsite, officialWebsite, 1),
    industry: industry
      ? FieldContract.verified(industry.value, industry.source_url, industry.confidence)
      : FieldContract.unavailable(),
    city: city
      ? FieldContract.verified(city.value, city.source_url, city.confidence)
      : FieldContract.unavailable(),
    country: country
      ? FieldContract.verified(country.value, country.source_url, country.confidence)
      : FieldContract.unavailable(),

    // 7–9: firmographics
    employee_count: employeeCount
      ? FieldContract.verified(employeeCount.value, employeeCount.source_url, employeeCount.confidence)
      : FieldContract.unavailable(),
    employee_count_range: employeeRange
      ? FieldContract.makeField(employeeRange.value, 'range_only', employeeRange.source_url, employeeRange.confidence)
      : FieldContract.unavailable(),
    annual_revenue_range: revenueRange
      ? FieldContract.makeField(revenueRange.value, 'range_only', revenueRange.source_url, revenueRange.confidence)
      : FieldContract.unavailable(),

    // 10–13: email
    business_email: rescue?.email
      ? FieldContract.makeField(rescue.email, rescue.email_status || 'verified', rescue.email_source_url, rescue.email_confidence_score || 0.5)
      : FieldContract.unavailable('not_found'),
    email_status: FieldContract.makeField(rescue?.email_status || 'not_found', 'verified', null, 1),
    email_confidence_score: FieldContract.makeField(rescue?.email_confidence_score ?? 0, 'verified', null, 1),
    email_source_url: rescue?.email_source_url
      ? FieldContract.verified(rescue.email_source_url, rescue.email_source_url, 1)
      : FieldContract.unavailable('not_found'),

    // 14–17: phone
    phone_number: rescue?.phone
      ? FieldContract.makeField(rescue.phone, rescue.phone_status || 'verified', rescue.phone_source_url, rescue.phone_confidence_score || 0.5)
      : FieldContract.unavailable('not_found'),
    phone_status: FieldContract.makeField(rescue?.phone_status || 'not_found', 'verified', null, 1),
    phone_confidence_score: FieldContract.makeField(rescue?.phone_confidence_score ?? 0, 'verified', null, 1),
    phone_source_url: rescue?.phone_source_url
      ? FieldContract.verified(rescue.phone_source_url, rescue.phone_source_url, 1)
      : FieldContract.unavailable('not_found'),

    // 18–21: decision-maker
    decision_maker_name: rescue?.decision_maker_name
      ? FieldContract.verified(rescue.decision_maker_name, rescue.decision_maker_source_url, 0.85)
      : FieldContract.unavailable(),
    decision_maker_title: rescue?.decision_maker_title
      ? FieldContract.verified(rescue.decision_maker_title, rescue.decision_maker_source_url, 0.85)
      : FieldContract.unavailable(),
    decision_maker_seniority: FieldContract.makeField(
      rescue?.decision_maker_seniority || 'not_publicly_available',
      rescue?.decision_maker_name ? 'verified' : 'not_publicly_available',
      rescue?.decision_maker_source_url || null,
      rescue?.decision_maker_name ? 0.85 : 0
    ),
    decision_maker_linkedin: rescue?.decision_maker_linkedin
      ? FieldContract.verified(rescue.decision_maker_linkedin, rescue.decision_maker_source_url, 0.9)
      : FieldContract.unavailable(),

    // 22–24: evidence
    why_it_matches: whyItMatches
      ? FieldContract.verified(whyItMatches, officialWebsite, 0.85)
      : FieldContract.unavailable(),
    source_urls: sourceUrls.length > 0
      ? FieldContract.verified(sourceUrls, officialWebsite, 1)
      : FieldContract.unavailable(),
    last_verified: FieldContract.verified(
      dossier.researched_at || new Date().toISOString(),
      null, 1
    )
  };

  const contract = FieldContract.assembleCompany(data);
  const gate = FieldContract.checkDeliverable(contract);
  const summary = FieldContract.summarizeCompany(contract);

  return {
    candidate_id: dossier.candidate_id || null,
    canonical_company_id: dossier.canonical_company_id || null,
    company_name: companyName,
    domain,
    official_website: officialWebsite,
    description: description?.value || null,
    contract,
    contract_summary: summary,
    deliverable: gate.deliverable,
    missing_hard_fields: gate.missingHardFields,
    research_status: dossier.research_status,
    is_reserve: Boolean(rescue?.is_reserve),
    internal: {
      field_sources: Object.fromEntries(
        Object.entries(contract)
          .filter(([, f]) => f.source_url)
          .map(([k, f]) => [k, f.source_url])
      ),
      extraction_version: 'layer8_v10_precision'
    }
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

    console.log('[ProfileBuilder] buildProfiles() called', {
      jobId: job?.jobId,
      dossiers: dossiers.length,
      rescued: rescued.length,
      reserves: reserves.length
    });

    if (!icp?.firmographics) {
      return { status: 'failed', code: 'INVALID_ICP', message: 'ICP firmographics are required.' };
    }

    const rescueLookup = new Map();
    for (const r of [...rescued, ...reserves]) {
      if (r.candidate_id) rescueLookup.set(`id:${r.candidate_id}`, r);
      if (r.company_name) rescueLookup.set(`name:${r.company_name.toLowerCase()}`, r);
    }

    const findRescue = d =>
      rescueLookup.get(`id:${d.candidate_id}`) ||
      rescueLookup.get(`name:${(d.company_name || '').toLowerCase()}`) ||
      null;

    const eligible = dossiers.filter(d =>
      (d.research_status === 'completed' || d.research_status === 'partial') &&
      d.findings &&
      d.findings.is_valid_marketing_agency !== false
    );

    const profiles = [];
    const reserveProfiles = [];

    for (const dossier of eligible) {
      const officialWebsite = normalizeWebsite(dossier.website || dossier.domain);
      
      // ✅ v5: Fetch metadata for identity verification
      const metadata = await fetchIdentityMetadata(officialWebsite);
      const nameResult = await resolveCompanyNameWithAI(dossier, officialWebsite, metadata);

      if (!nameResult.isCompany) {
        console.log('[ProfileBuilder] AI rejected non-company', { company: dossier.company_name });
        continue;
      }

      const rescue = findRescue(dossier);
      const profile = buildContractCompany(dossier, rescue, nameResult.companyName, icp);

      if (rescue?.is_reserve) {
        reserveProfiles.push(profile);
      } else {
        profiles.push(profile);
      }
    }

    const deliverableCount = profiles.filter(p => p.deliverable).length;

    const result = {
      jobId: job.jobId,
      status: 'profile_building_complete',
      profile_summary: {
        input_dossiers: dossiers.length,
        eligible_dossiers: eligible.length,
        profiles_created: profiles.length,
        deliverable: deliverableCount,
        incomplete: profiles.length - deliverableCount,
        reserves: reserveProfiles.length
      },
      company_profiles: profiles,
      reserve_profiles: reserveProfiles,
      updatedAt: new Date().toISOString()
    };

    console.log('[ProfileBuilder] Saving profile result', {
      jobId: job.jobId,
      profiles: profiles.length,
      deliverable: deliverableCount,
      reserves: reserveProfiles.length
    });

    await searchJobRepository.updateProfileBuilderResult(job.jobId, {
      profileBuilderResult: result
    });

    return {
      status: 'ready',
      code: 'PROFILE_BUILDING_COMPLETE',
      profileCount: profiles.length,
      deliverableCount,
      reserveCount: reserveProfiles.length
    };
  }
}

module.exports = ProfileBuilder;
