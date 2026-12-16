// EmailHygiene.js
// Deterministic B2B email hygiene. Syntax and MX alone are insufficient:
// masked/template addresses, code fragments and unrelated-domain aliases must
// never become company contacts. No network or AI calls are made here.
'use strict';

const { domainToASCII } = require('node:url');

const ROLE_PREFIXES = new Set([
  'info', 'support', 'contact', 'hello', 'admin', 'office', 'enquiries',
  'inquiries', 'sales', 'hi', 'hey', 'team', 'mail', 'reception',
  'help', 'service', 'services', 'billing', 'accounts', 'press', 'media',
  'marketing', 'careers', 'jobs', 'hr', 'legal', 'privacy', 'enquiry'
]);
const ROLE_COMPACT = new Set([...ROLE_PREFIXES].map(v => v.replace(/[^a-z0-9]/g, '')));
const PERSONAL_DOMAINS = new Set([
  'gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'live.com',
  'aol.com', 'icloud.com', 'mail.ru', 'proton.me', 'protonmail.com', 'pm.me'
]);
const JUNK_DOMAINS = new Set([
  'example.com', 'example.org', 'example.net', 'domain.com', 'email.com',
  'yourdomain.com', 'sentry.io', 'wixpress.com', 'sentry-next.wixpress.com',
  'godaddy.com', 'schema.org'
]);
const ASSET_TLDS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'css', 'js', 'mjs', 'json',
  'woff', 'woff2', 'ttf', 'otf', 'ico', 'avif', 'mp4', 'webm', 'pdf', 'xml'
]);
const RESERVED_TLDS = new Set(['test', 'invalid', 'localhost', 'example', 'local', 'internal', 'onion']);
const AUTOMATED_COMPACT = new Set([
  'noreply', 'donotreply', 'donotrespond', 'mailerdaemon', 'postmaster',
  'abuse', 'webmaster', 'hostmaster', 'bounce', 'bounces', 'returnpath',
  'unsubscribe', 'sentry', 'privacy'
]);
const PLACEHOLDER_COMPACT = new Set([
  'yourname', 'youremail', 'yourmail', 'yourdomain', 'yourcompany', 'yourbusiness',
  'myname', 'myemail', 'username', 'useremail', 'email', 'user', 'us', 'me', 'name', 'firstname', 'lastname',
  'firstnamelastname', 'companyname', 'emailaddress', 'sample', 'placeholder',
  'example', 'test', 'testing', 'dummy', 'fake', 'invalid', 'redacted', 'masked',
  'hidden', 'johndoe', 'janedoe'
]);
const TEMPLATE_PREFIX = /^(?:your[._+-]?(?:name|email|mail|domain|company|business)|my[._+-]?(?:name|email|mail|domain|company|business)|company[._+-]?name|user[._+-]?name)(?:[._+-].*)?$/i;
const TEMPLATE_TOKEN = /(?:^|[._+-])(?:your[._+-]?(?:name|email|mail|domain|company|business)|company[._+-]?name|user[._+-]?name|redacted|masked|hidden|obfuscated)(?:[._+-]|$)/i;
const EMAIL_PATTERN = /[A-Z0-9!#$%&'*+/=?^_`{|}~.-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

function decodeURIComponentSafe(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function decodeObfuscatedEmail(value) {
  return String(value || '')
    .replace(/&#0*64;|&#x0*40;/gi, '@')
    .replace(/&#0*46;|&#x0*2e;/gi, '.')
    .replace(/\s*\[\s*at\s*\]\s*/gi, '@')
    .replace(/\s*\(\s*at\s*\)\s*/gi, '@')
    .replace(/\s*\{\s*at\s*\}\s*/gi, '@')
    .replace(/\s*\[\s*dot\s*\]\s*/gi, '.')
    .replace(/\s*\(\s*dot\s*\)\s*/gi, '.')
    .replace(/\s*\{\s*dot\s*\}\s*/gi, '.')
    .trim();
}

function normalizeDomain(input) {
  if (!input || typeof input !== 'string') return '';
  let value = input.trim().toLowerCase();
  if (!value) return '';
  try {
    if (!value.includes('://')) value = `https://${value}`;
    let host = new URL(value).hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
    host = domainToASCII(host);
    if (!host || host.length > 253 || !host.includes('.')) return '';
    const labels = host.split('.');
    if (!labels.every(label => label.length >= 1 && label.length <= 63 && /^[a-z0-9-]+$/.test(label) && !label.startsWith('-') && !label.endsWith('-'))) return '';
    const tld = labels[labels.length - 1];
    if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(tld)) return '';
    if (labels.some(label => /^\d{2,4}x\d{2,4}$/.test(label))) return '';
    return host;
  } catch {
    return '';
  }
}

function domainMatches(emailDomain, companyDomain, aliases = []) {
  const expected = [companyDomain, ...aliases].map(normalizeDomain).filter(Boolean);
  return expected.some(domain => emailDomain === domain || emailDomain.endsWith(`.${domain}`));
}

function reject(reason) {
  return { ok: false, email: null, local: null, domain: null, kind: 'rejected', reason };
}

function inspectEmail(raw, options = {}) {
  if (raw === null || raw === undefined || raw === '') return reject('missing');
  if (typeof raw !== 'string') return reject('invalid_type');
  let value = raw.trim();
  if (/^mailto:/i.test(value)) {
    value = decodeURIComponentSafe(value.replace(/^mailto:/i, '').split(/[?#]/)[0]);
  }
  if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1).trim();
  if (!value || value.length > 320 || /[\s\x00-\x1f\x7f<>,;:"\\()[\]]/.test(value)) return reject('invalid_syntax');
  if ((value.match(/@/g) || []).length !== 1) return reject('invalid_syntax');

  let [local, rawDomain] = value.split('@');
  local = local.toLowerCase();
  if (!local || local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return reject('invalid_local_part');
  if (!/^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+$/.test(local)) return reject('invalid_local_part');

  const domain = normalizeDomain(rawDomain);
  if (!domain) return reject('invalid_domain');
  const tld = domain.split('.').pop();
  if (ASSET_TLDS.has(tld)) return reject('asset_or_code_artifact');

  const allowReserved = typeof options.allowReservedDomains === 'boolean'
    ? options.allowReservedDomains
    : process.env.NODE_ENV === 'test';
  if (JUNK_DOMAINS.has(domain) || [...JUNK_DOMAINS].some(d => domain.endsWith(`.${d}`))) return reject('reserved_or_junk_domain');
  if (!allowReserved && RESERVED_TLDS.has(tld)) return reject('reserved_or_junk_domain');

  const baseLocal = local.split('+')[0];
  const compact = baseLocal.replace(/[._+-]/g, '');
  if (/^x[ x._+-]*$/i.test(baseLocal) || /^(?:[*?•]+|[-._]+)$/.test(baseLocal) ||
      /^(?:[._+-]*x{2,}[._+-]*)$/i.test(baseLocal) || /[*•�…]/.test(local) ||
      /(?:^|[._+-])x{2,}(?:[._+-]|$)/i.test(baseLocal) || /^(.)\1{3,}$/i.test(baseLocal)) {
    return reject('masked_placeholder_local');
  }
  if (TEMPLATE_PREFIX.test(baseLocal) || TEMPLATE_TOKEN.test(baseLocal) || PLACEHOLDER_COMPACT.has(compact)) return reject('placeholder_template_local');
  if (AUTOMATED_COMPACT.has(compact)) return reject('automated_or_non_contactable');
  if (/^(?:2x|3x)$/i.test(baseLocal) || /^(?:u\+|0x|u[0-9a-f]{4,})/i.test(local) ||
      /(?:^|[._+-])u\+[0-9a-f]{4,}/i.test(local) || /%[0-9a-f]{2}/i.test(local) || /^[0-9a-f]{16,}$/i.test(baseLocal) ||
      /^[0-9a-f]{8}-[0-9a-f-]{20,}$/i.test(baseLocal) || /^\d{6,}$/.test(baseLocal) ||
      /(?:^|[._+-])\d{2,4}x\d{2,4}(?:[._+-]|$)/i.test(baseLocal) ||
      /\.(?:png|jpe?g|gif|webp|svg|css|m?js|json|woff2?|ttf|ico)(?:$|[._+-])/i.test(baseLocal) ||
      (/^[a-z0-9_-]{24,}$/i.test(baseLocal) && (!/[aeiou]/i.test(baseLocal) || (baseLocal.match(/\d/g) || []).length / baseLocal.length > 0.25))) {
    return reject('asset_or_tracking_artifact');
  }
  if (!options.allowPersonal && PERSONAL_DOMAINS.has(domain)) return reject('personal_webmail');

  const hasCompanyHint = options.companyDomain !== undefined && options.companyDomain !== null && String(options.companyDomain).trim() !== '';
  const companyDomain = hasCompanyHint ? normalizeDomain(options.companyDomain) : '';
  if (hasCompanyHint && !companyDomain) return reject('invalid_company_domain');
  const requireMatch = typeof options.requireDomainMatch === 'boolean' ? options.requireDomainMatch : Boolean(companyDomain);
  if (requireMatch && !companyDomain) return reject('company_domain_required');
  if (companyDomain && requireMatch && !domainMatches(domain, companyDomain, options.domainAliases || [])) return reject('company_domain_mismatch');

  const email = `${local}@${domain}`;
  return {
    ok: true,
    email,
    local,
    domain,
    kind: ROLE_PREFIXES.has(baseLocal) || ROLE_COMPACT.has(compact) ? 'role_based' : 'named',
    reason: null
  };
}

function isValidEmail(raw, options = {}) {
  return inspectEmail(raw, options).ok;
}

function isRoleEmail(raw) {
  const parsed = inspectEmail(raw, { allowPersonal: true, requireDomainMatch: false });
  return parsed.ok && parsed.kind === 'role_based';
}

// Shared by active rescue and field repair so an identical fallback is a
// zero-credit cache hit rather than another paid Tavily request.
function companyEmailSearchQuery(companyDomain) {
  const domain = normalizeDomain(companyDomain);
  return domain ? `site:${domain} contact email "@${domain}"` : null;
}

const BRACKET_OBFUSCATED_PATTERN = /[A-Z0-9!#$%&'*+/=?^_`{|}~.-]+\s*[\[({]\s*at\s*[\])}]\s*[A-Z0-9.-]+\s*[\[({]\s*dot\s*[\])}]\s*[A-Z]{2,}/gi;
const BARE_OBFUSCATED_PATTERN = /[A-Z0-9!#$%&'*+/=?^_`{|}~.-]+\s+at\s+[A-Z0-9-]+(?:(?:\.|\s+dot\s+)[A-Z0-9-]+)+/gi;
const ENTITY_EMAIL_PATTERN = /[A-Z0-9!#$%&'*+/=?^_`{|}~.-]+&#(?:0*64|x0*40);[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const MAILTO_PATTERN = /mailto:([^"'\s?<>]+)/gi;

function decodeBareObfuscatedEmail(value) {
  return String(value || '').replace(/\s+at\s+/i, '@').replace(/\s+dot\s+/gi, '.').trim();
}
function candidateEmails(text) {
  const source = String(text || '');
  const mailtos = [...source.matchAll(MAILTO_PATTERN)].map(m => decodeURIComponentSafe(m[1]));
  return [
    ...mailtos,
    ...(source.match(EMAIL_PATTERN) || []),
    ...(source.match(ENTITY_EMAIL_PATTERN) || []),
    ...(source.match(BRACKET_OBFUSCATED_PATTERN) || []),
    ...(source.match(BARE_OBFUSCATED_PATTERN) || [])
  ];
}
function cleanCandidate(raw) {
  const trimmed = String(raw).trim().replace(/[.,;:)}\]]+$/g, '');
  return /\s+at\s+/i.test(trimmed) ? decodeBareObfuscatedEmail(trimmed) : decodeObfuscatedEmail(trimmed);
}

const AMBIGUOUS_BARE_LOCALS = new Set([
  'him', 'her', 'them', 'you', 'it', 'who', 'whom',
  'someone', 'anyone', 'everyone', 'nobody'
]);
function parseEmailCandidate(raw, options = {}) {
  const text = String(raw || '');
  const decoded = cleanCandidate(text);
  if (/\s+at\s+/i.test(text)) {
    const local = decoded.split('@')[0]?.toLowerCase();
    if (AMBIGUOUS_BARE_LOCALS.has(local)) return reject('ambiguous_obfuscation');
  }
  return inspectEmail(decoded, options);
}

function extractEmails(text, options = {}) {
  if (typeof text !== 'string' || !text) return [];
  const out = [];
  for (const raw of candidateEmails(text)) {
    const parsed = parseEmailCandidate(raw, options);
    if (parsed.ok && !out.includes(parsed.email)) out.push(parsed.email);
  }
  return out;
}

// Return a verbatim source slice containing the accepted raw candidate, bounded
// by neighboring email candidates so a rejected address cannot hitchhike in an
// evidence quote. Never fall back to opening text when the needle is absent.
function evidenceExcerpt(text, email, options = {}) {
  const source = String(text || '');
  const targetEmail = String(email || '').toLowerCase();
  if (!source || !targetEmail) return null;
  const occurrences = [];
  for (const raw of candidateEmails(source)) {
    const at = source.indexOf(raw);
    if (at >= 0) occurrences.push({ raw, at, end: at + raw.length, parsed: parseEmailCandidate(raw, options) });
  }
  const target = occurrences.find(item => item.parsed.ok && item.parsed.email === targetEmail);
  if (!target) return null;
  let start = Math.max(0, target.at - 120);
  let end = Math.min(source.length, target.end + 120);
  for (const item of occurrences) {
    if (item.at < target.end && item.end > target.at) continue;
    if (item.end <= target.at) start = Math.max(start, item.end);
    else if (item.at >= target.end) end = Math.min(end, item.at);
  }
  const excerpt = source.slice(start, end)
    .replace(/^[\s\-—–:;,|]+/, '')
    .replace(/[\s\-—–:;,|]+$/, '')
    .slice(0, 400);
  return excerpt.includes(target.raw) ? excerpt : target.raw;
}

function scrubText(text, options = {}) {
  if (typeof text !== 'string' || !text) return { text, rejected: 0 };
  let rejected = 0;
  const replace = raw => {
    const parsed = inspectEmail(cleanCandidate(raw), options);
    if (parsed.ok) return raw;
    rejected++;
    return '[removed email]';
  };
  let output = text.replace(/mailto:[^"'\s?<>]+(?:\?[^"'\s<>]*)?/gi, replace);
  for (const pattern of [EMAIL_PATTERN, ENTITY_EMAIL_PATTERN, BRACKET_OBFUSCATED_PATTERN, BARE_OBFUSCATED_PATTERN]) {
    pattern.lastIndex = 0;
    output = output.replace(pattern, replace);
  }
  return { text: output, rejected };
}

module.exports = {
  ROLE_PREFIXES,
  PERSONAL_DOMAINS,
  decodeObfuscatedEmail,
  normalizeDomain,
  domainMatches,
  inspectEmail,
  isValidEmail,
  isRoleEmail,
  companyEmailSearchQuery,
  extractEmailCandidates: candidateEmails,
  parseEmailCandidate,
  extractEmails,
  evidenceExcerpt,
  scrubText
};
