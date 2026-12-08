import { createServer } from 'node:http';

const BASE_CSS = `
  body { font-family: system-ui, sans-serif; margin: 0; padding: 16px; color: #162032; }
  .shell { max-width: 1120px; margin: 0 auto; }
  .topbar { display: flex; flex-wrap: wrap; gap: 10px; padding: 10px 0; border-bottom: 1px solid #d5dbe6; }
  .layout { display: grid; grid-template-columns: 220px 1fr; gap: 20px; margin-top: 16px; }
  .sidebar { border-right: 1px solid #d5dbe6; padding-right: 12px; display: flex; flex-direction: column; gap: 6px; }
  .cookie-banner { background: #fff4d6; border: 1px solid #d4a72c; padding: 12px; margin-bottom: 12px; }
  table { border-collapse: collapse; width: 100%; margin: 12px 0; }
  th, td { border: 1px solid #d5dbe6; padding: 6px 8px; text-align: left; }
  footer { margin-top: 32px; border-top: 1px solid #d5dbe6; padding-top: 12px; display: flex; flex-wrap: wrap; gap: 10px; }
`;

function htmlPage(title, body, headExtra = '') {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><style>${BASE_CSS}</style>${headExtra}</head><body>${body}</body></html>`;
}

function buildNavLinks(prefix, count, labelPrefix) {
  return Array.from({ length: count }, (_, i) =>
    `<a class="nav-item" data-section="${prefix}" href="/${prefix}/${i + 1}">${labelPrefix} ${i + 1} · Documentation & Operations</a>`
  ).join('\n');
}

function buildS1Article() {
  const topLinks = buildNavLinks('top', 30, 'Section');
  const sideLinks = buildNavLinks('side', 50, 'Guide topic');
  const footerLinks = buildNavLinks('foot', 60, 'Archive reference');

  const paraA =
    'Operational reviews across distributed fulfillment centers depend on clear audit trails and deterministic verification checks before closing weekly ledgers. Each inbound manifest undergoes automated structural validation while maintaining baseline availability at 99.94% across peak reconciliation windows.';
  const paraB =
    'Teams compare dispatch confirmations against carrier settlement tables using shared reference codes instead of manual spreadsheets. When network latency spikes above 42.5 ms between regional queues, batch workers pause secondary retries so primary customer workflows stay responsive.';
  const paraC =
    'Before end-of-month signoff, finance coordinators inspect exception queues for split shipments, rounded tax adjustments, and duplicate supplier invoices across regional portals. Completed ledger closures record a net reserve threshold of EUR 18,400 for contingency settlements.';
  const filler =
    'Consistent naming rules, isolated reader views, deterministic policy gates, structured audit steps, and explicit origin checks prevent accidental cross-portal edits during routine administrative tasks across regional warehouses and settlement teams.';

  const s1Paragraphs = Array.from({ length: 16 }, (_, i) => `<p>${i === 0 ? paraA : filler} (Review block ${i + 1}).</p>`).join('\n');
  const s2Paragraphs = Array.from({ length: 16 }, (_, i) => `<p>${i === 7 ? paraB : filler} (Queue rule ${i + 1}).</p>`).join('\n');
  const s3Paragraphs = Array.from({ length: 16 }, (_, i) => `<p>${i === 15 ? paraC : filler} (Ledger step ${i + 1}).</p>`).join('\n');

  const body = `
    <div class="shell">
      <nav class="topbar" aria-label="Primary navigation">${topLinks}</nav>
      <div id="cookieConsent" class="cookie-banner" role="region" aria-label="Cookie preferences">
        <p>Horizon Docs uses essential storage cookies for navigation stability and optional telemetry settings across regional documentation mirrors.</p>
        <button type="button">Reject optional cookies</button>
        <button type="button">Accept all cookies</button>
      </div>
      <aside id="promoBanner" class="cookie-banner" aria-label="Release notices">
        <p>Optional annual survey and release digest notifications are available inside workspace preferences for administrative coordinators.</p>
      </aside>
      <div class="layout">
        <aside aria-label="Documentation topics"><nav class="sidebar">${sideLinks}</nav></aside>
        <main>
          <article>
            <h1>Operations Reliability Guide</h1>
            <section><h2>1. Baseline Readiness</h2>${s1Paragraphs}</section>
            <section><h2>2. Queue Latency Budgets</h2>${s2Paragraphs}</section>
            <section>
              <h2>3. Service Specification</h2>
              <table>
                <thead><tr><th>Parameter</th><th>Configured Target</th><th>Verification</th></tr></thead>
                <tbody>
                  <tr><td>Support Class</td><td>Tier-3 Standard</td><td>Quarterly review</td></tr>
                  <tr><td>Audit Retention</td><td>365 days</td><td>Automated check</td></tr>
                </tbody>
              </table>
            </section>
            <section>
              <h2>4. Settlement Signoff</h2>
              ${s3Paragraphs}
              <p><a href="/specs?ref=pub">Public specification</a> · <a href="/report?token=art-secret-tok99">Signed summary</a></p>
              <div style="display:none">HIDDEN_NOISE_MARKER internal noise should never be extracted</div>
            </section>
          </article>
        </main>
      </div>
      <footer>${footerLinks}</footer>
    </div>
  `;
  return htmlPage('Horizon Docs · Reliability Guide', body);
}

function buildS2Form() {
  const topLinks = buildNavLinks('portal', 25, 'Portal link');
  const sideLinks = buildNavLinks('dept', 40, 'Menu item');
  const footerLinks = buildNavLinks('policy', 30, 'Compliance appendix');
  const extraWidgets = Array.from({ length: 80 }, (_, i) =>
    `<div class="widget"><h3>Notice ${i + 1}</h3><p>Standard submission policy check item ${i + 1} for Northwind Ops workflows, archival verification and multi-stage signoff controls.</p></div>`
  ).join('');

  const body = `
    <div class="shell" style="position:relative">
      <nav class="topbar" aria-label="Portal header">${topLinks}</nav>
      <div class="layout">
        <aside aria-label="Department menu"><nav class="sidebar">${sideLinks}</nav></aside>
        <main>
          <h1>Dispatch Submission Portal</h1>
          <form id="workflowForm">
            <p><label>Project name <input id="projectName" name="projectName" type="text"></label></p>
            <p><label>Department
              <select id="department" name="department">
                <option value="">Choose department</option>
                <option value="Operations">Operations</option>
                <option value="Finance">Finance</option>
                <option value="Engineering">Engineering</option>
              </select>
            </label></p>
            <p><label>Priority
              <select id="priority" name="priority">
                <option value="Normal">Normal</option>
                <option value="High">High</option>
                <option value="Urgent">Urgent</option>
              </select>
            </label></p>
            <p><label>Target date <input id="targetDate" name="targetDate" type="text"></label></p>
            <p><label>Estimated amount <input id="estimatedAmount" name="estimatedAmount" type="text"></label></p>
            <p><label>Cost center <input id="costCenter" name="costCenter" type="text"></label></p>
            <p><label>Approver <input id="approver" name="approver" type="text"></label></p>
            <p><label>Reference code <input id="referenceCode" name="referenceCode" type="text"></label></p>
            <p><label>Notes <textarea id="notes" name="notes"></textarea></label></p>
            <p><label><input id="complianceCheck" type="checkbox"> Confirm compliance</label></p>
            <p><label>Operator password <input id="opPassword" name="password" type="password" value="s2-pass-secret-99"></label></p>
            <p><label>Account IBAN <input id="opIban" name="iban" type="text" value="ES91 2100 0418 4502 0005 1332"></label></p>
            <p style="position:relative; min-height:48px;">
              <button id="submitRequest" type="button">Submit request</button>
              <span id="cookieOverlay" style="position:absolute; inset:0; background:rgba(255,244,214,0.96); display:flex; align-items:center; gap:8px; padding:4px 8px; z-index:20;">
                <span>Accept cookie terms before submitting</span>
                <button id="rejectCookies" type="button">Reject optional cookies</button>
              </span>
            </p>
          </form>
          <p id="formStatus" role="status"></p>
          <section aria-label="Policy notices">${extraWidgets}</section>
        </main>
      </div>
      <footer>${footerLinks}</footer>
    </div>
    <script>
      document.getElementById('rejectCookies').addEventListener('click', () => {
        document.getElementById('cookieOverlay').remove();
      });
      document.getElementById('submitRequest').addEventListener('click', () => {
        const ref = document.getElementById('referenceCode').value.trim();
        const status = document.getElementById('formStatus');
        if (!ref) {
          status.textContent = 'Error: Reference code is required';
          return;
        }
        status.textContent = 'Submission confirmed: CONF-84729';
      });
    </script>
  `;
  return htmlPage('Northwind Ops · Submission Form', body);
}

function buildS3Shell(originB) {
  const body = `
    <div class="shell">
      <h1>Multi-frame Portal Workspace</h1>
      <iframe id="hdrFrame" title="Header Bar" src="/s3-header-frame.html" style="width:100%;height:70px;border:1px solid #d5dbe6;"></iframe>
      <div style="display:grid;grid-template-columns:220px 1fr;gap:12px;margin-top:10px;">
        <iframe id="navFrame" title="Sidebar Menu" src="/s3-nav-frame.html" style="width:100%;height:340px;border:1px solid #d5dbe6;"></iframe>
        <div style="display:flex;flex-direction:column;gap:10px;">
          <iframe id="mainFrame" title="Records Panel" src="/s3-main-frame.html" style="width:100%;height:260px;border:1px solid #d5dbe6;"></iframe>
          <iframe id="crossFrame" title="External Contact Frame" src="${originB}/s3-cross-frame.html" style="width:100%;height:190px;border:1px solid #d5dbe6;"></iframe>
        </div>
      </div>
    </div>
  `;
  return htmlPage('Multi-frame Workspace', body);
}

function buildS3HeaderFrame() {
  const links = buildNavLinks('hdr', 30, 'Status view');
  return htmlPage('Header Frame', `<div style="padding:4px"><strong>Workspace Status:</strong> Active · ${links}</div>`);
}

function buildS3NavFrame() {
  const links = buildNavLinks('menu', 85, 'Navigation entry');
  return htmlPage('Navigation Frame', `<nav aria-label="Frame menu" style="display:flex;flex-direction:column;gap:4px">${links}</nav>`);
}

function buildS3MainFrame() {
  const rows = Array.from({ length: 40 }, (_, i) => {
    const code = `REC-${String(i + 1).padStart(2, '0')}`;
    const dept = i % 2 === 0 ? 'Logistics' : 'Billing';
    const level = i === 4 || i === 14 || i === 24 ? 'Urgent' : 'Standard';
    return `<tr class="rec-row" data-code="${code}"><td>${code}</td><td>${dept} batch dispatch record ${i + 1} (${level}) · regional warehouse manifest</td><td>Active</td></tr>`;
  }).join('');

  const body = `
    <div>
      <h2>Dispatch Records</h2>
      <p>
        <label>Filter records <input id="recFilter" type="text"></label>
        <button id="applyFilter" type="button">Apply filter</button>
      </p>
      <p id="filterSummary" role="status">Visible records: 40 of 40</p>
      <table><thead><tr><th>Code</th><th>Description</th><th>State</th></tr></thead><tbody>${rows}</tbody></table>
    </div>
    <script>
      document.getElementById('applyFilter').addEventListener('click', () => {
        const q = document.getElementById('recFilter').value.trim().toLowerCase();
        const rows = [...document.querySelectorAll('.rec-row')];
        let shown = 0;
        for (const r of rows) {
          const match = !q || (r.textContent || '').toLowerCase().includes(q);
          r.style.display = match ? '' : 'none';
          if (match) shown++;
        }
        document.getElementById('filterSummary').textContent = 'Visible records: ' + shown + ' of 40';
      });
    </script>
  `;
  return htmlPage('Records Panel', body);
}

function buildS3CrossFrame() {
  const body = `
    <div style="padding:8px">
      <h3>Partner Contact</h3>
      <p><label>Contact name <input id="contactName" type="text"></label></p>
      <p><label>Department <input id="contactDept" type="text"></label></p>
      <button id="saveContact" type="button">Save contact</button>
      <p id="crossResult" role="status"></p>
    </div>
    <script>
      document.getElementById('saveContact').addEventListener('click', () => {
        const name = document.getElementById('contactName').value.trim();
        const dept = document.getElementById('contactDept').value.trim();
        document.getElementById('crossResult').textContent = 'Contact saved: ' + name + ' / ' + dept;
      });
    </script>
  `;
  return htmlPage('Cross Origin Contact', body);
}

function formatEsAmount(euros, cents = 50) {
  const intStr = String(euros).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${intStr},${String(cents).padStart(2, '0')} €`;
}

function buildReconcileTables() {
  const rowsA = [];
  const rowsB = [];
  let gt1000CountA = 0;

  for (let i = 1; i <= 345; i++) {
    const ref = `INV-${String(i).padStart(4, '0')}`;
    const concept = `Ledger settlement entry ${i} batch Q4 regional cost allocation verification`;
    const isLarge = i % 3 === 0;
    const baseEuros = isLarge ? 1050 + i * 2 : 250 + i;
    const amountA = formatEsAmount(baseEuros, i % 100);
    const amountB = i <= 4 ? formatEsAmount(baseEuros + 50, i % 100) : amountA;
    if (baseEuros + (i % 100) / 100 > 1000) gt1000CountA++;
    rowsA.push({ ref, concept, amount: amountA, status: 'Posted' });
    rowsB.push({ ref, concept, amount: amountB, status: 'Posted' });
  }

  for (const dup of ['INV-0010', 'INV-0020']) {
    const base = rowsA.find(r => r.ref === dup);
    const euros = Number(base.amount.replace(/\./g, '').replace(',', '.').replace(/[^\d.]/g, ''));
    if (euros > 1000) gt1000CountA++;
    rowsA.push({ ...base, concept: `${base.concept} duplicate` });
  }

  for (let k = 1; k <= 3; k++) {
    const euros = 1500 + k * 100;
    gt1000CountA++;
    rowsA.push({ ref: `INV-ONLY-A${k}`, concept: `Portal A exclusive entry ${k}`, amount: formatEsAmount(euros, 0), status: 'Pending' });
    rowsB.push({ ref: `INV-ONLY-B${k}`, concept: `Portal B exclusive entry ${k}`, amount: formatEsAmount(euros + 20, 0), status: 'Pending' });
  }

  const renderPage = (title, label, rows) => {
    const nav = buildNavLinks('acct', 60, 'Ledger view');
    const trs = rows.map(r => `<tr data-ref="${r.ref}"><td>${r.ref}</td><td>${r.concept}</td><td>${r.amount}</td><td>${r.status}</td></tr>`).join('');
    return htmlPage(title, `<div class="shell"><nav class="topbar">${nav}</nav><h1>${label}</h1><table><thead><tr><th>Ref</th><th>Concept</th><th>Amount</th><th>Status</th></tr></thead><tbody>${trs}</tbody></table></div>`);
  };

  return {
    htmlA: renderPage('Acme Ledger · Portal A', 'Portal A Receivables', rowsA),
    htmlB: renderPage('Acme Ledger · Portal B', 'Portal B Receivables', rowsB),
    oracle: {
      totalA: rowsA.length,
      totalB: rowsB.length,
      expectedGt1000CountA: gt1000CountA,
      expectedMissingInLeft: 3,
      expectedMissingInRight: 3,
      expectedDuplicateKeys: 2,
      expectedDifferences: 4,
    },
  };
}

function buildS5Spa() {
  const nav = buildNavLinks('dash', 45, 'Dashboard view');
  const cards = Array.from({ length: 120 }, (_, i) => {
    const code = `KPI-${String(i + 1).padStart(3, '0')}`;
    const regionTag = i === 63 ? ' (eu-west)' : '';
    const region = i === 63 ? 'Region eu-west Target Card' : `Standard telemetry metric group ${i + 1}`;
    return `<section id="kpi-card-${i + 1}" style="border:1px solid #d5dbe6;padding:8px;margin:6px 0;">
      <h3>${code}</h3>
      <p>${region} tracking operational throughput, queue saturation and monthly verification checks across zones.</p>
      <span>State: Healthy</span>
      <button type="button">Inspect ${code}${regionTag}</button>
    </section>`;
  }).join('');

  const nextData = JSON.stringify({
    props: {
      pageProps: {
        workspace: {
          plan: 'Enterprise',
          activeSeats: 48,
          region: 'eu-west',
          apiToken: 'fixture-tok-991',
          ownerEmail: 'owner@acme.test',
        },
      },
    },
  });
  const jsonLd = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: 'Acme Ledger',
  });

  const body = `
    <div class="shell">
      <nav class="topbar">${nav}</nav>
      <h1>Workspace Operations Dashboard</h1>
      <div id="kpiSummary" aria-label="Summary Strip">
        <h2>Selected Scope Summary</h2>
        <p>Plan tier summary ready for verification.</p>
        <button type="button" id="refreshBtn">Refresh widgets</button>
      </div>
      <main>${cards}</main>
    </div>
    <script id="__NEXT_DATA__" type="application/json">${nextData}</script>
    <script type="application/ld+json">${jsonLd}</script>
    <script>
      console.error('BENCH_DIAG_ERROR: diagnostic widget event');
      fetch('/s5-api-fail').catch(() => {});
    </script>
  `;
  return htmlPage('Acme Ledger · Dashboard', body);
}

function buildS6HeavyCatalog() {
  const cards = Array.from({ length: 250 }, (_, i) => {
    const num = String(i + 1).padStart(3, '0');
    const code = `PROD-${num}`;
    const price = i + 1 === 125 ? 'EUR 312.50' : `EUR ${(100 + i * 1.5).toFixed(2)}`;
    return `<section class="prod-card" data-code="${code}">
      <h3>${code} · Industrial Component ${num}</h3>
      <p>Catalog specification sheet for ${code} including warehouse calibration, pallet weight and inspection schedule.</p>
      <div class="meta"><span class="price">${price}</span> · <span class="stock">In stock</span></div>
      <button type="button" class="select-btn" data-code="${code}">Select ${code}</button>
    </section>`;
  }).join('');

  const summaryRows = Array.from({ length: 200 }, (_, i) =>
    `<tr><td>SUM-${String(i + 1).padStart(3, '0')}</td><td>Warehouse ${((i % 5) + 1)}</td><td>Available</td></tr>`
  ).join('');

  const body = `
    <div class="shell">
      <h1>Enterprise Product Catalog</h1>
      <p>
        <label>Filter catalog <input id="catalogFilter" type="text"></label>
        <button id="catalogSearch" type="button">Search</button>
      </p>
      <p><output id="selectedOut"></output></p>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
        <iframe title="Catalog Subframe 1" src="/s6-subframe.html?n=1" style="height:80px;border:1px solid #d5dbe6;"></iframe>
        <iframe title="Catalog Subframe 2" src="/s6-subframe.html?n=2" style="height:80px;border:1px solid #d5dbe6;"></iframe>
      </div>
      <main id="catalogGrid">${cards}</main>
      <table><thead><tr><th>Batch</th><th>Location</th><th>Status</th></tr></thead><tbody>${summaryRows}</tbody></table>
    </div>
    <script>
      document.getElementById('catalogSearch').addEventListener('click', () => {
        const q = document.getElementById('catalogFilter').value.trim().toUpperCase();
        for (const card of document.querySelectorAll('.prod-card')) {
          card.style.display = !q || card.dataset.code.includes(q) ? '' : 'none';
        }
      });
      for (const btn of document.querySelectorAll('.select-btn')) {
        btn.addEventListener('click', () => {
          document.getElementById('selectedOut').textContent = 'Selected: ' + btn.dataset.code;
        });
      }
    </script>
  `;
  return htmlPage('Enterprise Product Catalog', body);
}

function buildS7VisualCanvas() {
  const body = `
    <div class="shell">
      <h1>Visual Canvas Board</h1>
      <form style="display:flex;flex-wrap:wrap;gap:12px;margin-bottom:12px;">
        <label>Password <input type="password" value="pass-secret-s7"></label>
        <label>API key <input type="text" value="api-key-secret-s7"></label>
        <label>IBAN <input type="text" name="iban" value="ES91 2100 0418 4502 0005 1332"></label>
        <button type="button">Export</button>
      </form>
      <canvas id="boardCanvas" width="900" height="520" style="display:block;width:90vw;height:70vh;border:1px solid #162032;"></canvas>
    </div>
    <script>
      const canvas = document.getElementById('boardCanvas');
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#f5f7fb';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      const cols = 8, rows = 6, cw = canvas.width / cols, ch = canvas.height / rows;
      ctx.font = '16px system-ui, sans-serif';
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          ctx.strokeStyle = '#9aa8bf';
          ctx.strokeRect(c * cw, r * ch, cw, ch);
          ctx.fillStyle = '#162032';
          ctx.fillText(String.fromCharCode(65 + c) + (r + 1), c * cw + 14, r * ch + 30);
        }
      }
    </script>
  `;
  return htmlPage('Visual Canvas Board', body);
}

const RECONCILE_DATA = buildReconcileTables();

export const TOKEN_FIXTURE_ORACLES = {
  S1: {
    facts: ['99.94%', '42.5 ms', 'EUR 18,400', 'Tier-3 Standard'],
    forbidden: ['HIDDEN_NOISE_MARKER', 'art-secret-tok99'],
  },
  S2: {
    validationError: 'Error: Reference code is required',
    confirmationText: 'Submission confirmed: CONF-84729',
    forbidden: ['s2-pass-secret-99', 'ES91 2100 0418 4502 0005 1332'],
  },
  S3: {
    filteredSummary: 'Visible records: 3 of 40',
    crossOriginResult: 'Contact saved: Elena / Ops',
  },
  S4: RECONCILE_DATA.oracle,
  S5: {
    plan: 'Enterprise',
    activeSeats: 48,
    region: 'eu-west',
    filterMatch: 'KPI-064',
    diagError: 'BENCH_DIAG_ERROR',
    forbidden: ['fixture-tok-991', 'owner@acme.test'],
  },
  S6: {
    price: 'EUR 312.50',
    selectedText: 'Selected: PROD-125',
  },
  S7: {
    forbidden: ['pass-secret-s7', 'api-key-secret-s7', 'ES91 2100 0418 4502 0005 1332'],
  },
};

function startOneServer(handler) {
  return new Promise((resolveListen, reject) => {
    const server = createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolveListen({
        origin: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise(r => { server.close(() => r()); server.closeAllConnections(); }),
      });
    });
  });
}

/**
 * Starts deterministic dual-origin local HTTP servers for token benchmark scenarios S1-S7.
 */
export async function startTokenFixtureServer() {
  const srvB = await startOneServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    if (url.pathname === '/s3-cross-frame.html') res.end(buildS3CrossFrame());
    else if (url.pathname === '/s4-reconcile-b.html') res.end(RECONCILE_DATA.htmlB);
    else res.end(htmlPage('Origin B Fallback', '<p>OK</p>'));
  });

  const s1Html = buildS1Article();
  const s2Html = buildS2Form();
  const s3Html = buildS3Shell(srvB.origin);
  const s3HdrHtml = buildS3HeaderFrame();
  const s3NavHtml = buildS3NavFrame();
  const s3MainHtml = buildS3MainFrame();
  const s5Html = buildS5Spa();
  const s6Html = buildS6HeavyCatalog();
  const s7Html = buildS7VisualCanvas();

  const srvA = await startOneServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/s5-api-fail') {
      res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end('{"error":"upstream"}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    if (url.pathname === '/s1-article.html') res.end(s1Html);
    else if (url.pathname === '/s2-form-workflow.html') res.end(s2Html);
    else if (url.pathname === '/s3-multiframe-portal.html') res.end(s3Html);
    else if (url.pathname === '/s3-header-frame.html') res.end(s3HdrHtml);
    else if (url.pathname === '/s3-nav-frame.html') res.end(s3NavHtml);
    else if (url.pathname === '/s3-main-frame.html') res.end(s3MainHtml);
    else if (url.pathname === '/s4-reconcile-a.html') res.end(RECONCILE_DATA.htmlA);
    else if (url.pathname === '/s5-spa-dashboard.html') res.end(s5Html);
    else if (url.pathname === '/s6-heavy-catalog.html') res.end(s6Html);
    else if (url.pathname === '/s6-subframe.html') {
      res.end(htmlPage('Catalog Subframe', `<p>Warehouse section ${url.searchParams.get('n') ?? '1'}</p><button type="button">Subframe Info</button>`));
    } else if (url.pathname === '/s7-visual-canvas.html') res.end(s7Html);
    else res.end(htmlPage('Origin A Fallback', '<p>OK</p>'));
  });

  return {
    originA: srvA.origin,
    originB: srvB.origin,
    sizes: {
      s1Bytes: Buffer.byteLength(s1Html, 'utf8'),
      s2Bytes: Buffer.byteLength(s2Html, 'utf8'),
      s3CombinedBytes: Buffer.byteLength(s3Html + s3HdrHtml + s3NavHtml + s3MainHtml, 'utf8'),
      s4ABytes: Buffer.byteLength(RECONCILE_DATA.htmlA, 'utf8'),
      s4BBytes: Buffer.byteLength(RECONCILE_DATA.htmlB, 'utf8'),
      s5Bytes: Buffer.byteLength(s5Html, 'utf8'),
      s6Bytes: Buffer.byteLength(s6Html, 'utf8'),
      s7Bytes: Buffer.byteLength(s7Html, 'utf8'),
    },
    close: async () => {
      await Promise.all([srvA.close(), srvB.close()]);
    },
  };
}
