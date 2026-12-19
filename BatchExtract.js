// ────────────────────────────────────────────────────────────────
// BatchExtract.js — Tavily Extract with Budget Tracking
// ────────────────────────────────────────────────────────────────
'use strict';

const freeWeb = require('./freeWeb');

const TAVILY_EXTRACT_ENDPOINT = 'https://api.tavily.com/extract';

async function batchExtractRequest(input, budgetGuard) {
  console.log('[BatchExtract] Started');
  const apiKey = (process.env.TAVILY_API_KEY || 'free-mode');
  if (!apiKey) return { message: 'Missing API Key' };

  const companies = Array.isArray(input.companies) ? input.companies : [];
  let totalSuccessfulUrls = 0;
  const extractedCompanies = [];

  for (const company of companies) {
    // Check budget before starting a new company
    if (!budgetGuard.canSpend(1)) {
      console.log('[BatchExtract] Budget limit reached. Stopping extraction.');
      break;
    }

    // Combine priority and secondary URLs for the extract call
    const allUrls = [...(company.priorityUrls || []), ...(company.secondaryUrls || [])];
    
    try {
      const response = await freeWeb.tavilyFetch(TAVILY_EXTRACT_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ urls: allUrls }),
      });

      if (response.ok) {
        const data = await response.json();
        // Tavily returns 'results' array. Each result is a successful extraction.
        const successCount = data.results?.length || 0;
        totalSuccessfulUrls += successCount;
        
        // Store content for FieldParser
        company.extractedContent = data.results?.map(r => r.raw_content).join('\n\n') || '';
        extractedCompanies.push(company);
      } else {
        console.warn(`[BatchExtract] Tavily error for ${company.name}: ${response.status}`);
      }
    } catch (error) {
      console.error(`[BatchExtract] Failed for ${company.name}:`, error.message);
    }
  }

  // Calculate credits: 1 credit per 5 successful URLs
  const creditsUsed = Math.ceil(totalSuccessfulUrls / 5);
  budgetGuard.addUsage(creditsUsed);
  
  console.log(`[BatchExtract] Finished. Successful URLs: ${totalSuccessfulUrls}, Credits Used: ${creditsUsed}`);
  return { companies: extractedCompanies };
}

module.exports = batchExtractRequest;
