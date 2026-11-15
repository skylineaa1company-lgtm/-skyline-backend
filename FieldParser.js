// ────────────────────────────────────────────────────────────────
// FieldParser.js — Strict 9-Field Extraction
// ────────────────────────────────────────────────────────────────
'use strict';

const OpenAI = require('openai');
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const MODEL = 'gpt-4o-mini';

const SYSTEM_INSTRUCTIONS = `
You are an expert Data Extraction Engineer. Extract exactly these 9 fields from the provided text. 

CRITICAL RULES:
1. If a field is not explicitly stated in the text, return null. DO NOT GUESS.
2. EMAIL: Only mark an email as "verified" if it is a specific business email (e.g., name@domain.com). 
   - Ignore generic emails like info@, contact@, support@, hello@ for the "verified" status.
   - If only generic emails are found, set emailStatus to "generic".
3. COMPANY SIZE & PHONE: These are OPTIONAL. If not explicitly stated, return null.

REQUIRED FIELDS:
1. companyName
2. officialWebsite
3. industry
4. location
5. companyInformation (1-2 sentences)
6. email
7. whyMatched (Short reason why this company fits the user request)
8. sourceUrls
9. lastVerified (Current ISO date)

Return ONLY valid JSON:
{
  "companies": [
    {
      "companyName": "...",
      "officialWebsite": "...",
      "industry": "...",
      "location": "...",
      "companyInformation": "...",
      "email": "...",
      "emailStatus": "verified" | "generic" | "missing",
      "phoneNumber": null,
      "companySize": null,
      "whyMatched": "...",
      "sourceUrls": ["..."],
      "lastVerified": "..."
    }
  ]
}
`;

async function fieldParserRequest(extractOutput, message) {
  console.log('[FieldParser] Started');
  const companies = Array.isArray(extractOutput.companies) ? extractOutput.companies : [];
  if (companies.length === 0) return { companies: [] };

  // In a production environment, you would batch these calls to stay within token limits.
  // For now, we process them in a single batch for simplicity.
  
  try {
    const payload = companies.map(c => ({
      name: c.companyName || c.name,
      content: c.extractedContent || ''
    }));

    const completion = await openai.chat.completions.create({
      model: MODEL,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: SYSTEM_INSTRUCTIONS },
        { role: 'user', content: `User Request: ${message}\n\nData to parse:\n${JSON.stringify(payload)}` }
      ]
    });

    const content = completion.choices?.[0]?.message?.content;
    if (!content) return { companies: [] };

    const parsed = JSON.parse(content);
    return { companies: parsed.companies || [] };

  } catch (error) {
    console.error('[FieldParser] Error:', error.message);
    return { companies: [] };
  }
}

module.exports = fieldParserRequest;
