// EvidenceStore.js
// Per-job evidence reuse: snippets, fetched HTML, extracted JSON-LD and search
// results are retained so identity/contact/DM/growth stages do not refetch or
// re-search facts already in hand.
'use strict';

const { hostOf, htmlToText, extractJsonLd, extractContactEvidence, extractLocationEvidence } = require('./EvidenceExtractor');

class EvidenceStore {
  constructor() {
    this.byDomain = new Map();
    this.queries = new Map();
    this.fetches = new Map();
  }

  key(candidateOrDomain) {
    const value = typeof candidateOrDomain === 'string' ? candidateOrDomain : (candidateOrDomain?.domain || candidateOrDomain?.url || '');
    return hostOf(value.includes('://') ? value : `https://${value}`) || String(value).toLowerCase().replace(/^www\./, '');
  }

  ensure(candidate) {
    const key = this.key(candidate);
    if (!key) return null;
    if (!this.byDomain.has(key)) {
      this.byDomain.set(key, {
        domain: key,
        candidate: null,
        snippets: [],
        results: [],
        pages: new Map(),
        textParts: [],
        jsonLd: [],
        contact: null,
        location: null
      });
    }
    const entry = this.byDomain.get(key);
    if (typeof candidate === 'object' && candidate) entry.candidate = { ...(entry.candidate || {}), ...candidate };
    return entry;
  }

  addCandidate(candidate) {
    const entry = this.ensure(candidate);
    if (!entry) return;
    const snippet = candidate.source_snippet || candidate.snippet;
    if (snippet) this.addSnippet(candidate, snippet, candidate.source_url || candidate.url);
    if (candidate.url || candidate.source_url) {
      entry.results.push({ url: candidate.url || candidate.source_url, title: candidate.name || candidate.company_name, content: snippet || '' });
    }
  }

  addSnippet(candidate, snippet, url) {
    const entry = this.ensure(candidate);
    if (!entry || !snippet) return;
    const clean = String(snippet).trim().slice(0, 2500);
    if (!clean || entry.snippets.some(s => s.text === clean)) return;
    entry.snippets.push({ text: clean, url: url || candidate.url || candidate.source_url || null });
    entry.textParts.push(clean);
  }

  addResults(candidate, results = []) {
    const entry = this.ensure(candidate);
    if (!entry) return;
    for (const result of results) {
      if (!result?.url) continue;
      if (!entry.results.some(r => r.url === result.url)) entry.results.push(result);
      if (result.content) this.addSnippet(candidate, result.content, result.url);
    }
  }

  rememberQuery(query, results = []) {
    this.queries.set(String(query).trim().toLowerCase(), results);
  }

  async fetchPage(candidate, url, fetchImpl) {
    const entry = this.ensure(candidate);
    if (!entry) return null;
    if (entry.pages.has(url)) return entry.pages.get(url);
    if (this.fetches.has(url)) return this.fetches.get(url);
    const promise = Promise.resolve().then(() => fetchImpl(url)).then(page => {
      if (page?.html) this.addPage(candidate, url, page.html, page);
      return page;
    }).catch(() => null).finally(() => this.fetches.delete(url));
    this.fetches.set(url, promise);
    return promise;
  }

  addPage(candidate, url, html, metadata = {}) {
    const entry = this.ensure(candidate);
    if (!entry || !html) return null;
    if (entry.pages.has(url)) return entry.pages.get(url);
    const text = htmlToText(html).slice(0, 80000);
    const page = { url, html, text, ...metadata };
    entry.pages.set(url, page);
    entry.textParts.push(text);
    entry.jsonLd.push(...extractJsonLd(html));
    const contact = extractContactEvidence(html, url);
    if (!entry.contact) entry.contact = { emails: [], phones: [], links: [] };
    for (const email of contact.emails) if (!entry.contact.emails.some(e => e.value === email.value)) entry.contact.emails.push(email);
    for (const phone of contact.phones) if (!entry.contact.phones.some(p => p.value === phone.value)) entry.contact.phones.push(phone);
    entry.contact.links.push(...contact.links);
    entry.contact.contactUrl = entry.contact.contactUrl || contact.contactUrl;
    const location = extractLocationEvidence(html, url);
    if ((!entry.location || location.confidence > entry.location.confidence) && (location.city || location.country)) entry.location = location;
    return page;
  }

  context(candidate, maxChars = 18000) {
    const entry = this.ensure(candidate);
    if (!entry) return { text: '', results: [], urls: [], pages: [], contact: null, location: null, jsonLd: [] };
    const text = entry.textParts.join('\n\n').slice(0, maxChars);
    const urls = [...new Set([
      ...entry.pages.keys(),
      ...entry.snippets.map(s => s.url),
      ...entry.results.map(r => r.url)
    ].filter(Boolean))];
    return {
      text,
      results: entry.results,
      urls,
      pages: [...entry.pages.values()],
      contact: entry.contact,
      location: entry.location,
      jsonLd: entry.jsonLd,
      snippets: entry.snippets
    };
  }

  stats() {
    let pages = 0;
    for (const entry of this.byDomain.values()) pages += entry.pages.size;
    return { companies: this.byDomain.size, pages, queries: this.queries.size };
  }
}

module.exports = EvidenceStore;
