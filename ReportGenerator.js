// ReportGenerator.js
'use strict';

const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');
const os = require('os');

async function create(companies, branding, isWhiteLabel = false) {
  if (!companies || !companies.length) throw new Error('No companies provided for report.');

  let executablePath = null;

  // ✅ METHOD 1: Try puppeteer.executablePath() first
  try {
    const pptrPath = puppeteer.executablePath();
    if (pptrPath && fs.existsSync(pptrPath)) {
      executablePath = pptrPath;
      console.log(`[ReportGen] Using puppeteer.executablePath(): ${executablePath}`);
    }
  } catch (e) {
    console.warn('[ReportGen] puppeteer.executablePath() failed:', e.message);
  }

  // ✅ METHOD 2: Search known paths
  if (!executablePath) {
    const homeDir = os.homedir();
    const searchPaths = [
      '/opt/render/.cache/puppeteer',
      path.join(homeDir, '.cache', 'puppeteer'),
      path.join(__dirname, 'node_modules', 'puppeteer', '.local-chromium'),
      path.join(__dirname, 'node_modules', 'puppeteer-core', '.local-chromium')
    ];

    for (const basePath of searchPaths) {
      if (!fs.existsSync(basePath)) continue;
      
      // Recursive search
      const findChrome = (dir, depth = 0) => {
        if (depth > 5) return null;
        try {
          const items = fs.readdirSync(dir, { withFileTypes: true });
          for (const item of items) {
            const fullPath = path.join(dir, item.name);
            if (item.isFile() && (item.name === 'chrome' || item.name === 'chromium')) {
              return fullPath;
            }
            if (item.isDirectory()) {
              const result = findChrome(fullPath, depth + 1);
              if (result) return result;
            }
          }
        } catch (e) {}
        return null;
      };

      const found = findChrome(basePath);
      if (found) {
        executablePath = found;
        console.log(`[ReportGen] Found Chrome at: ${executablePath}`);
        break;
      }
    }
  }

  // ✅ METHOD 3: System Chrome
  if (!executablePath) {
    const sysPaths = ['/usr/bin/google-chrome-stable', '/usr/bin/chromium-browser', '/usr/bin/chromium'];
    for (const p of sysPaths) {
      if (fs.existsSync(p)) {
        executablePath = p;
        console.log(`[ReportGen] Using system Chrome: ${executablePath}`);
        break;
      }
    }
  }

  if (!executablePath) {
    throw new Error('Chrome not found. Run: npx puppeteer browsers install chrome');
  }

  const browser = await puppeteer.launch({
    executablePath,
    headless: 'new',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--single-process'
    ]
  });

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1024, height: 768 });
    const htmlContent = buildHTMLTemplate(companies, branding, isWhiteLabel);
    await page.setContent(htmlContent, { waitUntil: 'networkidle0' });

    return await page.pdf({
      format: 'A4',
      printBackground: true,
      margin: { top: '20mm', bottom: '20mm', left: '15mm', right: '15mm' },
      displayHeaderFooter: true,
      headerTemplate: '<div></div>',
      footerTemplate: `<div style="font-size:9px;color:#999;width:100%;text-align:center;">${isWhiteLabel ? escapeHtml(branding.companyName || 'Agency') : 'Skyline AI'} | Page <span class="pageNumber"></span>/<span class="totalPages"></span></div>`
    });
  } finally {
    await browser.close();
  }
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function buildHTMLTemplate(companies, branding, isWhiteLabel) {
  const primaryColor = isWhiteLabel && branding.primaryColor ? branding.primaryColor : '#00DFFF';
  const logoHtml = isWhiteLabel && branding.logoUrl 
    ? `<img src="${String(branding.logoUrl).replace(/"/g,'%22')}" style="height:40px;max-width:150px;" />`
    : `<div style="font-weight:bold;font-size:18px;color:${primaryColor};">SKYLINE AI</div>`;

  const cards = companies.map((c, i) => {
    const d = c.contract || {};
    const v = k => escapeHtml(d[k]?.value || c[k] || 'N/A');
    return `<div style="page-break-inside:avoid;margin-bottom:20px;border:1px solid #ddd;border-radius:8px;overflow:hidden;">
      <div style="background:linear-gradient(90deg,${primaryColor}22,transparent);padding:15px;border-bottom:1px solid #eee;">
        <h3 style="margin:0;font-size:18px;">${i+1}. ${v('company_name')}</h3>
        <div style="font-size:12px;color:#666;">${v('industry')} • ${v('city')}, ${v('country')}</div>
      </div>
      <div style="padding:15px;display:grid;grid-template-columns:1fr 1fr;gap:15px;">
        <div><strong style="font-size:11px;color:#888;">DM:</strong> ${v('decision_maker_name')} (${v('decision_maker_title')})<br><strong style="font-size:11px;color:#888;">Email:</strong> ${v('business_email')}<br><strong style="font-size:11px;color:#888;">Phone:</strong> ${v('phone_number')}</div>
        <div><strong style="font-size:11px;color:#888;">Angle:</strong><em>"${v('outreach_angle')}"</em></div>
      </div>
    </div>`;
  }).join('');

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{font-family:sans-serif;margin:0;padding:20px;}</style></head><body>
    <div style="text-align:center;margin-bottom:30px;padding-bottom:20px;border-bottom:2px solid ${primaryColor};">${logoHtml}<h1>${escapeHtml(branding.companyName||'Skyline AI')} Report</h1></div>
    ${cards}
  </body></html>`;
}

module.exports = { create };
