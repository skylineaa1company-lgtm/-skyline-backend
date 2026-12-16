// OutreachAngleBuilder.js
// v5.1 — Adapts to contract v5.4 field locations.
//   growth_signal moved from contract root to optional_metadata.
//   tech_stack added as a citable fact source (observed tools, not inference).
//   Inferred signals are labelled as such in the prompt so the model does not
//   present them as published announcements.
//
// HARD RULES (unchanged):
//   1. Every claim must cite a field that holds a real value.
//   2. Fewer than 2 valid citations -> suppress entirely. No generic filler.
//   3. Zero search credits. One AI call over data already in hand.
//   4. Never blocks delivery. It is a bonus, not a promise.
'use strict';

const OpenAI = require('openai');
const FieldContract = require('./FieldContract');

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const MODEL = 'gpt-4o-mini';
const CONCURRENCY_LIMIT = 4;
const MIN_CITABLE_FACTS = 2;
const MAX_ANGLE_LENGTH = 400;

// Fields the angle may draw from, in priority order.
// 'growth_signal' and 'tech_stack' now resolve from optional_metadata.
const CITABLE_FIELDS = [
  'service_lines',
  'growth_signal',
  'tech_stack',
  'key_clients',
  'industry',
  'city',
  'country',
  'decision_maker_name',
  'decision_maker_title'
];

const METADATA_FIELDS = new Set(['growth_signal', 'tech_stack']);

const SYSTEM_PROMPT = `You write ONE short outreach opening angle for a B2B salesperson.

You are given facts about a company. Each fact has a field name and a status.

RULES — these are absolute:
1. Use ONLY the facts provided. Never invent, assume, or embellish.
2. Every claim in your sentence must trace to a specific provided field.
3. Cite the field names you used in cited_fields.
4. If you cannot make a specific, non-obvious observation from at least TWO
   distinct fields, return {"angle": null, "cited_fields": []}. Returning null
   is CORRECT and expected when evidence is thin. Do not pad.
5. Never write generic openers like "I noticed you're a marketing agency" or
   "I came across your website" or "hope you're doing well". Those are failures.
6. Point at something actionable: a gap in their service list, a tool stack that
   implies a need or a budget, a client tier that implies spend, a specialism.
7. Maximum 2 sentences, under 300 characters. Plain text. No greeting, no sign-off,
   no quotation marks around the whole thing.
8. Do not address the company directly ("you"). Write it as an observation the
   salesperson can act on, e.g. "Evolve lists brand strategy and Webflow but no
   paid media, and they run GTM with no ad pixel — pitch paid-media setup."

STATUS HANDLING — important:
- Facts marked status "verified" are published statements. You may state them plainly.
- Facts marked status "derived" are INFERRED from observed tools, not announcements.
  Never phrase a derived growth_signal as news. Do NOT write "they are hiring",
  "they raised funding", or "they expanded" unless a verified fact says so.
  Instead phrase it as an observation about their setup, e.g. "they run Meta Pixel
  and HubSpot" rather than "they are scaling their marketing team".
- tech_stack lists tools detected on their website. State the tools, not guesses
  about why they use them.

Return JSON only:
{"angle": "...", "cited_fields": ["service_lines", "tech_stack"]}`;

/** Resolve a field from either the contract root or optional_metadata. */
function resolveField(contract, name) {
  if (METADATA_FIELDS.has(name)) {
    return contract?.optional_metadata?.[name] || null;
  }
  return contract?.[name] || null;
}

function collectFacts(contract) {
  const facts = [];

  for (const name of CITABLE_FIELDS) {
    const field = resolveField(contract, name);
    if (!field || !FieldContract.hasValue(field.value)) continue;

    let rendered = null;
    const v = field.value;

    if (name === 'service_lines' && Array.isArray(v)) {
      rendered = v.join(', ');
    } else if (name === 'key_clients' && Array.isArray(v)) {
      rendered = v.map(c => (typeof c === 'object' ? c.name : c)).filter(Boolean).join(', ');
    } else if (name === 'growth_signal' && typeof v === 'object') {
      // Prefer the human label; fall back to signal_type.
      const head = v.label || v.signal_type || '';
      const parts = [head, v.summary].filter(Boolean);
      rendered = parts.join(': ');
      if (v.signal_date) rendered += ` (${v.signal_date})`;
      if (Array.isArray(v.observed_tools) && v.observed_tools.length) {
        rendered += ` [observed: ${v.observed_tools.join(', ')}]`;
      }
    } else if (name === 'tech_stack') {
      const labels = FieldContract.techStackLabels(v);
      if (labels.length) rendered = labels.join(', ');
    } else if (typeof v === 'string' || typeof v === 'number') {
      rendered = String(v);
    }

    if (rendered && rendered.trim()) {
      facts.push({
        field: name,
        status: field.status || 'verified',
        value: rendered.trim().slice(0, 300)
      });
    }
  }

  return facts;
}

async function buildOne(contract, companyName, userOffer = null) {
  const facts = collectFacts(contract);

  if (facts.length < MIN_CITABLE_FACTS) {
    return { angle: null, cited_fields: [], suppressed_reason: 'insufficient_facts', fact_count: facts.length };
  }

  const offerLine = userOffer
    ? `\nThe salesperson sells: ${String(userOffer).slice(0, 200)}\nConnect the observation to this offer where the evidence genuinely supports it.`
    : '';

  try {
    const completion = await openai.chat.completions.create({
      model: MODEL,
      temperature: 0.3,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content: `Company: ${companyName}${offerLine}\n\nFacts:\n${JSON.stringify(facts, null, 2)}`
        }
      ]
    });

    const parsed = JSON.parse(completion.choices?.[0]?.message?.content || '{}');
    const angle = typeof parsed.angle === 'string' ? parsed.angle.trim() : null;
    const cited = Array.isArray(parsed.cited_fields) ? parsed.cited_fields : [];

    if (!angle) {
      return { angle: null, cited_fields: [], suppressed_reason: 'model_returned_null', fact_count: facts.length };
    }

    // Validate through the contract's suppression rule.
    // validateOutreachAngle in v5.4 accepts metadata citations.
    const field = FieldContract.validateOutreachAngle(angle, cited, contract);
    if (!FieldContract.hasValue(field.value)) {
      return { angle: null, cited_fields: [], suppressed_reason: 'failed_citation_check', fact_count: facts.length };
    }

    return {
      angle: String(field.value).slice(0, MAX_ANGLE_LENGTH),
      cited_fields: field.derived_from?.cited_fields || [],
      suppressed_reason: null,
      fact_count: facts.length
    };
  } catch (err) {
    console.warn('[OutreachAngleBuilder] build failed:', companyName, err.message);
    return { angle: null, cited_fields: [], suppressed_reason: `error:${err.message}`, fact_count: facts.length };
  }
}

async function runWithConcurrency(items, worker, limit) {
  const results = new Map();
  let index = 0;
  async function next() {
    while (index < items.length) {
      const i = index++;
      const item = items[i];
      try {
        const r = await worker(item);
        results.set(item.candidate_id, r);
      } catch (err) {
        results.set(item.candidate_id, { angle: null, cited_fields: [], suppressed_reason: `worker:${err.message}` });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, next));
  return results;
}

class OutreachAngleBuilder {
  /**
   * Build angles for profiles that already passed the gate.
   * @param {Array} profiles - each with .candidate_id, .company_name, .contract
   * @param {string|null} userOffer - what the user sells, if known
   * @returns {Map} candidate_id -> { angle, cited_fields, suppressed_reason }
   */
  static async buildBatch(profiles, userOffer = null) {
    if (!Array.isArray(profiles) || profiles.length === 0) return new Map();

    console.log('[OutreachAngleBuilder] buildBatch()', {
      profiles: profiles.length,
      hasUserOffer: Boolean(userOffer)
    });

    // Report fact availability before spending any calls
    const factCounts = profiles.map(p => collectFacts(p.contract).length);
    const avgFacts = factCounts.length
      ? Number((factCounts.reduce((a, b) => a + b, 0) / factCounts.length).toFixed(1))
      : 0;
    const belowMinimum = factCounts.filter(n => n < MIN_CITABLE_FACTS).length;

    console.log('[OutreachAngleBuilder] Fact availability', {
      avgFactsPerProfile: avgFacts,
      belowMinimum,
      willAttempt: profiles.length - belowMinimum
    });

    const results = await runWithConcurrency(
      profiles,
      p => buildOne(p.contract, p.company_name, userOffer),
      CONCURRENCY_LIMIT
    );

    let built = 0, suppressed = 0;
    const reasons = {};
    const citationFrequency = {};
    for (const r of results.values()) {
      if (r.angle) {
        built++;
        (r.cited_fields || []).forEach(f => {
          citationFrequency[f] = (citationFrequency[f] || 0) + 1;
        });
      } else {
        suppressed++;
        const key = r.suppressed_reason || 'unknown';
        reasons[key] = (reasons[key] || 0) + 1;
      }
    }

    console.log('[OutreachAngleBuilder] Complete', {
      built,
      suppressed,
      reasons,
      citationsUsed: citationFrequency
    });
    return results;
  }

  static async buildOne(contract, companyName, userOffer = null) {
    return buildOne(contract, companyName, userOffer);
  }
}

module.exports = OutreachAngleBuilder;
