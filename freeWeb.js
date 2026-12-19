// ────────────────────────────────────────────────────────────────
// freeWeb.js — Tavily replacement, 100% free.
// Same three operations, same response shapes:
//   /search  → freeSearch():  SearXNG → DuckDuckGo → Scaff → You.com
//              (optional env-gated Tavily last resort)
//   /extract → freeExtract(): fetch + jsdom + Readability + turndown
//              (optional Chromium render fallback for JS-heavy pages)
//   /map     → freeMap():     small same-domain BFS crawler
// Also exports tavilyFetch(url, opts): a drop-in fetch() replacement for
// api.tavily.com that returns a real Response object, so every existing
// call-site retry/error path keeps working unchanged.
// ────────────────────────────────────────────────────────────────
'use strict';

const { ProviderBudget, withRetry } = require('./providerBudget');

const budget = new ProviderBudget();

const SEARXNG_URL = (process.env.SEARXNG_URL || '').replace(/\/+$/, '');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const FETCH_TIMEOUT_MS = Number(process.env.FREE_FETCH_TIMEOUT_MS || 8000);
const MAX_PAGE_BYTES = 2 * 1024 * 1024;

// ────────────────────────────────────────────────────────────────
// helpers
// ────────────────────────────────────────────────────────────────

function parseBody(input) {
  if (!input) return {};
  if (typeof input === 'object') return input;
  try { return JSON.parse(input); } catch (_) { return {}; }
}

function normalizeHost(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); }
  catch (_) { return ''; }
}

function dedupeResults(list) {
  const seen = new Set();
  const out = [];
  for (const r of list) {
    if (!r || !r.url) continue;
    let key;
    try { const u = new URL(r.url); key = u.hostname.toLowerCase().replace(/^www\./, '') + u.pathname.replace(/\/+$/, ''); }
    catch (_) { continue; }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

function applyDomainFilters(results, body) {
  const include = (body.include_domains || []).map((d) => String(d).toLowerCase().replace(/^www\./, ''));
  const exclude = (body.exclude_domains || []).map((d) => String(d).toLowerCase().replace(/^www\./, ''));
  return results.filter((r) => {
    const host = normalizeHost(r.url);
    if (!host) return false;
    if (include.length && !include.some((d) => host === d || host.endsWith('.' + d))) return false;
    if (exclude.length && exclude.some((d) => host === d || host.endsWith('.' + d))) return false;
    return true;
  });
}

function normalizeResult(r, idx) {
  return {
    title: String(r.title || '').slice(0, 300),
    url: String(r.url || ''),
    content: String(r.content || r.description || r.snippet || r.body || '').slice(0, 1200),
    score: Math.max(0.01, Number((1 - idx * 0.01).toFixed(3))),
  };
}

// ── Circuit breaker: a provider that fails twice is paused 10 minutes ──
const BREAKER = new Map(); // name -> { fails, openUntil }
function breakerOpen(name) {
  const b = BREAKER.get(name);
  return !!(b && b.openUntil > Date.now());
}
function breakerFail(name) {
  const b = BREAKER.get(name) || { fails: 0, openUntil: 0 };
  b.fails += 1;
  if (b.fails >= 2) {
    b.fails = 0;
    b.openUntil = Date.now() + Number(process.env.BREAKER_COOLDOWN_MS || 600000);
    console.warn(`[freeWeb] ${name} paused 10 min (repeated failures) — skipping until recovered`);
  }
  BREAKER.set(name, b);
}
function breakerOk(name) { BREAKER.set(name, { fails: 0, openUntil: 0 }); }

async function fetchJson(url, opts = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs || FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': UA, Accept: 'application/json', ...(opts.headers || {}) },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timeout);
  }
}

function siteFilterQuery(body) {
  const include = (body.include_domains || []).map((d) => String(d).toLowerCase().replace(/^www\./, ''));
  if (!include.length) return String(body.query || '');
  return `${body.query} ` + include.map((d) => `site:${d}`).join(' OR ');
}

// ────────────────────────────────────────────────────────────────
// SEARCH — provider chain
// ────────────────────────────────────────────────────────────────

async function searxngSearch(body) {
  if (!SEARXNG_URL) return null;
  const max = Math.min(Number(body.max_results) || 10, 30);
  const pages = Math.min(3, Math.ceil(max / 15));
  const out = [];
  for (let p = 1; p <= pages; p++) {
    const ok = await budget.gate('searxng');
    if (!ok) break;
    const url = `${SEARXNG_URL}/search?q=${encodeURIComponent(siteFilterQuery(body))}&format=json&pageno=${p}`;
    const data = await withRetry(() => fetchJson(url), { label: 'searxng' });
    if (!data || !Array.isArray(data.results)) break;
    for (const r of data.results) {
      if (r && r.url) out.push({ title: r.title, url: r.url, content: r.content });
    }
    if (data.results.length === 0) break;
  }
  return out;
}

async function ddgSearch(body) {
  const ok = await budget.gate('ddg');
  if (!ok) return null;
  return withRetry(async () => {
    const { search } = require('duck-duck-scrape');
    const data = await search(siteFilterQuery(body), { safeSearch: -1 });
    return (data && Array.isArray(data.results) ? data.results : [])
      .map((r) => ({ title: r.title, url: r.url, content: r.description || r.snippet }));
  }, { label: 'ddg' });
}

async function scaffSearch(body) {
  const ok = await budget.gate('scaff');
  if (!ok) return null;
  const url = `https://search.scaff.dev/api/search?q=${encodeURIComponent(siteFilterQuery(body))}`;
  const data = await withRetry(() => fetchJson(url), { label: 'scaff' });
  if (!data) return null;
  const rows = Array.isArray(data.results) ? data.results : Array.isArray(data.webPages) ? data.webPages : [];
  return rows.map((r) => ({ title: r.title, url: r.url || r.link, content: r.content || r.description || r.snippet }));
}

async function youSearch(body) {
  const ok = await budget.gate('you');
  if (!ok) return null;
  const count = Math.min(Number(body.max_results) || 10, 20);
  const url = `https://api.you.com/v1/agents/search?q=${encodeURIComponent(siteFilterQuery(body))}&count=${count}`;
  const data = await withRetry(() => fetchJson(url), { label: 'you' });
  if (!data) return null;
  const rows = Array.isArray(data.results) ? data.results : Array.isArray(data.hits) ? data.hits : [];
  return rows.map((r) => ({ title: r.title, url: r.url, content: r.snippet || r.description || r.summary }));
}

async function legacyTavilySearch(body) {
  if (!process.env.TAVILY_API_KEY || process.env.SEARCH_ALLOW_TAVILY_FALLBACK !== '1') return null;
  const ok = await budget.gate('tavily');
  if (!ok) return null;
  const res = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.TAVILY_API_KEY}` },
    body: JSON.stringify({ query: body.query, max_results: body.max_results || 10, include_answer: false, include_raw_content: false, ...(body.include_domains ? { include_domains: body.include_domains } : {}) }),
  });
  if (!res.ok) return null;
  const data = await res.json();
  return (data.results || []).map((r) => ({ title: r.title, url: r.url, content: r.content }));
}

// Tavily-shaped search: { query, results: [{title,url,content,score}], provider }
async function freeSearch(body = {}) {
  const started = Date.now();
  const max = Math.min(Number(body.max_results) || 10, 30);
  const chain = [
    ['searxng', searxngSearch, () => !!SEARXNG_URL],
    ['scaff', scaffSearch, () => true],
    ['ddg', ddgSearch, () => true],
    ['you', youSearch, () => true],
    ['tavily', legacyTavilySearch, () => !!process.env.TAVILY_API_KEY && process.env.SEARCH_ALLOW_TAVILY_FALLBACK === '1'],
  ];

  let merged = [];
  let used = [];
  for (const [name, fn, enabled] of chain) {
    if (enabled && !enabled()) continue;      // provider switched off — skip silently
    if (breakerOpen(name)) continue;          // paused — do not waste time
    let rows = null;
    try { rows = await fn(body); } catch (err) { console.warn(`[freeWeb] ${name} threw:`, err.message); }
    if (rows === null) breakerFail(name);     // real error (empty array is NOT an error)
    else breakerOk(name);
    if (rows && rows.length) {
      merged = merged.concat(rows);
      used.push(name);
      // Enough results = stop immediately (breadth comes from many queries,
      // not from asking every provider on every call).
      if (merged.length >= max) break;
    }
  }

  merged = dedupeResults(applyDomainFilters(merged.map(normalizeResult), body)).slice(0, max);
  console.log(`[freeWeb] search "${String(body.query || '').slice(0, 60)}" → ${merged.length} results via [${used.join('+') || 'none'}] in ${Date.now() - started}ms`);
  return { query: body.query || '', results: merged, response_time: (Date.now() - started) / 1000, provider: used.join('+') || 'none' };
}

// ────────────────────────────────────────────────────────────────
// EXTRACT — fetch + jsdom + Readability + turndown
// ────────────────────────────────────────────────────────────────

async function fetchHtml(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'en' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const len = Number(res.headers.get('content-length') || 0);
    if (len > MAX_PAGE_BYTES) throw new Error('page too large');
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.slice(0, MAX_PAGE_BYTES).toString('utf8');
  } finally {
    clearTimeout(timeout);
  }
}

function htmlToCleanText(html, url) {
  const { JSDOM } = require('jsdom');
  const { Readability } = require('@mozilla/readability');
  const TurndownService = require('turndown');
  const dom = new JSDOM(html, { url });
  const article = new Readability(dom.window.document).parse();
  if (!article) return null;
  const md = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' }).turndown(article.content || '');
  return { raw_content: (md || article.textContent || '').trim(), title: article.title || '' };
}

async function browserRender(url) {
  const puppeteer = require('puppeteer-core');
  const chromium = require('@sparticuz/chromium');
  const browser = await puppeteer.launch({
    args: chromium.args,
    executablePath: await chromium.executablePath(),
    headless: true,
  });
  try {
    const page = await browser.newPage();
    await page.setUserAgent(UA);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await new Promise((r) => setTimeout(r, 1500));
    return await page.content();
  } finally {
    await browser.close().catch(() => {});
  }
}

async function extractOne(url) {
  let html = await fetchHtml(url);
  let parsed = htmlToCleanText(html, url);
  const thin = !parsed || (parsed.raw_content || '').length < 300;
  if (thin && process.env.EXTRACT_BROWSER_FALLBACK !== '0') {
    try {
      html = await browserRender(url);
      parsed = htmlToCleanText(html, url);
    } catch (err) {
      console.warn(`[freeWeb] browser fallback failed for ${url}:`, err.message);
    }
  }
  if (!parsed || !(parsed.raw_content || '').trim()) throw new Error('no readable content');
  return { url, raw_content: parsed.raw_content.slice(0, 200000), title: parsed.title };
}

// Tavily-shaped extract: { results: [{url, raw_content}], failed_results: [{url, error}] }
async function freeExtract(body = {}) {
  const urls = (Array.isArray(body.urls) ? body.urls : [body.url]).filter(Boolean).slice(0, 20);
  const results = [];
  const failed_results = [];
  for (const url of urls) {
    try {
      results.push(await extractOne(String(url)));
    } catch (err) {
      failed_results.push({ url: String(url), error: err.message });
    }
  }
  console.log(`[freeWeb] extract ${results.length}/${urls.length} ok`);
  return { results, failed_results };
}

// ────────────────────────────────────────────────────────────────
// MAP — small same-domain BFS crawler
// ────────────────────────────────────────────────────────────────

const PRIORITY_RE = /(contact|about|team|company|imprint|legal|press|careers|support|faq)/i;

async function freeMap(body = {}) {
  const started = Date.now();
  let root = String(body.url || body.base_url || '').trim();
  if (!root) return { results: [], base_url: '' };
  if (!/^https?:\/\//i.test(root)) root = 'https://' + root;
  let host;
  try { host = new URL(root).hostname; } catch (_) { return { results: [], base_url: root }; }

  const maxPages = Math.min(Number(body.limit) || 30, 40);
  const maxDepth = Math.min(Number(body.max_depth) || 2, 3);
  const seen = new Set();
  const found = [];
  const queue = [{ url: `https://${host}/`, depth: 0 }];

  while (queue.length && seen.size < maxPages) {
    const item = queue.shift();
    const key = item.url.replace(/#.*$/, '').replace(/\/+$/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    let html;
    try { html = await fetchHtml(item.url); } catch (_) { continue; }
    found.push(item.url);
    if (item.depth >= maxDepth) continue;
    const { JSDOM } = require('jsdom');
    let links = [];
    try {
      const dom = new JSDOM(html, { url: item.url });
      links = Array.from(dom.window.document.querySelectorAll('a[href]'))
        .map((a) => { try { return new URL(a.getAttribute('href'), item.url).toString(); } catch (_) { return null; } })
        .filter(Boolean);
    } catch (_) { continue; }
    for (const link of links) {
      try {
        const u = new URL(link);
        if (u.hostname !== host && u.hostname !== 'www.' + host) continue;
        if (!/^https?:$/.test(u.protocol)) continue;
        const clean = u.origin + u.pathname.replace(/\/+$/, '');
        if (seen.has(clean)) continue;
        if (/\.(jpg|jpeg|png|gif|svg|pdf|zip|mp4|mp3|css|js)$/i.test(u.pathname)) continue;
        if (!queue.some((q) => q.url.replace(/#.*$/, '').replace(/\/+$/, '') === clean)) {
          queue.push({ url: clean, depth: item.depth + 1 });
        }
      } catch (_) { /* skip */ }
    }
  }

  // Prioritize contact/about/careers-style pages first (matches how ContactPages consumes maps).
  const sorted = found.sort((a, b) => (PRIORITY_RE.test(new URL(a).pathname) ? 0 : 1) - (PRIORITY_RE.test(new URL(b).pathname) ? 0 : 1));
  console.log(`[freeWeb] map ${host} → ${sorted.length} urls in ${Date.now() - started}ms`);
  return { results: sorted, base_url: `https://${host}/` };
}

// ────────────────────────────────────────────────────────────────
// tavilyFetch — drop-in fetch() replacement for api.tavily.com
// Returns a real Response so existing .ok/.status/.json()/.text()
// call-site logic continues to work untouched.
// ────────────────────────────────────────────────────────────────

async function tavilyFetch(url, options = {}) {
  const u = String(url || '');
  const body = parseBody(options.body);
  let data;
  let status = 200;
  try {
    if (u.includes('/extract')) data = await freeExtract(body);
    else if (u.includes('/map')) data = await freeMap(body);
    else if (u.includes('/search')) data = await freeSearch(body);
    else return fetch(url, options);
  } catch (err) {
    console.error('[freeWeb] request failed:', err.message);
    data = { error: err.message };
    status = 503;
  }
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}

function getHealth() {
  const breaker = {};
  for (const [name, st] of BREAKER.entries()) breaker[name] = { fails: st.fails, openUntil: st.openUntil, paused: !!(st.openUntil && st.openUntil > Date.now()) };
  return {
    breaker,
    providers: {
      searxng: { enabled: !!process.env.SEARXNG_URL, url: process.env.SEARXNG_URL ? 'configured' : 'missing' },
      scaff: { enabled: true },
      ddg: { enabled: true },
      you: { enabled: true },
      tavily: { enabled: !!process.env.TAVILY_API_KEY && process.env.SEARCH_ALLOW_TAVILY_FALLBACK === '1' }
    }
  };
}

module.exports = {
  freeSearch,
  getHealth,
  freeExtract,
  freeMap,
  search: freeSearch,
  extract: freeExtract,
  map: freeMap,
  tavilyFetch,
};
