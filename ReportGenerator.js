// ReportGenerator.js
'use strict';

const CompanyEmailGuard = require('./CompanyEmailGuard');

function prepareSavedCompanies(savedCompanies = []) {
  return (Array.isArray(savedCompanies) ? savedCompanies : []).map(sc => ({
    ...CompanyEmailGuard.sanitizeCompanyForRead(sc?.companyData || {}),
    companyId: sc?.companyId,
    userId: sc?.userId
  }));
}

async function create(companies, branding, isWhiteLabel = false) {
  if (!companies || !companies.length) throw new Error('No companies provided for report.');
  const puppeteer = require('puppeteer-core');
  const chromium = require('@sparticuz/chromium');

  console.log('[ReportGen] Launching browser with @sparticuz/chromium...');
  
  const browser = await puppeteer.launch({
    args: chromium.args,
    defaultViewport: chromium.defaultViewport,
    executablePath: await chromium.executablePath(),
    headless: chromium.headless,
  });

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1024, height: 768 });

    const htmlContent = buildHTMLTemplate(companies, branding, isWhiteLabel);
    await page.setContent(htmlContent, { waitUntil: 'networkidle0' });

    const pdfBuffer = await page.pdf({
      format: 'A4',
      printBackground: true,
      margin: { top: '20mm', bottom: '20mm', left: '15mm', right: '15mm' },
      displayHeaderFooter: true,
      headerTemplate: '<div></div>',
      footerTemplate: `
        <div style="font-size:9px; color:#999; width:100%; text-align:center;">
          ${isWhiteLabel ? escapeHtml(branding.companyName || 'Agency') : 'Skyline AI'} | Page <span class="pageNumber"></span> of <span class="totalPages"></span>
        </div>
      `
    });

    console.log('[ReportGen] PDF generated successfully!');
    return pdfBuffer;

  } catch (err) {
    console.error('[ReportGenerator] Puppeteer Error:', err);
    throw err;
  } finally {
    await browser.close();
  }
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function buildHTMLTemplate(companies, branding, isWhiteLabel) {
  companies = (Array.isArray(companies) ? companies : []).map(company => CompanyEmailGuard.sanitizeCompanyForRead(company));
  const primaryColor = isWhiteLabel && branding.primaryColor ? branding.primaryColor : '#00DFFF';
  const secondaryColor = isWhiteLabel && branding.secondaryColor ? branding.secondaryColor : '#2ecc71';

  let logoHtml = '';
  if (isWhiteLabel && branding.logoUrl) {
    const safeSrc = String(branding.logoUrl).replace(/"/g, '%22').replace(/</g, '%3C').replace(/>/g, '%3E');
    logoHtml = `<img src="${safeSrc}" alt="Logo" style="height:40px; max-width:150px; object-fit:contain;" />`;
  } else if (!isWhiteLabel) {
    logoHtml = `<div style="font-weight:bold; font-size:18px; color:${primaryColor};">SKYLINE AI</div>`;
  } else {
    logoHtml = `<div style="font-weight:bold; font-size:18px; color:${primaryColor};">${escapeHtml(branding.companyName || 'AGENCY')}</div>`;
  }

  const title = isWhiteLabel
    ? `${escapeHtml(branding.companyName || 'Agency Name')} Lead Intelligence Report`
    : 'Skyline AI Lead Intelligence Report';

  const subtitle = isWhiteLabel
    ? `Prepared for Client Review • ${new Date().toLocaleDateString()}`
    : `Internal Analysis • ${new Date().toLocaleDateString()}`;

  const companyCards = companies.map((c, index) => {
    const d = c.contract || {};
    const val = (key) => {
      const v = d[key]?.value || c[key];
      return v ? escapeHtml(String(v)) : 'N/A';
    };
    const statusBadge = (key) => {
      const s = d[key]?.status || 'not_found';
      const colors = { verified: '#2ecc71', named_verified: '#2ecc71', role_based: '#e67e22', derived: '#00B8D9', not_found: '#999' };
      const bg = colors[s] || '#eee';
      return `<span style="background:${bg}; color:white; padding:2px 6px; border-radius:4px; font-size:10px; text-transform:uppercase;">${s.replace('_', ' ')}</span>`;
    };

    return `
      <div class="company-card" style="page-break-inside: avoid; margin-bottom: 20px; border: 1px solid #ddd; border-radius: 8px; overflow: hidden; box-shadow: 0 2px 4px rgba(0,0,0,0.05);">
        <div style="background: linear-gradient(90deg, ${primaryColor}22, transparent); padding: 15px; border-bottom: 1px solid #eee;">
          <h3 style="margin:0; font-size:18px; color:#333;">${index + 1}. ${val('company_name')}</h3>
          ${c.deliverable === false ? '<div style="font-size:10px; color:#b94a48; font-weight:bold; margin-top:4px;">NOT DELIVERABLE — VALID BUSINESS EMAIL REQUIRED</div>' : ''}
          <div style="font-size:12px; color:#666; margin-top:4px;">
            ${val('industry')} • ${val('city')}, ${val('country')}
          </div>
        </div>
        <div style="padding: 15px; display: grid; grid-template-columns: 1fr 1fr; gap: 15px;">
          <div>
            <div style="margin-bottom:10px;">
              <strong style="font-size:11px; color:#888; text-transform:uppercase;">Decision Maker</strong>
              <div style="font-size:14px; margin-top:2px;">${val('decision_maker_name')} (${val('decision_maker_title')})</div>
              <div style="font-size:11px; color:#666; margin-top:2px;">Proof: ${statusBadge('decision_maker_proof_tier')}</div>
            </div>
            <div style="margin-bottom:10px;">
              <strong style="font-size:11px; color:#888; text-transform:uppercase;">Contact Info</strong>
              <div style="font-size:13px; margin-top:2px;">📧 ${val('business_email')} ${statusBadge('business_email')}</div>
              <div style="font-size:13px; margin-top:2px;">📞 ${val('phone_number')}</div>
            </div>
          </div>
          <div>
            <div style="margin-bottom:10px;">
              <strong style="font-size:11px; color:#888; text-transform:uppercase;">Growth Signal</strong>
              <div style="font-size:13px; margin-top:2px; background:#f9f9f9; padding:5px; border-radius:4px;">
                ${val('growth_signal') !== 'N/A' ? JSON.stringify(d.growth_signal?.value || c.growth_signal || '').slice(0, 100) + '...' : 'None Detected'}
              </div>
            </div>
            <div>
              <strong style="font-size:11px; color:#888; text-transform:uppercase;">Outreach Angle</strong>
              <div style="font-size:13px; margin-top:2px; font-style:italic; color:#555; border-left: 3px solid ${secondaryColor}; padding-left: 8px;">
                "${val('outreach_angle') || 'No angle generated.'}"
              </div>
            </div>
          </div>
        </div>
        <div style="background:#fafafa; padding: 10px 15px; font-size:10px; color:#999; border-top:1px solid #eee;">
          Verified: ${val('last_verified')} | Completeness: ${Math.round((c.filledFields || 0) / 26 * 100)}%
        </div>
      </div>
    `;
  }).join('');

  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <style>
        body { font-family: 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #333; line-height: 1.5; margin: 0; padding: 0; }
        .report-header { text-align: center; margin-bottom: 30px; padding-bottom: 20px; border-bottom: 2px solid ${primaryColor}; }
        .report-title { font-size: 24px; font-weight: bold; color: #222; margin: 0; }
        .report-subtitle { font-size: 14px; color: #666; margin-top: 5px; }
        .summary-box { background: #f4f4f4; padding: 15px; border-radius: 8px; margin-bottom: 20px; display: flex; justify-content: space-around; text-align: center; }
        .stat-item strong { display: block; font-size: 18px; color: ${primaryColor}; }
        .stat-item span { font-size: 11px; color: #888; text-transform: uppercase; }
      </style>
    </head>
    <body>
      <div class="report-header">
        <div style="margin-bottom:10px;">${logoHtml}</div>
        <h1 class="report-title">${title}</h1>
        <div class="report-subtitle">${subtitle}</div>
      </div>
      <div class="summary-box">
        <div class="stat-item"><strong>${companies.length}</strong><span>Companies</span></div>
        <div class="stat-item"><strong>${Math.round(companies.reduce((acc, c) => acc + (c.filledFields || 0), 0) / companies.length)}</strong><span>Avg Fields Filled</span></div>
        <div class="stat-item"><strong>${new Date().toLocaleDateString()}</strong><span>Report Date</span></div>
      </div>
      ${companyCards}
      <div style="margin-top:30px; font-size:10px; color:#aaa; text-align:center; border-top:1px solid #eee; padding-top:10px;">
        ${isWhiteLabel
          ? `© ${new Date().getFullYear()} ${escapeHtml(branding.companyName || 'Agency')}. All rights reserved.`
          : `Data powered by Skyline AI. Confidential.`}
      </div>
    </body>
    </html>
  `;
}

module.exports = { create, prepareSavedCompanies, _private: { buildHTMLTemplate } };
