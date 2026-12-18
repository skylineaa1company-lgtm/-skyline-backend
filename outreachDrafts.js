// outreachDrafts.js — deterministic outreach email drafts + optional AI polish.
//
// Template mode (free): 4 goals × 3 tones, filled strictly from the user's own
// company rows. AI polish mode (credits): batched gpt-4o-mini rewrite with hard
// rules (facts only, <150 words) and per-email fallback to the template version.
// This module writes drafts only — it never sends email.
'use strict';

const AiClient = require('./AiClient');

const GOALS = ['intro', 'follow_up', 'break_up', 'custom'];
const TONES = ['friendly', 'direct', 'formal'];

function clean(s, max = 220) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max);
}

function hookFor(row) {
  if (row.angle) return clean(row.angle, 180);
  if (row.summary) return clean(row.summary, 180);
  if (row.industry) return clean(`the work you're doing in ${row.industry}${row.city ? ` (${row.city})` : ''}`, 180);
  return clean(`what you're building at ${row.companyName}`, 180);
}

function subjectFor(goal, tone, row, opts) {
  const first = row.contactName ? row.contactName.split(' ')[0] : '';
  const S = {
    intro: {
      friendly: first ? `Quick hello, ${first} — from ${opts.senderCompany || 'our team'}` : `Quick hello — ${opts.senderCompany || 'our team'} & ${row.companyName}`,
      direct: `${row.companyName} × ${opts.senderCompany || 'us'} — one idea`,
      formal: `Introduction — ${opts.senderCompany || 'our team'} and ${row.companyName}`
    },
    follow_up: {
      friendly: 'Following up — still relevant?',
      direct: 'Following up (30 seconds)',
      formal: `Follow-up — ${row.companyName}`
    },
    break_up: {
      friendly: 'Shall I close your file?',
      direct: 'Last note from me',
      formal: `Final follow-up — ${row.companyName}`
    },
    custom: {
      friendly: `A quick thought for ${row.companyName}`,
      direct: `Idea for ${row.companyName}`,
      formal: `Regarding ${row.companyName}`
    }
  };
  return clean(S[goal][tone], 90);
}

function bodyFor(goal, tone, row, opts, hook) {
  const first = row.contactName ? row.contactName.split(' ')[0] : 'there';
  const sign = opts.senderName || 'The team';
  const company = opts.senderCompany || '';
  const opener = { friendly: `Hi ${first},`, direct: `${first},`, formal: `Hello ${first},` }[tone];
  const intro = {
    intro: `I came across ${row.companyName} — ${hook}.`,
    follow_up: `I reached out recently about ${row.companyName}. Based on ${hook}, I still think there's a fit.`,
    break_up: `I've reached out a couple of times about ${row.companyName} without hearing back — totally fine if the timing isn't right.`,
    custom: `A quick note about ${row.companyName}: ${hook}.`
  }[goal];
  const value = {
    friendly: 'We help teams like yours turn exactly that kind of momentum into predictable pipeline — no heavy lift.',
    direct: 'We help teams like yours turn that into predictable pipeline. Short call, concrete numbers.',
    formal: 'Our team helps organizations convert that momentum into measurable pipeline growth.'
  }[tone];
  const cta = {
    intro: {
      friendly: 'Worth a 15-minute chat this week? Happy to work around your schedule.',
      direct: 'Open to a 15-minute call this week?',
      formal: 'Would a brief introduction call this week be of interest?'
    },
    follow_up: {
      friendly: "If now isn't the right time, just say the word and I'll follow up later.",
      direct: 'Worth 15 minutes, or should I close the loop?',
      formal: 'Please let me know whether a brief discussion would be convenient.'
    },
    break_up: {
      friendly: `If things change, I'm one reply away. Either way, good luck with the work at ${row.companyName}!`,
      direct: 'If priorities shift, reply and I\'ll pick it back up.',
      formal: 'Should circumstances change, I would be glad to reconnect.'
    },
    custom: {
      friendly: "Curious whether this is on your radar — happy to share what we're seeing.",
      direct: "Is this on your roadmap? Happy to share the data.",
      formal: 'I would welcome the opportunity to discuss this further.'
    }
  }[goal][tone];
  const closing = { friendly: 'Best,', direct: '—', formal: 'Kind regards,' }[tone];
  return [opener, '', intro, '', value, '', cta, '', closing, sign, company ? ` ${company}` : '']
    .join('\n').replace(/\n{3,}/g, '\n\n');
}

function buildTemplateDrafts(rows, opts) {
  return rows.map((row, i) => {
    const hook = hookFor(row);
    return {
      i,
      companyId: row.companyId,
      companyName: row.companyName,
      contactName: row.contactName,
      contactEmail: row.contactEmail,
      role: row.role,
      hook,
      goal: opts.goal,
      tone: opts.tone,
      subject: subjectFor(opts.goal, opts.tone, row, opts),
      body: bodyFor(opts.goal, opts.tone, row, opts, hook),
      polished: false
    };
  });
}

const POLISH_SYSTEM = 'You rewrite short outreach emails. Hard rules: use ONLY the provided facts — never invent names, numbers, products, customers, or claims; each email under 150 words; plain text only (no markdown, no placeholders like [Name]); subject under 60 characters; keep the same tone and goal. Return JSON exactly like {"rewrites":[{"i":0,"subject":"...","body":"..."}]} with one entry per input email.';

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('ai_timeout')), ms); })
  ]);
}

async function polishWithAi(drafts, rows, opts) {
  const out = drafts.map((d) => ({ ...d }));
  const CHUNK = 10;
  for (let start = 0; start < out.length; start += CHUNK) {
    const slice = out.slice(start, start + CHUNK);
    const payload = {
      sender: { name: opts.senderName || '', company: opts.senderCompany || '' },
      emails: slice.map((d) => ({
        i: d.i,
        goal: d.goal,
        tone: d.tone,
        facts: { company: d.companyName, contact: d.contactName || null, role: d.role || null, hook: d.hook },
        draft: { subject: d.subject, body: d.body }
      }))
    };
    const { data } = await withTimeout(AiClient.completeJson({
      stage: 'outreach_polish',
      system: POLISH_SYSTEM,
      user: JSON.stringify(payload),
      model: 'gpt-4o-mini',
      temperature: 0.4,
      maxTokens: 2500
    }), 15000);
    const rewrites = Array.isArray(data && data.rewrites) ? data.rewrites : [];
    for (const r of rewrites) {
      const idx = out.findIndex((d) => d.i === Number(r && r.i));
      if (idx < 0) continue;
      const subject = clean(r.subject, 120);
      const body = clean(r.body, 1200);
      if (subject && body.length >= 40) {
        out[idx].subject = subject;
        out[idx].body = body;
        out[idx].polished = true;
      }
    }
  }
  return out;
}

module.exports = { GOALS, TONES, buildTemplateDrafts, polishWithAi };
