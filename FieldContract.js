// FieldContract.js
// v5.4 — growth_signal leaves the hard gate.
//   25 contract fields (11 sourced + 14 derived).
//   growth_signal now optional metadata, filled by deriveGrowthFromStack()
//   when the detected tech stack supports an honest inference.
//   Inference is TEMPLATED from observed tools, never free-written. No AI call.
//   status is always 'derived', never 'verified'. Absent evidence -> absent field.

'use strict';

const EmailHygiene = require('./EmailHygiene');

const CONTRACT_VERSION = 'v5.4';

// ── 11 SOURCED fields: real value + source_url required ──
// growth_signal REMOVED — it was found on only 24% of one real market,
// which made it a rejection engine rather than a quality filter.
const SOURCED_FIELDS = [
  'company_name',
  'industry',
  'city',
  'country',
  'service_lines',
  'key_clients',
  'business_email',
  'phone_number',
  'decision_maker_name',
  'decision_maker_title',
  'decision_maker_profile_url'
];

// ── 14 DERIVED fields ──
const DERIVED_FIELDS = [
  'company_domain',
  'official_website',
  'email_status',
  'email_confidence_score',
  'email_source_url',
  'phone_status',
  'phone_confidence_score',
  'phone_source_url',
  'decision_maker_seniority',
  'decision_maker_proof_tier',
  'why_it_matches',
  'outreach_angle',
  'source_urls',
  'last_verified'
];

const CONTRACT_FIELDS = [...SOURCED_FIELDS, ...DERIVED_FIELDS];

// ── 20 ENRICHMENT fields: zero-cost, never gate ──
const ENRICHMENT_FIELDS = [
  'meta_description',
  'og_title',
  'og_description',
  'twitter_handle',
  'favicon_url',
  'canonical_url',
  'language',
  'theme_color',
  'company_description',
  'business_type',
  'icp_match_evidence',
  'supporting_sources',
  'research_status',
  'search_query_matched',
  'email_domain_type',
  'has_phone',
  'has_decision_maker',
  'service_line_count',
  'key_client_count',
  'data_completeness_pct'
];

// ── Optional metadata: captured when available, NEVER gates delivery ──
// growth_signal joined this list in v5.4.
const OPTIONAL_METADATA_FIELDS = [
  'tech_stack',
  'growth_signal',
  'founded_year',
  'decision_maker_linkedin'
];

const SOURCED_OK_STATUSES = ['verified', 'range_only', 'named_verified', 'role_based'];
const EMAIL_OK_STATUSES = ['verified', 'named_verified', 'role_based'];
const PROFILE_URL_OK_STATUSES = ['verified'];

const PROFILE_PROOF_TIERS = {
  linkedin: {
    rank: 1,
    label: 'LinkedIn profile',
    test: (url) => /^https?:\/\/([a-z]{2,3}\.)?linkedin\.com\/in\//i.test(String(url || ''))
  },
  company_team_page: { rank: 2, label: 'Company team page', test: null },
  third_party: { rank: 3, label: 'Press / speaker / byline', test: null }
};

const PLACEHOLDER_VALUES = new Set([
  'not publicly available', 'not_publicly_available',
  'n/a', 'na', 'none', 'null', 'unknown', 'undefined',
  'estimated', 'tbd', '-', '', 'no description.', 'no summary.'
]);

// ── Density tiers ──
const CORE_SOURCED_FIELDS = [
  'company_name', 'industry', 'city', 'country',
  'service_lines', 'business_email', 'phone_number'
];
const MEDIUM_RELAXED_FIELDS = ['key_clients', 'decision_maker_profile_url'];
const THIN_RELAXED_FIELDS = ['decision_maker_name', 'decision_maker_title'];

function getDensityTier(candidateCount) {
  if (candidateCount >= 30) return 'dense';
  if (candidateCount >= 15) return 'medium';
  return 'thin';
}

function getRequiredSourcedFields(tier) {
  switch (tier) {
    case 'dense':
      return [...SOURCED_FIELDS];
    case 'medium':
      return SOURCED_FIELDS.filter(f => !MEDIUM_RELAXED_FIELDS.includes(f));
    case 'thin':
      return SOURCED_FIELDS.filter(f =>
        !MEDIUM_RELAXED_FIELDS.includes(f) && !THIN_RELAXED_FIELDS.includes(f)
      );
    default:
      return [...CORE_SOURCED_FIELDS];
  }
}

function isPlaceholder(value) {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return PLACEHOLDER_VALUES.has(value.trim().toLowerCase());
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value).length === 0;
  return false;
}

function hasValue(value) {
  return !isPlaceholder(value);
}

function makeField(value, status, sourceUrl = null, confidence = 0, derivedFrom = null, evidence = null) {
  const present = hasValue(value);
  const field = {
    value: present ? value : null,
    status: present ? (status || 'verified') : 'not_found',
    source_url: typeof sourceUrl === 'string' && sourceUrl.trim() ? sourceUrl.trim() : null,
    confidence: Math.min(Math.max(Number(confidence) || 0, 0), 1),
    derived_from: derivedFrom || null
  };
  if (typeof evidence === 'string' && evidence.trim()) field.evidence = evidence.trim().slice(0, 500);
  return field;
}

function verified(value, sourceUrl, confidence = 0.9) {
  return makeField(value, 'verified', sourceUrl, confidence);
}

function rangeOnly(value, sourceUrl, confidence = 0.8) {
  return makeField(value, 'range_only', sourceUrl, confidence);
}

function derived(value, derivedFrom, confidence = 1) {
  return makeField(value, 'derived', null, confidence, derivedFrom);
}

function notFound() {
  return makeField(null, 'not_found', null, 0);
}

function notAvailableInMarket(fieldName, tier) {
  return makeField(null, 'not_available_in_market', null, 0, {
    method: 'relaxed_by_density_tier', tier, field: fieldName
  });
}

function classifyProfileProof(url, companyDomain) {
  if (!hasValue(url)) return null;
  const s = String(url).trim();
  if (!/^https?:\/\//i.test(s)) return null;
  if (PROFILE_PROOF_TIERS.linkedin.test(s)) return 'linkedin';

  let host = null;
  try { host = new URL(s).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; }
  if (!host) return null;

  const cd = String(companyDomain || '').toLowerCase().replace(/^www\./, '');
  if (cd && (host === cd || host.endsWith(`.${cd}`))) return 'company_team_page';

  const badHosts = ['facebook.com', 'instagram.com', 'twitter.com', 'x.com', 'pinterest.com', 'youtube.com'];
  if (badHosts.some(h => host === h || host.endsWith(`.${h}`))) return null;

  return 'third_party';
}

function profileUrl(value, sourceUrl, companyDomain, confidence = 0.85) {
  const tier = classifyProfileProof(value, companyDomain);
  if (!tier) return notFound();
  const conf = tier === 'linkedin' ? Math.max(confidence, 0.9)
    : tier === 'company_team_page' ? Math.max(confidence, 0.85)
    : Math.max(confidence, 0.7);
  return makeField(value, 'verified', sourceUrl || value, conf, { proof_tier: tier });
}

function normalizeServiceLines(input) {
  if (!hasValue(input)) return [];
  let arr = [];
  if (Array.isArray(input)) arr = input;
  else if (typeof input === 'string') arr = input.split(/[,\n;|]/);
  else return [];

  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    const s = String(raw || '').trim().replace(/\s+/g, ' ');
    if (!s || s.length < 2 || s.length > 60) continue;
    if (isPlaceholder(s)) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= 12) break;
  }
  return out;
}

function normalizeKeyClients(input) {
  if (!hasValue(input)) return [];
  const arr = Array.isArray(input) ? input : (typeof input === 'string' ? input.split(/[,\n;|]/) : []);
  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    let name = null, kind = 'client';
    if (raw && typeof raw === 'object') {
      name = String(raw.name || raw.client || raw.value || '').trim();
      kind = String(raw.kind || raw.type || 'client').trim();
    } else {
      name = String(raw || '').trim();
    }
    name = name.replace(/\s+/g, ' ');
    if (!name || name.length < 2 || name.length > 60) continue;
    if (isPlaceholder(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, kind });
    if (out.length >= 10) break;
  }
  return out;
}

/* ═══════════ TECH STACK DETECTION ═══════════ */
const TECH_SIGNATURES = [
  // CMS / site builders
  { label: 'WordPress',   category: 'cms', tests: [/wp-content\//i, /wp-includes\//i, /<meta[^>]+name=["']generator["'][^>]+content=["']WordPress/i] },
  { label: 'Webflow',     category: 'cms', tests: [/webflow\.(js|css)/i, /data-wf-page/i, /\.webflow\.io/i, /<html[^>]+data-wf-site/i] },
  { label: 'Squarespace', category: 'cms', tests: [/static\.squarespace\.com/i, /squarespace-cdn\.com/i, /<!-- This is Squarespace/i] },
  { label: 'Wix',         category: 'cms', tests: [/static\.wixstatic\.com/i, /wix-code-sdk/i, /parastorage\.com/i, /<meta[^>]+name=["']generator["'][^>]+content=["']Wix/i] },
  { label: 'Framer',      category: 'cms', tests: [/framerusercontent\.com/i, /framer\.com\/m\//i, /<meta[^>]+name=["']generator["'][^>]+content=["']Framer/i] },
  { label: 'HubSpot CMS', category: 'cms', tests: [/hs-sites\.com/i, /hubspotusercontent/i, /<meta[^>]+name=["']generator["'][^>]+content=["']HubSpot/i] },
  { label: 'Drupal',      category: 'cms', tests: [/sites\/default\/files\//i, /<meta[^>]+name=["']generator["'][^>]+content=["']Drupal/i] },
  { label: 'Ghost',       category: 'cms', tests: [/ghost\/(sdk|portal)/i, /<meta[^>]+name=["']generator["'][^>]+content=["']Ghost/i] },
  { label: 'Contentful',  category: 'cms', tests: [/images\.ctfassets\.net/i, /contentful\.com\/spaces/i] },
  { label: 'Sanity',      category: 'cms', tests: [/cdn\.sanity\.io/i, /apicdn\.sanity\.io/i] },

  // Commerce
  { label: 'Shopify',     category: 'commerce', tests: [/cdn\.shopify\.com/i, /Shopify\.theme/i, /myshopify\.com/i] },
  { label: 'WooCommerce', category: 'commerce', tests: [/woocommerce/i, /wc-blocks/i] },
  { label: 'BigCommerce', category: 'commerce', tests: [/bigcommerce\.com/i, /cdn\d*\.bigcommerce/i] },
  { label: 'Magento',     category: 'commerce', tests: [/\/skin\/frontend\//i, /Mage\.Cookies/i, /magento/i] },
  { label: 'Stripe',      category: 'commerce', tests: [/js\.stripe\.com/i, /checkout\.stripe\.com/i] },

  // Analytics / tracking
  { label: 'Google Analytics 4', category: 'analytics', tests: [/gtag\/js\?id=G-/i, /googletagmanager\.com\/gtag\/js\?id=G-/i] },
  { label: 'Google Tag Manager', category: 'analytics', tests: [/googletagmanager\.com\/gtm\.js/i, /GTM-[A-Z0-9]{4,}/] },
  { label: 'Universal Analytics', category: 'analytics', tests: [/google-analytics\.com\/analytics\.js/i, /UA-\d{4,}-\d+/] },
  { label: 'Meta Pixel',   category: 'analytics', tests: [/connect\.facebook\.net\/[a-z_]+\/fbevents\.js/i, /fbq\(\s*['"]init['"]/i] },
  { label: 'Hotjar',       category: 'analytics', tests: [/static\.hotjar\.com/i, /hjSiteSettings/i, /hjid:/i] },
  { label: 'Microsoft Clarity', category: 'analytics', tests: [/clarity\.ms\/tag/i, /clarity\(["']set["']/i] },
  { label: 'Segment',      category: 'analytics', tests: [/cdn\.segment\.com\/analytics\.js/i, /analytics\.load\(/i] },
  { label: 'Mixpanel',     category: 'analytics', tests: [/cdn\.mxpnl\.com/i, /mixpanel\.init/i] },
  { label: 'Plausible',    category: 'analytics', tests: [/plausible\.io\/js/i] },
  { label: 'Fathom',       category: 'analytics', tests: [/usefathom\.com\/script\.js/i] },
  { label: 'LinkedIn Insight', category: 'analytics', tests: [/snap\.licdn\.com\/li\.lms-analytics/i, /_linkedin_partner_id/i] },
  { label: 'TikTok Pixel', category: 'analytics', tests: [/analytics\.tiktok\.com/i, /ttq\.load\(/i] },
  { label: 'Pinterest Tag', category: 'analytics', tests: [/s\.pinimg\.com\/ct\/core\.js/i, /pintrk\(/i] },

  // Marketing / CRM
  { label: 'HubSpot',      category: 'marketing', tests: [/js\.hs-scripts\.com/i, /js\.hubspot\.com/i, /hsforms\.net/i] },
  { label: 'Mailchimp',    category: 'marketing', tests: [/chimpstatic\.com/i, /list-manage\.com/i, /mc\.us\d+\.list-manage/i] },
  { label: 'Klaviyo',      category: 'marketing', tests: [/static\.klaviyo\.com/i, /klaviyo\.js/i, /a\.klaviyo\.com/i] },
  { label: 'ActiveCampaign', category: 'marketing', tests: [/trackcmp\.net/i, /activehosted\.com/i] },
  { label: 'Marketo',      category: 'marketing', tests: [/munchkin\.marketo\.net/i, /app-.*\.marketo\.com/i] },
  { label: 'Pardot',       category: 'marketing', tests: [/pi\.pardot\.com/i, /pardot\.com\/pd\.js/i] },
  { label: 'Salesforce',   category: 'marketing', tests: [/force\.com\/form/i, /webto\.salesforce\.com/i] },
  { label: 'Calendly',     category: 'marketing', tests: [/assets\.calendly\.com/i, /calendly\.com\/widget/i] },
  { label: 'Typeform',     category: 'marketing', tests: [/embed\.typeform\.com/i, /form\.typeform\.com/i] },
  { label: 'ConvertKit',   category: 'marketing', tests: [/convertkit\.com/i, /f\.convertkit\.com/i] },

  // Support / chat
  { label: 'Intercom',     category: 'support', tests: [/widget\.intercom\.io/i, /intercomSettings/i] },
  { label: 'Drift',        category: 'support', tests: [/js\.driftt\.com/i, /drift\.load/i] },
  { label: 'Zendesk',      category: 'support', tests: [/static\.zdassets\.com/i, /zopim\.com/i] },
  { label: 'Crisp',        category: 'support', tests: [/client\.crisp\.chat/i, /\$crisp\.push/i] },
  { label: 'Tawk.to',      category: 'support', tests: [/embed\.tawk\.to/i] },
  { label: 'LiveChat',     category: 'support', tests: [/cdn\.livechatinc\.com/i] },

  // Frameworks
  { label: 'Next.js',      category: 'framework', tests: [/__NEXT_DATA__/i, /\/_next\/static\//i] },
  { label: 'Nuxt',         category: 'framework', tests: [/__NUXT__/i, /\/_nuxt\//i] },
  { label: 'React',        category: 'framework', tests: [/react(-dom)?[@.-]/i, /data-reactroot/i, /__REACT_DEVTOOLS/i] },
  { label: 'Vue',          category: 'framework', tests: [/vue[@.-]\d/i, /data-v-[a-f0-9]{8}/i, /__VUE__/i] },
  { label: 'Gatsby',       category: 'framework', tests: [/___gatsby/i, /gatsby-image/i] },
  { label: 'Svelte',       category: 'framework', tests: [/svelte-[a-z0-9]{6}/i, /__svelte/i] },
  { label: 'Astro',        category: 'framework', tests: [/astro-island/i, /data-astro-cid/i] },
  { label: 'Angular',      category: 'framework', tests: [/ng-version=/i, /angular[@.-]/i] },

  // CDN / hosting
  { label: 'Cloudflare',   category: 'infra', tests: [/cdnjs\.cloudflare\.com/i, /\/cdn-cgi\//i] },
  { label: 'Vercel',       category: 'infra', tests: [/vercel-insights/i, /\.vercel\.app/i] },
  { label: 'Netlify',      category: 'infra', tests: [/\.netlify\.app/i, /netlify-identity/i] }
];

function parseTechStack(html) {
  if (!html || typeof html !== 'string') return null;

  const buckets = {
    cms: [], commerce: [], analytics: [], marketing: [],
    support: [], framework: [], infra: []
  };
  const all = [];

  for (const sig of TECH_SIGNATURES) {
    if (!sig.tests.some(re => re.test(html))) continue;
    if (buckets[sig.category] && !buckets[sig.category].includes(sig.label)) {
      buckets[sig.category].push(sig.label);
    }
    if (!all.includes(sig.label)) all.push(sig.label);
  }

  if (all.length === 0) return null;

  if (buckets.framework.includes('Next.js') || buckets.framework.includes('Gatsby')) {
    buckets.framework = buckets.framework.filter(x => x !== 'React');
  }
  const cleanedAll = all.filter(label =>
    !(label === 'React' && (buckets.framework.includes('Next.js') || buckets.framework.includes('Gatsby')))
  );

  return { ...buckets, all: cleanedAll };
}

function techStackLabels(techStackValue) {
  if (!techStackValue) return [];
  if (Array.isArray(techStackValue)) return techStackValue;
  if (Array.isArray(techStackValue.all)) return techStackValue.all;
  return [];
}

/* ═══════════ GROWTH SIGNAL INFERENCE ═══════════
   Rules fire ONLY on tools actually detected in the homepage HTML.
   Summary text is templated from those tool names — no model, no invention.
   Highest-priority match wins. Returns null when nothing qualifies.

   Every rule states an observable fact and its direct commercial implication.
   Nothing here claims hiring, funding, or expansion unless separately verified.
*/
const GROWTH_RULES = [
  {
    id: 'paid_acquisition',
    signal_type: 'active_acquisition',
    priority: 1,
    requires_any: ['Meta Pixel', 'TikTok Pixel', 'Pinterest Tag', 'LinkedIn Insight'],
    requires_all: [],
    label: 'Paid acquisition active',
    template: (tools) => `Running ${tools.join(' and ')} on their site — paid social acquisition is live and being tracked.`
  },
  {
    id: 'marketing_automation',
    signal_type: 'marketing_investment',
    priority: 2,
    requires_any: ['HubSpot', 'Marketo', 'Pardot', 'ActiveCampaign', 'Klaviyo', 'Salesforce'],
    requires_all: [],
    label: 'Marketing automation in place',
    template: (tools) => `Paying for ${tools.join(' and ')} — recurring marketing spend and an established nurture operation.`
  },
  {
    id: 'conversion_optimisation',
    signal_type: 'optimisation_active',
    priority: 3,
    requires_any: ['Hotjar', 'Microsoft Clarity', 'Mixpanel', 'Segment'],
    requires_all: [],
    label: 'Conversion optimisation active',
    template: (tools) => `Using ${tools.join(' and ')} to analyse visitor behaviour — actively working on conversion performance.`
  },
  {
    id: 'tracked_measurement',
    signal_type: 'measurement_mature',
    priority: 4,
    requires_any: [],
    requires_all: ['Google Tag Manager', 'Google Analytics 4'],
    label: 'Measurement stack mature',
    template: () => 'Google Tag Manager and GA4 both deployed — measurement infrastructure is in place beyond basic analytics.'
  },
  {
    id: 'sales_motion',
    signal_type: 'sales_capacity',
    priority: 5,
    requires_any: ['Intercom', 'Drift', 'Calendly'],
    requires_all: [],
    label: 'Inbound sales motion',
    template: (tools) => `Running ${tools.join(' and ')} for inbound conversations — staffed to handle live enquiries.`
  },
  {
    id: 'modern_rebuild',
    signal_type: 'recent_web_investment',
    priority: 6,
    requires_any: ['Webflow', 'Framer', 'Next.js', 'Astro', 'Sanity', 'Contentful'],
    requires_all: [],
    label: 'Modern web build',
    template: (tools) => `Site built on ${tools.join(' and ')} — recent investment in web presence rather than a legacy template.`
  },
  {
    id: 'commerce_live',
    signal_type: 'commerce_active',
    priority: 7,
    requires_any: ['Shopify', 'BigCommerce', 'WooCommerce', 'Magento'],
    requires_all: [],
    label: 'Commerce operation live',
    template: (tools) => `Selling through ${tools.join(' and ')} — transactional revenue running alongside service work.`
  }
];

/**
 * Infer a growth signal from the detected tech stack.
 * @param {object|null} techStack - output of parseTechStack()
 * @param {string|null} sourceUrl - the homepage the stack was read from
 * @returns {object} field object with status 'derived', or notFound()
 */
function deriveGrowthFromStack(techStack, sourceUrl = null) {
  const labels = techStackLabels(techStack);
  if (!labels.length) return notFound();

  const present = new Set(labels);

  for (const rule of GROWTH_RULES) {
    const anyMatch = rule.requires_any.filter(t => present.has(t));
    const allMatch = rule.requires_all.every(t => present.has(t));

    const fires = rule.requires_all.length
      ? allMatch
      : anyMatch.length > 0;

    if (!fires) continue;

    const observed = rule.requires_all.length
      ? [...rule.requires_all]
      : anyMatch;

    return makeField(
      {
        signal_type: rule.signal_type,
        label: rule.label,
        summary: rule.template(observed),
        evidence_quote: null,
        signal_date: null,
        observed_tools: observed
      },
      'derived',
      sourceUrl,
      0.75,
      {
        method: 'inferred_from_tech_stack',
        rule_id: rule.id,
        input_field: 'tech_stack',
        observed_tools: observed,
        note: 'Inference from detected tools, not a published announcement.'
      }
    );
  }

  return notFound();
}

function parseHeadEnrichment(headHtml, website) {
  if (!headHtml || typeof headHtml !== 'string') return {};
  const out = {};

  const metaContent = (name) => {
    const re = new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]+content=["']([^"']*)["']`, 'i');
    const re2 = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:name|property)=["']${name}["']`, 'i');
    const m = headHtml.match(re) || headHtml.match(re2);
    return m ? m[1].trim() : null;
  };

  const linkHref = (rel) => {
    const re = new RegExp(`<link[^>]+rel=["']${rel}["'][^>]+href=["']([^"']*)["']`, 'i');
    const re2 = new RegExp(`<link[^>]+href=["']([^"']*)["'][^>]+rel=["']${rel}["']`, 'i');
    const m = headHtml.match(re) || headHtml.match(re2);
    return m ? m[1].trim() : null;
  };

  out.meta_description = metaContent('description');
  out.og_title = metaContent('og:title');
  out.og_description = metaContent('og:description');
  out.twitter_handle = metaContent('twitter:site');
  out.theme_color = metaContent('theme-color');
  out.canonical_url = linkHref('canonical');
  out.favicon_url = linkHref('icon') || linkHref('shortcut icon');

  const langMatch = headHtml.match(/<html[^>]+lang=["']([^"']+)["']/i);
  out.language = langMatch ? langMatch[1].trim() : null;

  if (out.favicon_url && !out.favicon_url.startsWith('http')) {
    try { out.favicon_url = new URL(out.favicon_url, website).href; } catch {}
  }
  if (out.canonical_url && !out.canonical_url.startsWith('http')) {
    try { out.canonical_url = new URL(out.canonical_url, website).href; } catch {}
  }

  return out;
}

function deriveEnrichment(contract) {
  const out = {};

  const email = contract.business_email?.value;
  const domain = contract.company_domain?.value;
  if (email && domain) {
    const emailDomain = String(email).split('@')[1]?.toLowerCase();
    const companyDomain = String(domain).toLowerCase().replace(/^www\./, '');
    if (emailDomain === companyDomain) out.email_domain_type = 'on_domain';
    else if (emailDomain && emailDomain.endsWith(`.${companyDomain}`)) out.email_domain_type = 'subdomain';
    else out.email_domain_type = 'third_party';
  }

  out.has_phone = hasValue(contract.phone_number?.value);
  out.has_decision_maker = hasValue(contract.decision_maker_name?.value);

  const sl = contract.service_lines?.value;
  out.service_line_count = Array.isArray(sl) ? sl.length : 0;

  const kc = contract.key_clients?.value;
  out.key_client_count = Array.isArray(kc) ? kc.length : 0;

  let filled = 0;
  for (const name of CONTRACT_FIELDS) {
    if (name === 'outreach_angle') continue;
    const f = contract[name];
    if (f && hasValue(f.value)) filled++;
  }
  const total = CONTRACT_FIELDS.length - 1;
  out.data_completeness_pct = total > 0 ? Math.round((filled / total) * 100) : 0;

  return out;
}

function assembleCompany(data = {}) {
  const company = {};
  for (const name of CONTRACT_FIELDS) {
    const incoming = data[name];
    if (incoming && typeof incoming === 'object' && 'value' in incoming) {
      company[name] = makeField(
        incoming.value, incoming.status, incoming.source_url,
        incoming.confidence, incoming.derived_from, incoming.evidence
      );
    } else if (hasValue(incoming)) {
      company[name] = DERIVED_FIELDS.includes(name)
        ? derived(incoming, 'direct_input')
        : verified(incoming, null, 0.9);
    } else {
      company[name] = notFound();
    }
  }

  const meta = {};
  for (const name of OPTIONAL_METADATA_FIELDS) {
    const incoming = data[name];
    if (incoming && typeof incoming === 'object' && 'value' in incoming) {
      if (hasValue(incoming.value)) {
        meta[name] = makeField(
          incoming.value, incoming.status, incoming.source_url,
          incoming.confidence, incoming.derived_from
        );
      }
    } else if (hasValue(incoming)) {
      meta[name] = verified(incoming, null, 0.8);
    }
  }
  company.optional_metadata = meta;

  const enrichment = {};
  for (const name of ENRICHMENT_FIELDS) {
    const incoming = data[name];
    if (incoming && typeof incoming === 'object' && 'value' in incoming) {
      enrichment[name] = makeField(
        incoming.value, incoming.status, incoming.source_url,
        incoming.confidence, incoming.derived_from
      );
    } else if (hasValue(incoming)) {
      enrichment[name] = derived(incoming, { method: 'enrichment_extraction' });
    } else {
      enrichment[name] = notFound();
    }
  }
  company.enrichment = enrichment;

  sanitizeContractEmail(company);
  company.contract_version = CONTRACT_VERSION;
  return company;
}

function deriveSeniority(titleField) {
  if (!titleField || !hasValue(titleField.value)) return notFound();
  const t = String(titleField.value).toLowerCase();

  let band = 'unknown';
  if (/\b(ceo|chief executive|president|owner)\b/.test(t)) band = 'c_level';
  else if (/\b(founder|co-founder|cofounder)\b/.test(t)) band = 'founder';
  else if (/\b(managing director|managing partner|principal|partner)\b/.test(t)) band = 'director';
  else if (/\b(director|head of|vp|vice president)\b/.test(t)) band = 'director';
  else if (/\b(manager|lead)\b/.test(t)) band = 'manager';

  return makeField(band, 'derived', null, 0.9, {
    method: 'mapped_from_title',
    input_field: 'decision_maker_title',
    input_value: titleField.value
  });
}

function deriveProofTier(profileUrlField) {
  if (!profileUrlField || !hasValue(profileUrlField.value)) return notFound();
  const tier = profileUrlField.derived_from?.proof_tier
    || classifyProfileProof(profileUrlField.value, null);
  if (!tier) return notFound();
  return makeField(tier, 'derived', null, 1, {
    method: 'classified_from_url',
    input_field: 'decision_maker_profile_url',
    input_value: profileUrlField.value,
    label: PROFILE_PROOF_TIERS[tier]?.label || tier
  });
}

function classifyEmail(email) {
  const parsed = EmailHygiene.inspectEmail(email, { allowReservedDomains: process.env.NODE_ENV === 'test' });
  return parsed.ok ? (parsed.kind === 'role_based' ? 'role_based' : 'named_verified') : 'not_found';
}

// Sanitize the complete email claim, including derived metadata. Missing email
// remains one repairable root blocker; valid repairs rebuild all projections.
function sanitizeContractEmail(contract, companyDomain = null, options = {}) {
  if (!contract || typeof contract !== 'object') return { rejected: false };
  if (companyDomain && !hasValue(contract.company_domain?.value)) contract.company_domain = derived(companyDomain, { method: 'company_domain_normalization' });
  const domain = companyDomain || contract.company_domain?.value || '';
  const current = contract.business_email || {};
  const raw = current.value;
  if (!hasValue(raw)) {
    const dependent = [current, contract.email_status, contract.email_confidence_score, contract.email_source_url];
    const domainType = contract.enrichment instanceof Map ? contract.enrichment.get('email_domain_type') : contract.enrichment?.email_domain_type;
    const hasStaleClaim = [...dependent, domainType].some(field => {
      if (!field || typeof field !== 'object') return false;
      if (field.source_url || field.evidence || Number(field.confidence) > 0) return true;
      // Reset ProfileBuilder represents an ordinary absent email as derived
      // not_found / 0 / null placeholders. Those are not stale claims.
      if (!hasValue(field.value)) return false;
      if (field.value === 'not_found' || Number(field.value) === 0) return false;
      return field.status && !['not_found', 'not_available_in_market', 'not_publicly_available'].includes(field.status);
    });
    contract.business_email = notFound();
    for (const key of ['email_status', 'email_confidence_score', 'email_source_url']) if (key in contract) contract[key] = notFound();
    if (contract.enrichment instanceof Map && contract.enrichment.has('email_domain_type')) contract.enrichment.set('email_domain_type', notFound());
    else if (contract.enrichment && 'email_domain_type' in contract.enrichment) contract.enrichment.email_domain_type = notFound();
    return hasStaleClaim ? { rejected: true, reason: 'stale_email_claim' } : { rejected: false };
  }
  const parsed = EmailHygiene.inspectEmail(raw, {
    companyDomain: domain || undefined,
    requireDomainMatch: true,
    allowPersonal: false,
    ...options
  });
  if (parsed.ok) {
    let sanitized = String(raw) !== parsed.email;
    const nextStatus = parsed.kind === 'role_based' ? 'role_based' : 'named_verified';
    if (current.status !== nextStatus) sanitized = true;
    current.value = parsed.email;
    current.status = nextStatus;
    const evidenceKey = current.evidence ? 'evidence' : current.derived_from?.evidence_quote ? 'derived_from' : null;
    if (evidenceKey) {
      const quote = String(evidenceKey === 'evidence' ? current.evidence : current.derived_from.evidence_quote);
      const candidates = EmailHygiene.extractEmailCandidates(quote);
      const accepted = EmailHygiene.extractEmails(quote, { companyDomain: domain, requireDomainMatch: true, allowPersonal: false, ...options });
      const allClean = candidates.length > 0 && candidates.every(candidate => EmailHygiene.parseEmailCandidate(candidate, { companyDomain: domain, requireDomainMatch: true, allowPersonal: false, ...options }).ok);
      if (!allClean || !accepted.includes(parsed.email)) {
        if (evidenceKey === 'evidence') current.evidence = null;
        else delete current.derived_from.evidence_quote;
        sanitized = true;
      }
    }
    contract.business_email = current;
    contract.email_status = derived(current.status, { method: 'email_hygiene_classification' });
    contract.email_confidence_score = derived(Number(current.confidence) || 0, { method: 'computed_from_source_quality' });
    contract.email_source_url = derived(current.source_url || null, { method: 'extraction_page' });
    return { rejected: false, sanitized, email: parsed.email };
  }

  contract.business_email = notFound();
  for (const key of ['email_status', 'email_confidence_score', 'email_source_url']) {
    if (key in contract) contract[key] = notFound();
  }
  if (contract.enrichment instanceof Map && contract.enrichment.has('email_domain_type')) contract.enrichment.set('email_domain_type', notFound());
  else if (contract.enrichment && 'email_domain_type' in contract.enrichment) contract.enrichment.email_domain_type = notFound();
  return { rejected: true, reason: parsed.reason };
}

function validateOutreachAngle(angleText, citedFields, contract) {
  if (!hasValue(angleText)) return notFound();
  const text = String(angleText).trim();
  if (text.length < 30 || text.length > 400) return notFound();

  const cited = Array.isArray(citedFields) ? citedFields.filter(f => typeof f === 'string') : [];
  const validCitations = cited.filter(f => {
    const field = contract?.[f];
    if (field && hasValue(field.value)) return true;
    // growth_signal moved to optional metadata — still citable
    const metaField = contract?.optional_metadata?.[f];
    return metaField && hasValue(metaField.value);
  });

  if (validCitations.length < 2) return notFound();

  return makeField(text, 'derived', null, 0.8, {
    method: 'synthesis_of_gated_evidence',
    cited_fields: validCitations
  });
}

function checkDeliverable(contract, candidateCount = 30) {
  sanitizeContractEmail(contract);
  const tier = getDensityTier(candidateCount);
  const requiredSourced = getRequiredSourcedFields(tier);
  const relaxedSourced = SOURCED_FIELDS.filter(f => !requiredSourced.includes(f));

  const blockingFields = [];
  const reasons = [];
  const relaxedFields = [];

  for (const name of requiredSourced) {
    const f = contract[name];
    if (!f || !hasValue(f.value)) {
      blockingFields.push(name);
      reasons.push(`${name}: no real value (tier: ${tier})`);
      continue;
    }
    if (!f.source_url) {
      blockingFields.push(name);
      reasons.push(`${name}: value present but no source_url (tier: ${tier})`);
      continue;
    }
    let okStatuses = SOURCED_OK_STATUSES;
    if (name === 'business_email') okStatuses = EMAIL_OK_STATUSES;
    else if (name === 'decision_maker_profile_url') okStatuses = PROFILE_URL_OK_STATUSES;
    if (!okStatuses.includes(f.status)) {
      blockingFields.push(name);
      reasons.push(`${name}: status "${f.status}" not acceptable (tier: ${tier})`);
    }
  }

  for (const name of relaxedSourced) {
    const f = contract[name];
    if (!f || !hasValue(f.value)) {
      relaxedFields.push(name);
      contract[name] = notAvailableInMarket(name, tier);
    }
  }

  for (const name of DERIVED_FIELDS) {
    if (['email_status', 'email_confidence_score', 'email_source_url'].includes(name) && !hasValue(contract.business_email?.value)) continue;
    if (name === 'decision_maker_seniority') {
      const t = contract.decision_maker_title;
      if (!t || !hasValue(t.value)) continue;
    }
    if (name === 'decision_maker_proof_tier') {
      const u = contract.decision_maker_profile_url;
      if (!u || !hasValue(u.value)) continue;
    }
    if (name === 'outreach_angle') continue;

    const f = contract[name];
    if (!f || !hasValue(f.value)) {
      blockingFields.push(name);
      reasons.push(`${name}: derived value missing (tier: ${tier})`);
    }
  }

  const email = contract.business_email?.value;
  if (hasValue(email)) {
    const parsed = EmailHygiene.inspectEmail(email, {
      companyDomain: contract.company_domain?.value || undefined,
      requireDomainMatch: true,
      allowPersonal: false
    });
    if (!parsed.ok) {
      if (!blockingFields.includes('business_email')) blockingFields.push('business_email');
      reasons.push(`business_email: rejected by email hygiene (${parsed.reason})`);
    }
  }

  if (requiredSourced.includes('decision_maker_profile_url')) {
    const u = contract.decision_maker_profile_url;
    if (u && hasValue(u.value)) {
      const proof = classifyProfileProof(u.value, contract.company_domain?.value);
      if (!proof) {
        if (!blockingFields.includes('decision_maker_profile_url')) blockingFields.push('decision_maker_profile_url');
        reasons.push('decision_maker_profile_url: not a valid profile/team/press URL');
      }
    }
  }

  const phone = contract.phone_number?.value;
  if (hasValue(phone)) {
    const digits = String(phone).replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15) {
      if (!blockingFields.includes('phone_number')) blockingFields.push('phone_number');
      reasons.push('phone_number: digit count out of range');
    }
  }

  const unique = Array.from(new Set(blockingFields));

  return {
    deliverable: unique.length === 0,
    density_tier: tier,
    required_sourced_fields: requiredSourced.length,
    relaxed_fields: relaxedFields,
    blocking_fields: unique,
    blockingFields: unique,
    missingHardFields: unique,
    reasons,
    total_fields: CONTRACT_FIELDS.length,
    filled_fields: CONTRACT_FIELDS.length - unique.length,
    contract_version: CONTRACT_VERSION
  };
}

function summarizeCompany(contract) {
  let sourcedFilled = 0, derivedFilled = 0, missing = 0, relaxed = 0;

  for (const name of SOURCED_FIELDS) {
    const f = contract[name];
    if (f && f.status === 'not_available_in_market') { relaxed++; continue; }
    if (f && hasValue(f.value) && f.source_url) sourcedFilled++;
    else missing++;
  }
  for (const name of DERIVED_FIELDS) {
    if (name === 'outreach_angle') continue;
    const f = contract[name];
    if (f && hasValue(f.value)) derivedFilled++;
    else missing++;
  }

  const countedTotal = CONTRACT_FIELDS.length - 1;
  const filled = sourcedFilled + derivedFilled;
  const meta = contract.optional_metadata || {};
  const metaCount = Object.keys(meta).length;
  const enrichmentFilled = Object.values(contract.enrichment || {}).filter(f => hasValue(f?.value)).length;

  return {
    contract_version: CONTRACT_VERSION,
    total_fields: CONTRACT_FIELDS.length,
    counted_total: countedTotal,
    sourced_filled: sourcedFilled,
    sourced_total: SOURCED_FIELDS.length,
    derived_filled: derivedFilled,
    derived_total: DERIVED_FIELDS.length - 1,
    relaxed_fields: relaxed,
    filled_fields: filled,
    missing_fields: missing,
    optional_metadata_count: metaCount,
    enrichment_filled: enrichmentFilled,
    enrichment_total: ENRICHMENT_FIELDS.length,
    has_outreach_angle: hasValue(contract.outreach_angle?.value),
    has_tech_stack: hasValue(meta.tech_stack?.value),
    has_growth_signal: hasValue(meta.growth_signal?.value),
    growth_signal_inferred: meta.growth_signal?.derived_from?.method === 'inferred_from_tech_stack',
    verifiedFields: sourcedFilled,
    rangeOnlyFields: 0,
    missingFields: missing,
    completenessRatio: Number((filled / countedTotal).toFixed(2))
  };
}

function isLegacyContract(contract) {
  if (!contract || typeof contract !== 'object') return true;
  if (contract.contract_version === CONTRACT_VERSION) return false;
  if (['v5.3', 'v5.2', 'v5.1', 'v5', 'v4.2', 'v4.1', 'v4'].includes(contract.contract_version)) return true;
  return 'annual_revenue_range' in contract
    || 'employee_count' in contract
    || 'employee_count_range' in contract
    || 'decision_maker_linkedin' in contract;
}

module.exports = {
  CONTRACT_VERSION,
  CONTRACT_FIELDS,
  SOURCED_FIELDS,
  DERIVED_FIELDS,
  ENRICHMENT_FIELDS,
  OPTIONAL_METADATA_FIELDS,
  CORE_SOURCED_FIELDS,
  MEDIUM_RELAXED_FIELDS,
  THIN_RELAXED_FIELDS,
  SOURCED_OK_STATUSES,
  EMAIL_OK_STATUSES,
  PROFILE_URL_OK_STATUSES,
  PROFILE_PROOF_TIERS,
  TECH_SIGNATURES,
  GROWTH_RULES,
  getDensityTier,
  getRequiredSourcedFields,
  makeField,
  verified,
  rangeOnly,
  derived,
  notFound,
  notAvailableInMarket,
  hasValue,
  isPlaceholder,
  assembleCompany,
  classifyProfileProof,
  profileUrl,
  normalizeServiceLines,
  normalizeKeyClients,
  parseTechStack,
  techStackLabels,
  deriveGrowthFromStack,
  parseHeadEnrichment,
  deriveEnrichment,
  deriveSeniority,
  deriveProofTier,
  classifyEmail,
  sanitizeContractEmail,
  validateOutreachAngle,
  checkDeliverable,
  summarizeCompany,
  isLegacyContract
};
