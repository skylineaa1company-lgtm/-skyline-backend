/**
 * ContactEnrichment.js
 * Layer 7.5: Finds missing business email addresses and phone numbers
 * using official website pages and limited web searches.
 *
 * This layer is additive. It must never overwrite existing verified
 * contact information from DeepResearcher.
 */

const EMAIL_REGEX =
  /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

const CONTACT_PAGE_PATHS = [
  '/contact',
  '/contact-us',
  '/contact.html',
  '/about',
  '/about-us',
  '/get-in-touch',
  '/book',
  '/book-appointment',
  '/appointment',
  '/appointments',
  '/support',
  '/help'
];

const MAX_EMAIL_SEARCHES_PER_COMPANY = 1;
const MAX_CONTACT_PAGE_FETCHES_PER_COMPANY = 2;

function normalizeText(value) {
  if (typeof value !== 'string') {
    return '';
  }

  return value
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeWebsite(value) {
  if (
    !value ||
    typeof value !== 'string'
  ) {
    return null;
  }

  let candidate = value.trim();

  if (
    !/^https?:\/\//i.test(candidate)
  ) {
    candidate = `https://${candidate}`;
  }

  try {
    const url = new URL(candidate);

    if (
      !url.hostname.includes('.')
    ) {
      return null;
    }

    const domain = url.hostname
      .toLowerCase()
      .replace(/^www\./, '');

    return `https://${domain}`;
  } catch {
    return null;
  }
}

function isValidEmail(value) {
  if (typeof value !== 'string') {
    return false;
  }

  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
    value.trim()
  );
}

function decodeObfuscatedEmail(value) {
  if (typeof value !== 'string') {
    return null;
  }

  return value
    .replace(
      /\s*\[\s*at\s*\]\s*/gi,
      '@'
    )
    .replace(
      /\s*\(\s*at\s*\)\s*/gi,
      '@'
    )
    .replace(
      /\s+at\s+/gi,
      '@'
    )
    .replace(
      /\s*\[\s*dot\s*\]\s*/gi,
      '.'
    )
    .replace(
      /\s*\(\s*dot\s*\)\s*/gi,
      '.'
    )
    .replace(
      /\s+dot\s+/gi,
      '.'
    )
    .trim();
}

function extractEmails(text) {
  if (typeof text !== 'string') {
    return [];
  }

  const decoded =
    decodeObfuscatedEmail(text);

  const matches =
    decoded.match(EMAIL_REGEX) || [];

  return Array.from(
    new Set(
      matches
        .map((email) =>
          email
            .toLowerCase()
            .trim()
        )
        .filter(isValidEmail)
    )
  );
}

function extractPhoneNumbers(text) {
  if (typeof text !== 'string') {
    return [];
  }

  const phoneRegex =
    /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{1,4}\)|\d{1,4})[\s.-]?\d{1,4}[\s.-]?\d{1,4}[\s.-]?\d{0,6}/g;

  const matches =
    text.match(phoneRegex) || [];

  return Array.from(
    new Set(
      matches
        .map((phone) =>
          phone.trim()
        )
        .filter(
          (phone) =>
            phone.replace(
              /[^\d]/g,
              ''
            ).length >= 7
        )
    )
  );
}

function normalizePhone(
  value,
  country
) {
  if (
    !value ||
    typeof value !== 'string'
  ) {
    return null;
  }

  const digits = value.replace(
    /[^\d+]/g,
    ''
  );

  if (!digits) {
    return null;
  }

  if (digits.startsWith('+')) {
    return digits;
  }

  if (digits.startsWith('00')) {
    return `+${digits.slice(2)}`;
  }

  if (
    country === 'Nigeria' &&
    digits.startsWith('0')
  ) {
    return `+234${digits.slice(1)}`;
  }

  return value.trim();
}

function getExistingEmail(dossier) {
  const email =
    dossier?.findings?.business_email
      ?.value;

  if (
    !email ||
    typeof email !== 'string'
  ) {
    return null;
  }

  const normalized = email.trim();

  if (!isValidEmail(normalized)) {
    return null;
  }

  return normalized;
}

function getExistingPhone(dossier) {
  const phone =
    dossier?.findings?.phone?.value;

  if (
    !phone ||
    typeof phone !== 'string'
  ) {
    return null;
  }

  const digits = phone.replace(
    /[^\d]/g,
    ''
  );

  if (digits.length < 7) {
    return null;
  }

  return phone.trim();
}

function getOfficialWebsite(dossier) {
  return normalizeWebsite(
    dossier?.website ||
      dossier?.findings?.website
        ?.value
  );
}

function getCountry(dossier) {
  return (
    dossier?.findings?.country
      ?.value || null
  );
}

async function fetchPage(
  url,
  dependencies
) {
  const fetchPage =
    dependencies?.fetchPage;

  if (typeof fetchPage === 'function') {
    return fetchPage(url);
  }

  try {
    const response = await fetch(
      url,
      {
        method: 'GET',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (compatible; SkylineCompanyResearch/1.0)'
        },
        redirect: 'follow'
      }
    );

    if (!response.ok) {
      return '';
    }

    return await response.text();
  } catch {
    return '';
  }
}

async function searchWeb(
  query,
  dependencies
) {
  const search =
    dependencies?.search;

  if (typeof search === 'function') {
    return search(query);
  }

  const apiKey =
    process.env.TAVILY_API_KEY;

  if (!apiKey) {
    return [];
  }

  try {
    const response = await fetch(
      'https://api.tavily.com/search',
      {
        method: 'POST',
        headers: {
          'Content-Type':
            'application/json',
          Authorization:
            `Bearer ${apiKey}`
        },
        body: JSON.stringify(
          {
            query,
            search_depth:
              'basic',
            max_results: 5,
            include_answer: false,
            include_raw_content:
              false
          }
        )
      }
    );

    if (!response.ok) {
      return [];
    }

    const data =
      await response.json();

    return Array.isArray(
      data?.results
    )
      ? data.results
      : [];
  } catch {
    return [];
  }
}

function buildEmailSearchQueries(
  domain
) {
  return [
    `site:${domain} email`,
    `site:${domain} contact email`
  ];
}

async function enrichCompany(
  dossier,
  dependencies
) {
  const existingEmail =
    getExistingEmail(dossier);

  const existingPhone =
    getExistingPhone(dossier);

  const officialWebsite =
    getOfficialWebsite(dossier);

  const country = getCountry(
    dossier
  );

  const result = {
    candidate_id:
      dossier?.candidate_id || null,

    canonical_company_id:
      dossier?.canonical_company_id ||
      null,

    company_name:
      dossier?.company_name || null,

    email: existingEmail,

    emailStatus: existingEmail
      ? dossier?.findings
          ?.business_email
          ?.status || 'unverified'
      : 'not_found',

    emailSourceUrl:
      dossier?.findings
        ?.business_email
        ?.source_url || null,

    phone: existingPhone,

    phoneSourceUrl:
      dossier?.findings?.phone
        ?.source_url || null,

    enrichment_status:
      'no_enrichment_needed',

    sources: [],

    searchesUsed: 0,

    pagesFetched: 0
  };

  if (
    existingEmail &&
    existingPhone
  ) {
    return result;
  }

  if (!officialWebsite) {
    result.enrichment_status =
      'official_website_missing';

    return result;
  }

  const domain = officialWebsite
    .replace(
      /^https:\/\//,
      ''
    )
    .replace(/\/$/, '');

  const emailQueries =
    buildEmailSearchQueries(
      domain
    );

  for (
    let index = 0;
    index <
    Math.min(
      emailQueries.length,
      MAX_EMAIL_SEARCHES_PER_COMPANY
    );
    index++
  ) {
    if (result.email) {
      break;
    }

    const query =
      emailQueries[index];

    const searchResults =
      await searchWeb(
        query,
        dependencies
      );

    result.searchesUsed += 1;

    for (const searchResult of searchResults) {
      const content = [
        searchResult?.title,
        searchResult?.content,
        searchResult?.url
      ]
        .filter(Boolean)
        .join('\n');

      const emails =
        extractEmails(content);

      const phones =
        extractPhoneNumbers(
          content
        );

      if (
        !result.email &&
        emails.length > 0
      ) {
        result.email = emails[0];

        result.emailStatus =
          'unverified';

        result.emailSourceUrl =
          searchResult?.url || null;

        result.enrichment_status =
          'email_added';

        if (
          searchResult?.url &&
          !result.sources.includes(
            searchResult.url
          )
        ) {
          result.sources.push(
            searchResult.url
          );
        }
      }

      if (
        !result.phone &&
        phones.length > 0
      ) {
        result.phone =
          normalizePhone(
            phones[0],
            country
          );

        result.phoneSourceUrl =
          searchResult?.url || null;

        if (
          result.phone &&
          result.enrichment_status ===
            'no_enrichment_needed'
        ) {
          result.enrichment_status =
            'phone_added';
        }

        if (
          searchResult?.url &&
          !result.sources.includes(
            searchResult.url
          )
        ) {
          result.sources.push(
            searchResult.url
          );
        }
      }
    }
  }

  if (
    !result.email ||
    !result.phone
  ) {
    for (
      let index = 0;
      index <
      Math.min(
        CONTACT_PAGE_PATHS.length,
        MAX_CONTACT_PAGE_FETCHES_PER_COMPANY
      );
      index++
    ) {
      if (
        result.email &&
        result.phone
      ) {
        break;
      }

      const pageUrl = `${officialWebsite}${CONTACT_PAGE_PATHS[index]}`;

      const html =
        await fetchPage(
          pageUrl,
          dependencies
        );

      result.pagesFetched += 1;

      if (!html) {
        continue;
      }

      const emails =
        extractEmails(html);

      const phones =
        extractPhoneNumbers(
          html
        );

      if (
        !result.email &&
        emails.length > 0
      ) {
        result.email = emails[0];

        result.emailStatus =
          'unverified';

        result.emailSourceUrl =
          pageUrl;

        result.enrichment_status =
          'email_added';

        if (
          !result.sources.includes(
            pageUrl
          )
        ) {
          result.sources.push(
            pageUrl
          );
        }
      }

      if (
        !result.phone &&
        phones.length > 0
      ) {
        result.phone =
          normalizePhone(
            phones[0],
            country
          );

        result.phoneSourceUrl =
          pageUrl;

        if (
          result.phone &&
          result.enrichment_status ===
            'no_enrichment_needed'
        ) {
          result.enrichment_status =
            'phone_added';
        }

        if (
          !result.sources.includes(
            pageUrl
          )
        ) {
          result.sources.push(
            pageUrl
          );
        }
      }
    }
  }

  if (
    result.email &&
    result.phone
  ) {
    result.enrichment_status =
      'email_and_phone_added';
  }

  return result;
}

class ContactEnrichment {
  static async enrich(
    job,
    dependencies = {}
  ) {
    const {
      searchJobRepository
    } = dependencies;

    if (!searchJobRepository) {
      throw new Error(
        'searchJobRepository is required.'
      );
    }

    const dossiers =
      job?.researchResult
        ?.research_dossiers || [];

    console.log(
      '[ContactEnrichment] enrich() called',
      {
        jobId: job?.jobId,
        dossierCount:
          dossiers.length
      }
    );

    if (
      !Array.isArray(dossiers) ||
      dossiers.length === 0
    ) {
      const emptyResult = {
        jobId: job?.jobId || null,
        status: 'ready',
        code: 'NO_COMPANIES_TO_ENRICH',
        companies: [],
        summary: {
          inputCompanies: 0,
          enrichedCompanies: 0,
          emailsAdded: 0,
          phonesAdded: 0,
          searchesUsed: 0,
          pagesFetched: 0
        },
        updatedAt:
          new Date().toISOString()
      };

      await searchJobRepository.updateContactEnrichmentResult(
        job?.jobId,
        {
          contactEnrichmentResult:
            emptyResult
        }
      );

      return {
        status: 'ready',
        code:
          'CONTACT_ENRICHMENT_COMPLETE',
        enrichedCount: 0
      };
    }

    const enrichedCompanies = [];

    let emailsAdded = 0;
    let phonesAdded = 0;
    let searchesUsed = 0;
    let pagesFetched = 0;

    for (const dossier of dossiers) {
      try {
        const enriched =
          await enrichCompany(
            dossier,
            dependencies
          );

        enrichedCompanies.push(
          enriched
        );

        searchesUsed +=
          enriched.searchesUsed || 0;

        pagesFetched +=
          enriched.pagesFetched || 0;

        if (
          enriched.email &&
          !getExistingEmail(dossier)
        ) {
          emailsAdded += 1;
        }

        if (
          enriched.phone &&
          !getExistingPhone(dossier)
        ) {
          phonesAdded += 1;
        }
      } catch (error) {
        console.error(
          '[ContactEnrichment] Failed to enrich company:',
          {
            jobId: job?.jobId,
            company:
              dossier?.company_name,
            error: error.message
          }
        );

        enrichedCompanies.push(
          {
            candidate_id:
              dossier?.candidate_id ||
              null,

            canonical_company_id:
              dossier?.canonical_company_id ||
              null,

            company_name:
              dossier?.company_name ||
              null,

            email:
              getExistingEmail(
                dossier
              ),

            emailStatus:
              getExistingEmail(
                dossier
              )
                ? 'unverified'
                : 'not_found',

            emailSourceUrl:
              dossier?.findings
                ?.business_email
                ?.source_url ||
              null,

            phone:
              getExistingPhone(
                dossier
              ),

            phoneSourceUrl:
              dossier?.findings
                ?.phone?.source_url ||
              null,

            enrichment_status:
              'enrichment_failed',

            sources: [],

            searchesUsed: 0,

            pagesFetched: 0
          }
        );
      }
    }

    const result = {
      jobId: job.jobId,
      status: 'complete',
      code:
        'CONTACT_ENRICHMENT_COMPLETE',
      companies: enrichedCompanies,
      summary: {
        inputCompanies:
          dossiers.length,
        enrichedCompanies:
          enrichedCompanies.length,
        emailsAdded,
        phonesAdded,
        searchesUsed,
        pagesFetched
      },
      updatedAt:
        new Date().toISOString()
    };

    console.log(
      '[ContactEnrichment] Saving enrichment result',
      {
        jobId: job.jobId,
        inputCompanies:
          dossiers.length,
        emailsAdded,
        phonesAdded,
        searchesUsed,
        pagesFetched
      }
    );

    await searchJobRepository.updateContactEnrichmentResult(
      job.jobId,
      {
        contactEnrichmentResult:
          result
      }
    );

    return {
      status: 'ready',
      code:
        'CONTACT_ENRICHMENT_COMPLETE',
      enrichedCount:
        enrichedCompanies.length,
      emailsAdded,
      phonesAdded,
      searchesUsed,
      pagesFetched
    };
  }
}

module.exports = ContactEnrichment;
