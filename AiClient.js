// AiClient.js
// Small JSON-only model gateway with per-stage token accounting. Construction
// is lazy so deterministic paths and tests do not require an API key.
'use strict';

let client = null;
function getClient() {
  if (!client) {
    const OpenAI = require('openai');
    client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  }
  return client;
}

function estimateTokens(text) { return Math.ceil(String(text || '').length / 4); }

async function completeJson({ stage, system, user, tracker = null, model = 'gpt-4o-mini', temperature = 0, maxTokens = 1200, clientOverride = null }) {
  const api = clientOverride || getClient();
  const completion = await api.chat.completions.create({
    model,
    temperature,
    max_tokens: maxTokens,
    response_format: { type: 'json_object' },
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }]
  });
  tracker?.record(stage, completion, {
    prompt_tokens: estimateTokens(system) + estimateTokens(user),
    completion_tokens: estimateTokens(completion.choices?.[0]?.message?.content || '')
  });
  const raw = completion.choices?.[0]?.message?.content || '{}';
  return { data: JSON.parse(raw), usage: completion.usage || null, raw };
}

module.exports = { completeJson, estimateTokens };
