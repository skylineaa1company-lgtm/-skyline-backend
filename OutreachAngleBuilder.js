// OutreachAngleBuilder.js
// v5 — Builds one evidence-grounded outreach hook per company.
//
// HARD RULES:
//   1. Every claim must cite a field that holds a real value in the contract.
//   2. Fewer than 2 valid citations -> suppress entirely. No generic filler.
//   3. Zero search credits. One AI call over data already in hand.
//   4. Never blocks delivery. It is a bonus, not a promise.
//
// Without the user's own offer as input, this produces an observable-opening
// hook ("they list X but not Y, and they're hiring"), not a tailored pitch.
'use strict';

const OpenAI = require('openai');
const FieldContract = require('./FieldContract');

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const MODEL = 'gpt-4o-mini';
const CONCURRENCY_LIMIT = 4;
const MIN_CITABLE_FACTS = 2;
const MAX_ANGLE_LENGTH = 400;

// Fields the angle is permitted to draw from, in priority order.
const CITABLE_FIELDS = [
  'service_lines',
  'growth_signal',
  'key_clients',
  'industry',
  'city',
  'country',
  'decision_maker_name',
  'decision_maker_title'
];

const SYSTEM_PROMPT = `You write ONE short outreach opening angle for a B2B salesperson.

You are given verified facts about a company. Each fact has a field name.

RULES — these are absolute:
1. Use ONLY the facts provided. Never invent, assume, or embellish.
2. Every claim in your sentence must trace to a specific provided field.
3. Cite the field names you used in cited_fields.
4. If you cannot make a specific, non-obvious observation from at least TWO
   distinct fields, return {"angle": null, "cited_fields": []}. Returning null
   is CORRECT and expected when evidence is thin. Do not pad.
5. Never write generic openers like "I noticed you're a marketing agency" or
   "I came across your website" or "hope you're doing well". Those are failures.
6. Point at something actionable: a gap in their service list, a growth signal
   that implies a need, a client tier that implies budget, a specific specialism.
7. Maximum 2 sentences, under 300 characters. Plain text. No greeting, no sign-off,
   no quotation marks around the whole thing.
8. Do not address the company directly ("you"). Write it as an observation the
   salesperson can act on, e.g. "Evolve lists brand strategy and Webflow but no
   paid media, and they're hiring two designers — pitch paid-media capacity."

Return JSON only:
{"angle": "...", "cited_fields": ["service_lines", "growth_signal"]}`;

function collectFacts(contract) {
  const facts = [];
  for (const name of CITABLE_FIELDS) {
    const field = contract?.[name];
    if (!field || !FieldContract.hasValue(field.value)) continue;

    let rendered = null;
    const v = field.value;

    if (name === 'service_lines' && Array.isArray(v)) {
      rendered = v.join(', ');
    } else if (name === 'key_clients' && Array.isArray(v)) {
      rendered = v.map(c => (typeof c === 'object' ? c.name : c)).filter(Boolean).join(', ');
    } else if (name === 'growth_signal' && typeof v === 'object') {
      const parts = [v.signal_type, v.summary].filter(Boolean);
      rendered = parts.join(': ');
      if (v.signal_date) rendered += ` (${v.signal_date})`;
    } else if (typeof v === 'string' || typeof v === 'number') {
      rendered = String(v);
    }

    if (rendered && rendered.trim()) {
      facts.push({ field: name, value: rendered.trim().slice(0, 300) });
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
          content: `Company: ${companyName}${offerLine}\n\nVerified facts:\n${JSON.stringify(facts, null, 2)}`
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
   * Build angles for an array of profiles that already passed the gate.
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

    const results = await runWithConcurrency(
      profiles,
      p => buildOne(p.contract, p.company_name, userOffer),
      CONCURRENCY_LIMIT
    );

    let built = 0, suppressed = 0;
    const reasons = {};
    for (const r of results.values()) {
      if (r.angle) built++;
      else {
        suppressed++;
        const key = r.suppressed_reason || 'unknown';
        reasons[key] = (reasons[key] || 0) + 1;
      }
    }

    console.log('[OutreachAngleBuilder] Complete', { built, suppressed, reasons });
    return results;
  }

  static async buildOne(contract, companyName, userOffer = null) {
    return buildOne(contract, companyName, userOffer);
  }
}

module.exports = OutreachAngleBuilder;
