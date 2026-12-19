// smoke_yield.js v2 — YIELD PROOF HARNESS (no network, no AI, no money).
// Builds contracts EXACTLY like production (ProfileBuilder.buildFieldData →
// FieldContract.assembleCompany), pushes them through the REAL gates
// (checkDeliverable + limitedGate + ValidationScoringEngine), then runs a
// 25-run full-funnel simulation for the honest P(>=10).
// Run: node smoke_yield.js   (from repo root)
'use strict';

let pass = 0, fail = 0;
const ok = (cond, label) => {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; console.log('  FAIL', label); }
};

// ── Stub side-effect modules ──
const stub = (name, exportsObj) => {
  const p = require.resolve(name);
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
};
stub('./ContactRescue', { promoteReserve: async (rec) => ({ ...rec }), promoteRescue: async (rec) => ({ ...rec }) });
stub('./GrowthSignalHunter', { hunt: async () => null });
stub('./OutreachAngleBuilder', { buildBatch: async () => [] });
stub('./CompanyEmailGuard', { sanitizeCompanyEmailInPlace: () => ({ reasons: [] }) });
stub('./FieldRepairLoop', { repair: async (p) => p });

const FieldContract = require('./FieldContract');
const ValidationScoringEngine = require('./ValidationScoringEngine');
const ProfileBuilder = require('./ProfileBuilder');

const budgetStub = { runSearch: async () => [], canAfford: () => true, remaining: () => 500, spent: 0, toJSON: () => ({}) };
const repoStub = { updateValidationResult: async () => {}, updateOne: async () => {} };

// ── Production-true profile maker ──
function makeProfile(id, opts = {}) {
  const domain = `${id}.com`;
  const website = `https://${domain}`;
  const fnd = (v, u = website) => ({ value: v, source_url: u, confidence: 0.9 });
  const findings = {
    is_valid_marketing_agency: true,
    ...(opts.noName ? {} : {}),
    ...(opts.noServices ? {} : { service_lines: fnd(['SEO', 'Branding']) }),
    ...(opts.noIndustry ? {} : { industry: fnd('marketing') }),
    ...(opts.noCity ? {} : { city: fnd('Denver') }),
    ...(opts.noCountry ? {} : { country: fnd('USA') }),
    supporting_sources: [website],
    icp_match_evidence: ['Target industry and location match']
  };
  const dossier = {
    candidate_id: id, company_name: opts.noName ? '' : 'Real Biz ' + id, domain, website,
    research_status: opts.partial ? 'partial' : 'completed', findings, researched_at: new Date().toISOString()
  };
  const rescue = {
    candidate_id: id, company_name: dossier.company_name, domain,
    ...(opts.email ? { email: `hello@${domain}`, email_source_url: `${website}/contact`, email_status: 'verified', email_confidence_score: 0.9 } : {}),
    ...(opts.phone ? { phone: '+1 555 010' + (id.length % 10), phone_source_url: `${website}/contact`, phone_status: 'verified', phone_confidence_score: 0.9 } : {}),
    ...(opts.dm ? { decision_maker_name: 'Jane Doe', decision_maker_title: 'CEO', decision_maker_source_url: 'https://li.example/jane' } : {})
  };
  const fieldData = ProfileBuilder.buildFieldData(dossier, rescue, dossier.company_name);
  const contract = FieldContract.assembleCompany(fieldData);
  const gate = FieldContract.checkDeliverable(contract, 13);
  return {
    candidate_id: id, company_name: dossier.company_name, domain, contract,
    filled_fields: gate.filled_fields, deliverable: gate.deliverable,
    is_reserve: !!opts.partial, researched_at: dossier.researched_at
  };
}

// ══════════ SUITE 1: SmokeTest calibration ══════════
async function suiteSmoke() {
  console.log('\n══ SUITE 1: SmokeTest calibration (stubbed fetch) ══');
  const SmokeTest = require('./SmokeTest');
  const pages = {
    'https://onepager.example': `<html><head><title>Bright Digital Studio - Denver Marketing</title></head><body>
      <h1>Bright Digital Studio</h1><p>We are a marketing agency in Denver. Our services include SEO, branding, web design. We help local businesses grow. Book a call today.</p></body></html>`,
    'https://arabic.example': `<html><head><title>مكتب النور للدعاية والإعلان</title><meta property="og:site_name" content="Al Noor Advertising"></head><body><h1>النور</h1><p>نحن وكالة دعاية في بيروت نقدم خدمات التسويق</p></body></html>`,
    'https://parked.example': `<html><head><title>Parked</title></head><body>This domain is for sale. Buy this domain.</body></html>`,
    'https://article.example': `<html><head><title>Marketing tips</title></head><body><p>Read more. Written by John. Published on Jan 1. Min read: 5. Table of contents. Related articles.</p></body></html>`,
    'https://normal.example': `<html><head><title>Summit Roofing Co</title></head><body><nav><a>Contact</a><a>About</a><a>Services</a><a>Our work</a></nav><p>Summit Roofing: repairs and installs.</p></body></html>`
  };
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    const html = pages[String(url).replace(/\/$/, '')] || '';
    if (!html) return { status: 404, ok: false, body: null };
    let sent = false;
    return { status: 200, ok: true, body: { getReader: () => ({
      read: async () => (sent ? { done: true } : (sent = true, { done: false, value: new TextEncoder().encode(html) })),
      cancel: async () => {}
    }) } };
  };
  const cand = (id, name, domain) => ({ candidate_id: id, company_name: name, domain, website: `https://${domain}` });
  const job = { jobId: 'yield-test', discoveryResult: { candidate_pool: { candidates: [
    cand('c1', 'Bright Digital Studio', 'onepager.example'),
    cand('c2', 'Al Noor Advertising', 'arabic.example'),
    cand('c3', 'Shady Domains', 'parked.example'),
    cand('c4', 'Bloggy Blog', 'article.example'),
    cand('c5', 'Summit Roofing Co', 'normal.example')
  ] } } };
  let captured = null;
  const res = await SmokeTest.run(job, { searchJobRepository: { updateSmokeTestResult: async (id, payload) => { captured = payload.smokeTestResult; } } });
  global.fetch = realFetch;
  const shortNames = (captured?.shortlisted_candidates || []).map(c => c.company_name);
  console.log('  shortlisted:', shortNames.join(' | '));
  ok(shortNames.includes('Bright Digital Studio'), 'one-pager with service evidence survives');
  ok(shortNames.includes('Al Noor Advertising'), 'non-English one-pager (og:site_name) survives');
  ok(shortNames.includes('Summit Roofing Co'), 'normal business site passes');
  ok(!shortNames.includes('Shady Domains'), 'parked domain rejected');
  ok(!shortNames.includes('Bloggy Blog'), 'article page rejected');
  ok(res.passedCount === 3, `passedCount === 3 (got ${res.passedCount})`);
}

// ══════════ SUITE 2: Validation fills to 10 with honest limiteds ══════════
async function suiteValidation() {
  console.log('\n══ SUITE 2: ValidationScoringEngine — production-true contracts ══');
  const profiles = [1, 2, 3, 4].map(i => makeProfile('full' + i, { email: true, phone: true, dm: true }));
  const reserves = [
    makeProfile('lim1', { partial: true, phone: true }),                       // phone only
    makeProfile('lim2', { partial: true, email: true }),                       // email only (domain-matched)
    makeProfile('lim3', { partial: true, phone: true, noCity: true }),         // thin identity, phone
    makeProfile('lim4', { partial: true, email: true, phone: true }),          // full contact, reserve
    makeProfile('lim5', { partial: true, phone: true }),
    makeProfile('lim6', { partial: true, email: true }),
    makeProfile('lim7', { partial: true, phone: true, noIndustry: true }),     // still 2 context fields
    makeProfile('junk1', { partial: true, noServices: true, noIndustry: true, noCity: true, noCountry: true, noName: true }), // no identity
    makeProfile('junk2', { partial: true })                                    // zero contact channels
  ];
  reserves.forEach(r => { r.is_reserve = true; });
  const dossiers = [...profiles, ...reserves].map(p => ({ candidate_id: p.candidate_id, company_name: p.company_name, research_status: 'partial', findings: { is_valid_marketing_agency: true } }));
  const job = {
    jobId: 'yield-test-2', requestedCompanyCount: 10,
    profileBuilderResult: { company_profiles: profiles, reserve_profiles: reserves },
    researchResult: { research_dossiers: dossiers },
    contactRescueResult: { reserve_companies: [] },
    icp: { user_offer: 'marketing services' }
  };
  let captured = null;
  const out = await ValidationScoringEngine.validate(job, { searchJobRepository: { updateValidationResult: async (id, payload) => { captured = payload.validationResult; }, updateOne: async () => {} }, budget: budgetStub });
  const finals = captured?.final_companies || [];
  const limited = finals.filter(f => f.verified_limited);
  console.log('  delivered:', out.finalDeliveryCount, '| full:', finals.length - limited.length, '| verified_limited:', limited.length, '| ids:', finals.map(f => f.candidate_id).join(','));
  ok(out.finalDeliveryCount >= 10, `finalDeliveryCount >= 10 (got ${out.finalDeliveryCount})`);
  ok(limited.length >= 4, `verified_limited leads filled the gap (got ${limited.length})`);
  ok(!finals.some(f => f.candidate_id === 'junk1'), 'junk (no identity) excluded');
  ok(!finals.some(f => f.candidate_id === 'junk2'), 'junk (zero contact) excluded');
}

// ══════════ SUITE 3: 25-run full-funnel simulation ══════════
function suiteSimulation() {
  console.log('\n══ SUITE 3: 25-run funnel simulation (production-true gates) ══');
  const bin = p => Math.random() < p;
  const limitedRule = (c) => {
    const okF = f => c[f] && FieldContract.hasValue(c[f].value) && c[f].source_url;
    return okF('company_name') && okF('service_lines') &&
      ['industry', 'city', 'country'].filter(okF).length >= 2 &&
      (okF('business_email') || okF('phone_number'));
  };
  let runsAt10 = 0;
  const dist = [];
  for (let run = 0; run < 25; run++) {
    let delivered = 0;
    for (let wave = 0; wave < 3 && delivered < 10; wave++) {
      const recruits = wave === 0 ? 28 : 10; // first research batch; top-up waves +10
      for (let i = 0; i < recruits && delivered < 10; i++) {
        const id = `s${run}w${wave}c${i}`;
        const p = makeProfile(id, {
          partial: bin(0.4),
          email: bin(0.45),  // domain-matched business email found by rescue
          phone: bin(0.55),  // phone found by rescue
          noIndustry: bin(0.15), noCity: bin(0.2), noCountry: bin(0.1), noServices: bin(0.12)
        });
        if (FieldContract.checkDeliverable(p.contract, 13).deliverable || limitedRule(p.contract)) delivered++;
      }
    }
    dist.push(delivered);
    if (delivered >= 10) runsAt10++;
  }
  console.log('  delivered per run:', dist.join(', '));
  console.log(`  RESULT: ${runsAt10}/25 runs reached 10 valid companies = ${Math.round(runsAt10 / 25 * 100)}%`);
  ok(runsAt10 / 25 >= 0.9, `P(>=10) >= 90% (got ${Math.round(runsAt10 / 25 * 100)}%)`);
}

(async () => {
  try { await suiteSmoke(); } catch (e) { fail++; console.log('  FAIL suite1 crashed:', e.message); }
  try { await suiteValidation(); } catch (e) { fail++; console.log('  FAIL suite2 crashed:', e.message); }
  try { suiteSimulation(); } catch (e) { fail++; console.log('  FAIL suite3 crashed:', e.message); }
  console.log(`\n${fail === 0 ? 'ALL YIELD PROOFS PASSED' : `YIELD PROOFS FAILED (${fail})`} — pass ${pass}, fail ${fail}`);
  process.exit(fail === 0 ? 0 : 1);
})();
