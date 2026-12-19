// smoke_free.js — hermetic tests for freeWeb + runQueue (no external calls).
'use strict';
process.env.SEARXNG_URL = 'http://fake-searxng.test';
process.env.SEARCH_ALLOW_TAVILY_FALLBACK = '';
process.env.EXTRACT_BROWSER_FALLBACK = '0';
process.env.MAX_CONCURRENT_RUNS = '2';

// ── stub duck-duck-scrape before freeWeb loads it ──
const ddgPath = require.resolve('duck-duck-scrape');
require.cache[ddgPath] = {
  id: ddgPath, filename: ddgPath, loaded: true,
  exports: { search: async (q) => ({ results: [
    { title: 'DDG Alpha', url: 'https://alpha.example.com/', description: 'alpha desc' },
    { title: 'DDG Beta', url: 'https://beta.example.com/about', description: 'beta desc' },
    { title: 'DDG Dup', url: 'https://alpha.example.com/', description: 'dup' },
  ] }) },
};

// ── stub global.fetch for provider APIs + page fetches ──
const FIXTURE_HTML = `<!doctype html><html><head><title>Acme Robotics</title></head>
<body><nav><a href="/">Home</a><a href="/contact">Contact</a><a href="/careers">Careers</a>
<a href="/images/logo.png">logo</a><a href="https://external.example.org/x">ext</a></nav>
<main><h1>Acme Robotics</h1><h2>Our Story</h2><p>${'We build industrial automation robots for factories. '.repeat(20)}</p>
<p><a href="/team">Team</a></p></main></body></html>`;

const seenUrls = [];
global.fetch = async (url, opts = {}) => {
  const u = String(url);
  seenUrls.push(u);
  const json = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
  if (u.startsWith('http://fake-searxng.test/search')) {
    return json({ results: [
      { title: 'SearX Gamma', url: 'https://gamma.example.com/', content: 'gamma content' },
      { title: 'SearX Alpha', url: 'https://alpha.example.com/', content: 'alpha content' },
    ] });
  }
  if (u.startsWith('https://search.scaff.dev/')) {
    return json({ results: [{ title: 'Scaff Delta', url: 'https://delta.example.com/', content: 'delta content' }] });
  }
  if (u.startsWith('https://api.you.com/')) {
    return json({ results: [{ title: 'You Epsilon', url: 'https://epsilon.example.com/', snippet: 'epsilon snippet' }] });
  }
  // page fetches (extract + map)
  return new Response(FIXTURE_HTML, { status: 200, headers: { 'content-type': 'text/html' } });
};

const assert = require('assert');
const freeWeb = require('./freeWeb');

(async () => {
  // 1. tavilyFetch shim: Tavily-shaped search response
  const res = await freeWeb.tavilyFetch('https://api.tavily.com/search', {
    method: 'POST', body: JSON.stringify({ query: 'automation robots', max_results: 10 }),
  });
  assert.strictEqual(res.ok, true, 'shim ok');
  const data = await res.json();
  assert(Array.isArray(data.results), 'results array');
  assert(data.results.length >= 3, 'got results, got ' + data.results.length);
  const urls = data.results.map((r) => r.url);
  assert(urls.includes('https://gamma.example.com/'), 'searxng result present');
  assert.strictEqual(urls.filter((u) => u === 'https://alpha.example.com/').length, 1, 'deduped across providers');
  assert(typeof data.results[0].score === 'number', 'score present');
  console.log('PASS 1 search chain (searxng+ddg merged, deduped):', data.results.length, 'results via', data.provider);

  // 2. include_domains filter (query + post-filter)
  const res2 = await freeWeb.tavilyFetch('https://api.tavily.com/search', {
    body: JSON.stringify({ query: 'x', max_results: 10, include_domains: ['gamma.example.com'] }),
  });
  const d2 = await res2.json();
  assert(d2.results.every((r) => r.url.includes('gamma.example.com')), 'include_domains enforced: ' + JSON.stringify(d2.results));
  console.log('PASS 2 include_domains →', d2.results.length, 'result(s)');

  // 3. extract: fixture HTML → clean markdown via Readability+turndown
  const res3 = await freeWeb.tavilyFetch('https://api.tavily.com/extract', {
    body: JSON.stringify({ urls: ['https://acme.example.com/about'] }),
  });
  const d3 = await res3.json();
  assert.strictEqual(d3.results.length, 1, 'one extracted');
  assert(d3.results[0].raw_content.includes('industrial automation robots'), 'content extracted');
  assert(d3.results[0].raw_content.includes('#'), 'markdown headings present: ' + d3.results[0].raw_content.slice(0,120));
  console.log('PASS 3 extract → markdown', d3.results[0].raw_content.length, 'chars');

  // 4. map: BFS → contact/careers first, external + binary filtered
  const res4 = await freeWeb.tavilyFetch('https://api.tavily.com/map', {
    body: JSON.stringify({ url: 'acme.example.com', limit: 10 }),
  });
  const d4 = await res4.json();
  assert(d4.results.length >= 3, 'map found pages: ' + d4.results.length);
  assert(d4.results.some((u) => u.includes('/contact')), 'contact page found');
  assert(!d4.results.some((u) => u.includes('logo.png')), 'binary filtered');
  assert(!d4.results.some((u) => u.includes('external.example.org')), 'external filtered');
  assert(PRIORITY_ORDER_OK(d4.results), 'contact prioritized');
  function PRIORITY_ORDER_OK(list) { return list.length < 2 || /contact|about|team|careers/.test(list[0]); }
  console.log('PASS 4 map →', d4.results.join(' | '));

  // 5. runQueue FIFO + positions + release
  const runQueue = require('./runQueue');
  const events = [];
  const s1 = await runQueue.acquire();
  const s2 = await runQueue.acquire();
  let p3 = 0;
  const q3 = runQueue.acquire((pos) => { p3 = pos; events.push('q3@' + pos); }).then((slot) => { events.push('q3-started'); return slot; });
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(p3, 1, 'q3 waits at position 1, got ' + p3);
  s1.release();
  const s3 = await q3;
  assert(events.includes('q3-started'), 'q3 started after release');
  s2.release(); s3.release();
  const s4 = await runQueue.acquire(); // must be immediate now
  s4.release();
  console.log('PASS 5 runQueue FIFO (2 slots, queued at #1, started on release):', events.join(','));

  // 6. total provider failure degrades gracefully (no throw)
  global.fetch = async () => { throw new Error('network down'); };
  require.cache[ddgPath].exports.search = async () => { throw new Error('blocked'); };
  const res6 = await freeWeb.tavilyFetch('https://api.tavily.com/search', { body: JSON.stringify({ query: 'x' }) });
  const d6 = await res6.json();
  assert.strictEqual(res6.status, 200, 'empty-but-ok when providers return nothing: ' + res6.status);
  assert(Array.isArray(d6.results) && d6.results.length === 0, 'empty results, no crash');
  console.log('PASS 6 total provider failure degrades gracefully (no throw)');

  console.log('\nALL FREE-WEB SMOKE TESTS PASSED');
})().catch((e) => { console.error('SMOKE FAIL:', e.message); process.exit(1); });
