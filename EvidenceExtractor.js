// EvidenceExtractor.js
// Deterministic, source-bound extraction and ICP-fit checks. No model calls.
// Every returned fact carries its evidence URL and (where possible) a quote.
'use strict';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'their',
  'are', 'our', 'who', 'what', 'when', 'where', 'how', 'company', 'companies',
  'business', 'businesses', 'service', 'services', 'solution', 'solutions',
  'best', 'top', 'find', 'looking', 'look', 'need', 'based', 'local', 'near',
  'must', 'have', 'has', 'not', 'only', 'other', 'than', 'more', 'most',
  'inc', 'llc', 'ltd', 'limited', 'plc', 'corp', 'corporation', 'group', 'co'
]);

const COUNTRY_ALIASES = {
  'united states': ['united states', 'united states of america', 'usa', 'u.s.a.', 'us', 'u.s.'],
  'united kingdom': ['united kingdom', 'uk', 'u.k.', 'great britain', 'england'],
  'uae': ['uae', 'u.a.e.', 'united arab emirates'],
  'nigeria': ['nigeria'],
  'canada': ['canada'],
  'australia': ['australia'],
  'germany': ['germany'],
  'france': ['france'],
  'india': ['india'],
  'singapore': ['singapore'],
  'netherlands': ['netherlands'],
  'south africa': ['south africa'],
  'kenya': ['kenya']
};

const BAD_EMAIL_LOCAL = /^(no-?reply|donotreply|example|test|privacy|abuse|postmaster|webmaster|sentry|mailer-daemon)$/i;
const BAD_EMAIL_TLDS = /\.(png|jpe?g|gif|webp|svg|css|js|woff2?)$/i;

function decodeEntities(value = '') {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘' };
  return String(value)
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (_, n) => {
      const code = n[0].toLowerCase() === 'x' ? parseInt(n.slice(1), 16) : parseInt(n, 10);
      try { return String.fromCodePoint(code); } catch { return ' '; }
    })
    .replace(/&([a-z]+);/gi, (m, name) => named[name.toLowerCase()] ?? m);
}

function cleanText(value = '') {
  return decodeEntities(String(value)).replace(/\u00a0/g, ' ').replace(/[ \t\r\f\v]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

function htmlToText(html = '') {
  return cleanText(String(html)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<(svg|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(?:p|div|li|h[1-6]|section|article|header|footer|nav|main|aside|ul|ol|tr|table|form)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' '));
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}

function sameDomain(url, domain) {
  const host = hostOf(url);
  const d = String(domain || '').toLowerCase().replace(/^www\./, '');
  return Boolean(host && d && (host === d || host.endsWith(`.${d}`)));
}

function absoluteUrl(href, base) {
  try { return new URL(href, base).toString().split('#')[0]; } catch { return null; }
}

function extractLinks(html, baseUrl) {
  const links = [];
  const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) && links.length < 300) {
    const url = absoluteUrl(decodeEntities(m[1]), baseUrl);
    if (url) links.push({ url, text: cleanText(m[2].replace(/<[^>]+>/g, ' ')).slice(0, 120) });
  }
  return links;
}

function extractJsonLd(html = '') {
  const objects = [];
  const re = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(String(html)))) {
    const raw = decodeEntities(m[1]).trim().replace(/^\s*<!--|-->\s*$/g, '');
    try {
      const parsed = JSON.parse(raw);
      const visit = node => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) { node.forEach(visit); return; }
        objects.push(node);
        if (node['@graph']) visit(node['@graph']);
      };
      visit(parsed);
    } catch { /* malformed JSON-LD is ignored, never guessed */ }
  }
  return objects;
}

function metaContent(html, names) {
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const patterns = [
      new RegExp(`<meta\\b[^>]*(?:property|name)=["']${escaped}["'][^>]*content=["']([^"']+)["'][^>]*>`, 'i'),
      new RegExp(`<meta\\b[^>]*content=["']([^"']+)["'][^>]*(?:property|name)=["']${escaped}["'][^>]*>`, 'i')
    ];
    for (const p of patterns) {
      const match = String(html || '').match(p);
      if (match?.[1]) return decodeEntities(match[1]).trim();
    }
  }
  return null;
}

function excerptAround(text, needle, radius = 100) {
  const source = cleanText(text);
  const idx = source.toLowerCase().indexOf(String(needle || '').toLowerCase());
  if (idx < 0) return source.slice(0, 220);
  return source.slice(Math.max(0, idx - radius), Math.min(source.length, idx + String(needle).length + radius)).trim();
}

function normalizePhone(raw) {
  if (!raw) return null;
  let value = decodeEntities(String(raw)).trim();
  if (/^00/.test(value)) value = `+${value.slice(2)}`;
  const plus = value.trim().startsWith('+') ? '+' : '';
  const digits = value.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) return null;
  // Reject obvious dates, IDs, and decimal/CSS fragments.
  if (/^(19|20)\d{6}$/.test(digits) || /^0{5,}/.test(digits)) return null;
  return `${plus}${digits}`;
}

function extractContactEvidence(html = '', website = '') {
  const source = String(html || '');
  const text = htmlToText(source);
  const domain = hostOf(website);
  const links = extractLinks(source, website);
  const contactLink = links.find(l => sameDomain(l.url, domain) && /contact|get-in-touch|impressum/i.test(`${l.url} ${l.text}`));
  const sourceUrl = contactLink?.url || website;
  const mailtos = [...source.matchAll(/mailto:([^"'\s?<>]+)/gi)].map(m => decodeURIComponentSafe(m[1]));
  const visible = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [];
  const emails = [];
  for (const raw of [...mailtos, ...visible]) {
    const email = raw.trim().replace(/[.,;:)\]]+$/, '').toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) continue;
    const [local, emailDomain] = email.split('@');
    if (BAD_EMAIL_LOCAL.test(local) || BAD_EMAIL_TLDS.test(email) || /^(example|email|domain|sentry|wixpress)\./.test(emailDomain)) continue;
    if (/^(2x|3x|u\+|0x)/i.test(local)) continue;
    if (emails.some(e => e.value === email)) continue;
    const ownDomain = emailDomain === domain || emailDomain.endsWith(`.${domain}`);
    const generic = /^(info|hello|contact|sales|office|enquiries|inquiries|support|admin|team|hi|mail|reception)$/i.test(local);
    emails.push({
      value: email,
      status: generic ? 'role_based' : 'verified',
      confidence: ownDomain ? (generic ? 0.92 : 0.98) : 0.55,
      source_url: sourceUrl,
      evidence_quote: excerptAround(text, email)
    });
  }
  emails.sort((a, b) => (Number(b.value.endsWith(`@${domain}`)) - Number(a.value.endsWith(`@${domain}`))) || (b.confidence - a.confidence));

  const telCandidates = [...source.matchAll(/href=["']tel:([^"']+)["']/gi)].map(m => m[1]);
  const textPhones = text.match(/(?:\+?\d{1,3}[\s().-]*)?(?:\(?\d{2,4}\)?[\s.-]*)?\d{3,4}[\s.-]+\d{4}(?:\s*(?:ext|x)\.?\s*\d{1,5})?/g) || [];
  const phones = [];
  for (const raw of [...telCandidates, ...textPhones]) {
    const value = normalizePhone(raw);
    if (!value || phones.some(p => p.value === value)) continue;
    phones.push({ value, status: 'verified', confidence: telCandidates.includes(raw) ? 0.98 : 0.78, source_url: sourceUrl, evidence_quote: excerptAround(text, raw) });
  }
  return { emails, phones, contactUrl: contactLink?.url || null, links };
}

function decodeURIComponentSafe(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function flattenValues(value, out = []) {
  if (value == null) return out;
  if (Array.isArray(value)) { value.forEach(v => flattenValues(v, out)); return out; }
  if (typeof value === 'object') {
    for (const key of ['name', 'itemListElement', 'item', 'itemOffered', 'knowsAbout', 'makesOffer']) {
      if (value[key] !== undefined) flattenValues(value[key], out);
    }
    return out;
  }
  if (typeof value === 'string' && value.trim().length >= 2) out.push(value.trim());
  return out;
}

function extractLocationEvidence(html, website) {
  const text = htmlToText(html);
  const jsonLd = extractJsonLd(html);
  for (const node of jsonLd) {
    const addresses = [];
    const collect = value => {
      if (!value) return;
      if (Array.isArray(value)) { value.forEach(collect); return; }
      if (typeof value === 'object') addresses.push(value);
    };
    collect(node.address);
    collect(node.location?.address);
    for (const address of addresses) {
      const city = cleanText(address.addressLocality || address.addressRegion || '');
      const rawCountry = address.addressCountry;
      const country = cleanText(typeof rawCountry === 'object' ? (rawCountry.name || '') : (rawCountry || ''));
      if (city || country) {
        const quote = [address.streetAddress, city, address.addressRegion, address.postalCode, country].filter(Boolean).join(', ');
        return {
          city: city || null,
          country: expandCountryCode(country) || null,
          source_url: website,
          evidence_quote: quote,
          confidence: 0.98
        };
      }
    }
  }

  // Conservative visible-text patterns: "City, Country" or US/UK/CA postal address.
  const countries = Object.values(COUNTRY_ALIASES).flat().filter(c => c.length > 3).sort((a, b) => b.length - a.length);
  const countryPattern = countries.map(escapeRegExp).join('|');
  const cityCountry = text.match(new RegExp(`\\b([A-Z][A-Za-z.'-]*(?:\\s+[A-Z][A-Za-z.'-]*){0,2}),\\s*(${countryPattern})\\b`, 'i'));
  if (cityCountry && !/^(contact|located|office|based|welcome|visit)$/i.test(cityCountry[1])) {
    return {
      city: titleCase(cityCountry[1]),
      country: canonicalCountry(cityCountry[2]),
      source_url: website,
      evidence_quote: excerptAround(text, cityCountry[0]),
      confidence: 0.86
    };
  }
  const usAddress = text.match(/\b([A-Z][A-Za-z.'-]*(?:\s+[A-Z][A-Za-z.'-]*){0,2}),\s*([A-Z]{2})\s+\d{5}(?:-\d{4})?\b/);
  if (usAddress) {
    return { city: usAddress[1], country: 'United States', region: usAddress[2], source_url: website, evidence_quote: excerptAround(text, usAddress[0]), confidence: 0.9 };
  }
  // Explicit self-location statements are stronger than incidental city names
  // elsewhere in articles or service-area copy.
  const US_STATES = new Set(['AL','AK','AZ','AR','CA','CO','CT','DE','FL','GA','HI','ID','IL','IN','IA','KS','KY','LA','ME','MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ','NM','NY','NC','ND','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VT','VA','WA','WV','WI','WY','DC','Alabama','Alaska','Arizona','Arkansas','California','Colorado','Connecticut','Delaware','Florida','Georgia','Hawaii','Idaho','Illinois','Indiana','Iowa','Kansas','Kentucky','Louisiana','Maine','Maryland','Massachusetts','Michigan','Minnesota','Mississippi','Missouri','Montana','Nebraska','Nevada','New Hampshire','New Jersey','New Mexico','New York','North Carolina','North Dakota','Ohio','Oklahoma','Oregon','Pennsylvania','Rhode Island','South Carolina','South Dakota','Tennessee','Texas','Utah','Vermont','Virginia','Washington','West Virginia','Wisconsin','Wyoming']);
  const selfLocationPatterns = [
    /\b(?:based|located|headquartered)\s+in\s+([A-Z][A-Za-z'-]*(?:\s+[A-Z][A-Za-z'-]*){0,2})(?:,\s*([A-Z]{2}|[A-Z][A-Za-z'-]*(?:\s+[A-Z][A-Za-z'-]*){0,2}))?/,
    /\b(?:agency|firm|studio|practice|company)\s+in\s+([A-Z][A-Za-z'-]*(?:\s+[A-Z][A-Za-z'-]*){0,2})(?:,\s*([A-Z]{2}|[A-Z][A-Za-z'-]*(?:\s+[A-Z][A-Za-z'-]*){0,2}))?/
  ];
  for (const pattern of selfLocationPatterns) {
    const match = text.match(pattern);
    if (!match) continue;
    const qualifier = cleanText(match[2] || '');
    const country = US_STATES.has(qualifier) ? 'United States' : (qualifier ? canonicalCountry(qualifier) : null);
    return { city: titleCase(match[1]), country, source_url: website, evidence_quote: excerptAround(text, match[0]), confidence: 0.88 };
  }

  return { city: null, country: null, source_url: website, evidence_quote: null, confidence: 0 };
}

function expandCountryCode(code) {
  const map = { US: 'United States', USA: 'United States', GB: 'United Kingdom', UK: 'United Kingdom', NG: 'Nigeria', CA: 'Canada', AU: 'Australia', AE: 'United Arab Emirates', DE: 'Germany', FR: 'France', IN: 'India', KE: 'Kenya', ZA: 'South Africa', SG: 'Singapore', NL: 'Netherlands' };
  const upper = String(code || '').trim().toUpperCase();
  return map[upper] || (String(code || '').length > 2 ? String(code).trim() : null);
}

function canonicalCountry(value) {
  const normalized = normalizeTerm(value);
  for (const [canonical, aliases] of Object.entries(COUNTRY_ALIASES)) {
    if (aliases.some(a => normalizeTerm(a) === normalized)) return titleCase(canonical);
  }
  return expandCountryCode(value) || cleanText(value);
}

function titleCase(value) {
  return String(value || '').toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase());
}

function normalizeTerm(value) {
  return String(value || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
}

function escapeRegExp(value) { return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function significantTerms(value) {
  const phrase = normalizeTerm(value);
  if (!phrase) return [];
  const words = phrase.split(/\s+/).filter(w => w.length >= 3 && !STOP_WORDS.has(w));
  return words.length ? [...new Set(words)] : phrase.split(/\s+/).filter(Boolean);
}

function stemToken(word) {
  if (word.endsWith('ies') && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith('ices') && word.length > 5) return word.slice(0, -1);
  if (/^(services|firms|listings|profiles|products|clients)$/.test(word)) return word.slice(0, -1);
  return word;
}
function phraseTokens(value) { return normalizeTerm(value).split(/\s+/).filter(Boolean).map(stemToken).join(' '); }
function phrasePresent(text, phrase) {
  const p = phraseTokens(phrase);
  if (!p || p.length < 3) return false;
  return ` ${phraseTokens(text)} `.includes(` ${p} `);
}

function termsForIcp(icp = {}) {
  const industryRaw = [
    icp.firmographics?.industries?.primary,
    ...(icp.firmographics?.industries?.sub_industries || [])
  ].filter(Boolean);
  // Positive signals (hiring, funding, etc.) and city names are not industry
  // evidence. Search keywords are only a fallback for a sparse ICP.
  const locationWords = new Set((icp.firmographics?.locations?.must_have || []).flatMap(l => significantTerms(`${l.city || ''} ${l.country || ''}`)));
  const raw = industryRaw.length ? industryRaw : (icp.search_keywords || []);
  const terms = new Set();
  for (const item of raw) {
    for (const term of significantTerms(item)) if (!locationWords.has(term)) terms.add(term);
  }
  return [...terms];
}

function locationAssessment(icp = {}, evidence = {}) {
  const required = (icp.firmographics?.locations?.must_have || []).filter(Boolean);
  if (!required.length) return { status: 'not_constrained', score: 0, reasons: [] };
  const knownCity = normalizeTerm(evidence.city);
  const knownCountry = normalizeTerm(evidence.country);
  const text = [evidence.text, evidence.snippet].filter(Boolean).join(' ');
  const evaluations = required.map(loc => {
    const evaluatePart = (requiredValue, knownValue, aliases = null) => {
      const wanted = normalizeTerm(requiredValue);
      if (!wanted) return 'matched';
      if (knownValue) {
        if (aliases) return aliases(wanted).includes(knownValue) ? 'matched' : 'conflict';
        return phrasePresent(knownValue, wanted) ? 'matched' : 'conflict';
      }
      if (aliases) return aliases(wanted).some(alias => phrasePresent(text, alias)) ? 'matched' : 'unknown';
      return phrasePresent(text, wanted) ? 'matched' : 'unknown';
    };
    return {
      city: evaluatePart(loc.city, knownCity),
      country: evaluatePart(loc.country, knownCountry, countryAliases)
    };
  });
  if (evaluations.some(e => e.city === 'matched' && e.country === 'matched')) {
    return { status: 'matched', score: knownCity || knownCountry ? 25 : 18, reasons: [knownCity || knownCountry ? 'Explicit company location matches the required ICP location' : 'Required ICP location is explicitly evidenced in source text'] };
  }
  // Explicit structured/"based in" facts are authoritative over incidental
  // target-city mentions in blog copy. Unknown is not treated as a mismatch.
  if ((knownCity || knownCountry) && evaluations.every(e => e.city === 'conflict' || e.country === 'conflict')) {
    return { status: 'mismatch', score: -50, reasons: [`Explicit location (${[evidence.city, evidence.country].filter(Boolean).join(', ')}) does not match the ICP`] };
  }
  return { status: 'unknown', score: -4, reasons: ['No source-backed ICP location match yet'] };
}

function countryAliases(normalizedCountry) {
  for (const aliases of Object.values(COUNTRY_ALIASES)) {
    if (aliases.some(a => normalizeTerm(a) === normalizedCountry)) return aliases.map(normalizeTerm);
  }
  return [normalizedCountry];
}

function assessIcpFit({ icp = {}, text = '', city = '', country = '', snippet = '', candidateName = '', domain = '', structuredTypes = [] } = {}) {
  const combined = cleanText([text, snippet].filter(Boolean).join('\n')).slice(0, 50000);
  const normalized = normalizeTerm(combined);
  const industryTerms = termsForIcp(icp);
  const matchedTerms = industryTerms.filter(term => new RegExp(`\\b${escapeRegExp(term)}\\b`, 'i').test(normalized));
  const exclusions = (icp.exclusions || []).filter(item => significantTerms(item).length > 0);
  const identityText = cleanText(`${candidateName} ${combined.slice(0, 6000)}`);
  const matchedExclusions = exclusions.filter(item => {
    if (!phrasePresent(identityText, item)) return false;
    return identityText.split(/[.!?\n;]+/).some(segment => {
      const normalizedSegment = phraseTokens(segment);
      const normalizedPhrase = phraseTokens(item);
      const index = normalizedSegment.indexOf(normalizedPhrase);
      if (index < 0) return false;
      const prefix = normalizedSegment.slice(0, index).trim().split(/\s+/).slice(-7).join(' ');
      if (/\b(not (?:just|only)|no ordinary)\b/.test(prefix)) return true;
      return !/(?:^| )(?:not|no|never|without|avoid|exclude|excluding|isnt|arent|dont)(?: [a-z0-9]+){0,3}$/i.test(prefix);
    });
  });
  const location = locationAssessment(icp, { text: combined, city, country, snippet });
  const hardMismatchReasons = [];
  const genericTypes = new Set(['organization', 'localbusiness', 'corporation', 'professionalservice', 'store', 'brand', 'businesss', 'company']);
  const specificTypes = [...new Set((Array.isArray(structuredTypes) ? structuredTypes : [structuredTypes]).flatMap(t => String(t || '').split(/[,\s]+/)).map(normalizeTerm).filter(t => t && !genericTypes.has(t.replace(/\s+/g, ''))))];
  const conflictingType = specificTypes.find(type => {
    const typeTerms = significantTerms(type);
    return typeTerms.length && !typeTerms.some(t => industryTerms.includes(t));
  });
  if (conflictingType) hardMismatchReasons.push(`Structured business type "${conflictingType}" conflicts with the requested industry`);
  if (matchedExclusions.length) hardMismatchReasons.push(`Matched hard exclusion: ${matchedExclusions[0]}`);
  if (location.status === 'mismatch') hardMismatchReasons.push(...location.reasons);
  // One generic word such as "marketing" is weak; two terms or a primary industry phrase is strong.
  const primary = icp.firmographics?.industries?.primary;
  const primaryPhrase = primary && phrasePresent(combined, primary);
  const industryScore = primaryPhrase ? 35 : Math.min(30, matchedTerms.length * 12);
  if (industryTerms.length && industryScore === 0 && combined.length > 120) hardMismatchReasons.push('No source-backed ICP industry/service evidence');
  const positiveMatches = (icp.positive_signals || []).filter(s => phrasePresent(combined, s));
  const score = Math.max(0, Math.min(100, industryScore + location.score + Math.min(15, positiveMatches.length * 5) + (domain ? 5 : 0)));
  return {
    eligible: hardMismatchReasons.length === 0 && industryScore > 0,
    score,
    industry_score: industryScore,
    matched_terms: matchedTerms.slice(0, 12),
    matched_positive_signals: positiveMatches.slice(0, 6),
    matched_exclusions: matchedExclusions,
    location_status: location.status,
    hard_mismatch_reasons: hardMismatchReasons,
    evidence_excerpt: evidenceForTerms(combined, matchedTerms),
    candidate_name: candidateName
  };
}

function evidenceForTerms(text, terms) {
  const sentences = cleanText(text).split(/(?<=[.!?])\s+|\n+/).filter(s => s.length >= 25 && s.length <= 350);
  for (const term of terms) {
    const sentence = sentences.find(s => new RegExp(`\\b${escapeRegExp(term)}\\b`, 'i').test(s));
    if (sentence) return sentence.slice(0, 300);
  }
  return cleanText(text).slice(0, 280);
}

function isRelevantResult(result, candidate = {}) {
  if (!result?.url) return false;
  if (candidate.domain && sameDomain(result.url, candidate.domain)) return true;
  const nameTokens = significantTerms(candidate.company_name || candidate.name || '');
  if (!nameTokens.length) return false;
  const blob = normalizeTerm(`${result.title || ''} ${result.content || ''} ${result.url || ''}`);
  const matches = nameTokens.filter(t => new RegExp(`\\b${escapeRegExp(t)}\\b`, 'i').test(blob)).length;
  if (nameTokens.length === 1) {
    // A lone brand word (Nova, Apex, Orbit) is not entity proof off-domain.
    return matches === 1 && Boolean(candidate.domain && blob.includes(normalizeTerm(candidate.domain)));
  }
  return matches >= Math.min(2, nameTokens.length);
}

function companyNameTokens(name) { return significantTerms(name); }

module.exports = {
  cleanText,
  htmlToText,
  hostOf,
  sameDomain,
  extractLinks,
  extractJsonLd,
  metaContent,
  extractContactEvidence,
  extractLocationEvidence,
  flattenValues,
  normalizePhone,
  normalizeTerm,
  significantTerms,
  phrasePresent,
  assessIcpFit,
  locationAssessment,
  isRelevantResult,
  companyNameTokens,
  canonicalCountry,
  excerptAround
};
