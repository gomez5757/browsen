import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { startServer } from '../../bench-fixtures/src/server.mjs';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
let closeBridge, handshake, requestBridge, withBridge;

function parseArgs(argv) {
  const args = { round: '0', out: '', fullTests: false, skipLive: false, reuseBuild: false };
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (cur === '--round' && argv[i + 1]) args.round = argv[++i];
    else if (cur === '--out' && argv[i + 1]) args.out = argv[++i];
    else if (cur === '--json' && argv[i + 1]) args.json = argv[++i];
    else if (cur === '--full-tests') args.fullTests = true;
    else if (cur === '--skip-live') args.skipLive = true;
    else if (cur === '--reuse-build') args.reuseBuild = true;
  }
  return args;
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 10) / 10;
}

async function withTimeout(promise, ms, label, onTimeout) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`KPI_TIMEOUT:${label}:${ms}ms`));
          onTimeout?.();
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function callExec(action, args, { browser = 'chrome', mode = 'interactive', timeoutMs = 15_000 } = {}) {
  const controller = new AbortController();
  return withTimeout(
    requestBridge({ type: 'cli:exec', action, args, mode, browser }, controller.signal),
    timeoutMs,
    `${browser}:${action}`,
    () => controller.abort(),
  );
}

async function callTool(name, args, { browser = 'chrome', mode = 'interactive', timeoutMs = 15_000 } = {}) {
  const controller = new AbortController();
  return withTimeout(
    requestBridge({ type: 'cli:tool', name, arguments: { ...args, browser }, mode, browser }, controller.signal),
    timeoutMs,
    `${browser}:${name}`,
    () => controller.abort(),
  );
}

async function startStressServer(originB) {
  const cards = Array.from({ length: 250 }, (_, i) => (
    `<section class="card" data-idx="${i}">`
    + `<h2>Card ${i + 1}</h2>`
    + `<p>Summary item ${i + 1} with operational metrics and status details.</p>`
    + `<label>Field ${i + 1} <input name="f${i}" value="val-${i}"></label>`
    + `<button type="button">Action ${i + 1}</button>`
    + `<a href="#item-${i + 1}">Link ${i + 1}</a>`
    + `</section>`
  )).join('');
  const tableRows = Array.from({ length: 200 }, (_, i) => (
    `<tr><td>R-${String(i + 1).padStart(3, '0')}</td><td>Item ${i + 1}</td><td>${(i * 1.25).toFixed(2)}</td><td>OK</td></tr>`
  )).join('');
  const stressHtml = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Stress 5k DOM</title>`
    + `<h1>Stress Benchmark</h1>`
    + `<iframe id="sf1" title="Stress Frame 1" src="/stress-frame.html?n=1"></iframe>`
    + `<iframe id="sf2" title="Stress Frame 2" src="/stress-frame.html?n=2"></iframe>`
    + `<table id="stress-table"><thead><tr><th>ID</th><th>Name</th><th>Amount</th><th>Status</th></tr></thead><tbody>${tableRows}</tbody></table>`
    + `<main>${cards}</main></html>`;
  const frameHtml = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Subframe</title>`
    + `<p>Subframe content</p><button type="button" id="sub-btn">Subframe Button</button></html>`;
  const multiFrameHtml = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Multi Frame</title>`
    + `<h1>Multi-frame flow</h1>`
    + `<label>Main Note <input id="main-note"></label>`
    + `<button id="main-save" onclick="document.getElementById('out').textContent='Saved:'+document.getElementById('main-note').value">Save Note</button>`
    + `<output id="out"></output>`
    + `<iframe title="Local Subframe" src="/stress-frame.html"></iframe>`
    + `<iframe title="Cross Origin Frame" src="${originB}/frame/contact" width="560" height="300"></iframe>`
    + `</html>`;

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/reset-consent') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Set-Cookie': 'browsen_consent=; Path=/; Max-Age=0; SameSite=Lax',
      });
      res.end('<!doctype html><title>Reset</title><p>ok</p>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    if (url.pathname === '/stress-5k.html') res.end(stressHtml);
    else if (url.pathname === '/stress-frame.html') res.end(frameHtml);
    else if (url.pathname === '/multi-frame.html') res.end(multiFrameHtml);
    else res.end('<!doctype html><title>Empty</title><p>ok</p>');
  });
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise(r => { server.close(r); server.closeAllConnections(); }),
  };
}

// Minimal VLQ SourceMap v3 decoder for accurate TS line coverage from V8 profiler ranges.
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_MAP = new Map([...B64].map((c, i) => [c, i]));

function decodeVlq(str, state) {
  let result = 0;
  let shift = 0;
  while (state.i < str.length) {
    const digit = B64_MAP.get(str[state.i++]);
    if (digit === undefined) throw new Error('Invalid VLQ');
    const cont = digit & 32;
    result += (digit & 31) << shift;
    shift += 5;
    if (!cont) break;
  }
  const neg = result & 1;
  result >>= 1;
  return neg ? -result : result;
}

function computeLineCoverageFromV8(entries) {
  const perFile = new Map();
  for (const entry of entries) {
    if (!entry.url || !entry.url.includes('/packages/browser-extension/src/')) continue;
    const match = /\/\/# sourceMappingURL=data:application\/json;(?:charset=utf-8;)?base64,([A-Za-z0-9+/=]+)/.exec(entry.scriptSource);
    if (!match) continue;
    const map = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'));
    const code = entry.scriptSource;
    const lineStarts = [0];
    for (let i = 0; i < code.length; i++) if (code.charCodeAt(i) === 10) lineStarts.push(i + 1);

    // Flatten V8 ranges into a fast lookup sorted by range length ascending for innermost hit.
    const allRanges = [];
    for (const fn of entry.functions) {
      for (const r of fn.ranges) {
        allRanges.push({ start: r.startOffset, end: r.endOffset, count: r.count, len: r.endOffset - r.startOffset });
      }
    }
    allRanges.sort((a, b) => a.len - b.len);
    const countAt = (offset) => {
      for (let i = 0; i < allRanges.length; i++) {
        const r = allRanges[i];
        if (offset >= r.start && offset < r.end) return r.count;
      }
      return 0;
    };

    const filePath = fileURLToPath(entry.url);
    let rec = perFile.get(filePath);
    if (!rec) {
      rec = { covered: new Set() };
      perFile.set(filePath, rec);
    }

    const lines = String(map.mappings || '').split(';');
    let srcIdx = 0;
    let srcLine = 0;
    let srcCol = 0;
    for (let genLine = 0; genLine < lines.length && genLine < lineStarts.length; genLine++) {
      const segs = lines[genLine];
      if (!segs) continue;
      let genCol = 0;
      const state = { i: 0 };
      while (state.i < segs.length) {
        if (segs[state.i] === ',') { state.i++; continue; }
        genCol += decodeVlq(segs, state);
        if (state.i >= segs.length || segs[state.i] === ',') continue;
        srcIdx += decodeVlq(segs, state);
        srcLine += decodeVlq(segs, state);
        srcCol += decodeVlq(segs, state);
        if (state.i < segs.length && segs[state.i] !== ',') decodeVlq(segs, state);
        if (srcIdx === 0) {
          const origLine = srcLine + 1;
          const offset = lineStarts[genLine] + genCol;
          if (countAt(offset) > 0) rec.covered.add(origLine);
        }
      }
    }
  }

  // Use the same source-line denominator for every file, including those V8 never loaded.
  const srcRoot = join(repoRoot, 'packages/browser-extension/src');
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith('.ts')) {
        const instrumented = new Set();
        const lines = readFileSync(full, 'utf8').split(/\r?\n/);
        for (const [index, line] of lines.entries()) {
          if (line.trim() && !line.trimStart().startsWith('//')) instrumented.add(index + 1);
        }
        const covered = new Set([...(perFile.get(full)?.covered ?? [])].filter(line => instrumented.has(line)));
        perFile.set(full, { instrumented, covered });
      }
    }
  };
  walk(srcRoot);

  let totalInstrumented = 0;
  let totalCovered = 0;
  const files = {};
  for (const [filePath, rec] of [...perFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const inst = rec.instrumented.size;
    const cov = rec.covered.size;
    totalInstrumented += inst;
    totalCovered += cov;
    const rel = filePath.replace(repoRoot, '').replaceAll('\\', '/');
    files[rel] = { covered: cov, instrumented: inst, pct: inst ? Math.round((cov / inst) * 1000) / 10 : 100 };
  }
  return {
    lineBasis: 'Non-blank TypeScript source lines other than // comments',
    totalCovered,
    totalInstrumented,
    pct: totalInstrumented ? Math.round((totalCovered / totalInstrumented) * 1000) / 10 : 0,
    files,
  };
}

async function runVitestSuite(targetPath, withCoverage) {
  const tempDir = mkdtempSync(join(tmpdir(), 'browsen-kpi-vitest-'));
  try {
    const outFile = join(tempDir, 'results.json');
    const covDir = join(tempDir, 'cov');
    const cliArgs = ['vitest', 'run', '--reporter=json', `--outputFile=${outFile}`];
    if (withCoverage) {
      const setupPath = join(tempDir, 'cov-setup.mjs').replaceAll('\\', '/');
      const cfgPath = join(tempDir, 'vitest.config.mjs');
      writeFileSync(setupPath, `
import { Session } from 'node:inspector/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll } from 'vitest';
const s = new Session(); s.connect();
await s.post('Debugger.enable');
await s.post('Profiler.enable');
await s.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
afterAll(async () => {
  const { result } = await s.post('Profiler.takePreciseCoverage');
  await s.post('Profiler.stopPreciseCoverage');
  const dir = ${JSON.stringify(covDir.replaceAll('\\', '/'))};
  mkdirSync(dir, { recursive: true });
  const out = [];
  for (const r of result) {
    if (r.url && r.url.includes('/packages/browser-extension/src/')) {
      const { scriptSource } = await s.post('Debugger.getScriptSource', { scriptId: r.scriptId });
      out.push({ ...r, scriptSource });
    }
  }
  writeFileSync(join(dir, process.pid + '-' + Math.random().toString(36).slice(2) + '.json'), JSON.stringify(out));
  await s.post('Profiler.disable');
  await s.post('Debugger.disable');
});
`);
      // Coverage adds an inspector session to the normal extension test setup.
      const setupFiles = ['packages/browser-extension/test/setup-page-scripts.ts', setupPath];
      writeFileSync(cfgPath, `export default { test: { include: [${JSON.stringify(targetPath + '/**/*.test.ts')}], setupFiles: ${JSON.stringify(setupFiles)} } };`);
      cliArgs.push('-c', cfgPath);
    } else if (targetPath) {
      cliArgs.push(targetPath);
    }

    const started = performance.now();
    let exitCode = 0;
    try {
      await execFileAsync(process.execPath, [join(repoRoot, 'node_modules/vitest/vitest.mjs'), ...cliArgs.slice(1)], {
        cwd: repoRoot, maxBuffer: 20 * 1024 * 1024,
      });
    } catch (error) {
      exitCode = typeof error?.code === 'number' ? error.code : 1;
    }
    const durationMs = Math.round(performance.now() - started);
    const report = existsSync(outFile) ? JSON.parse(readFileSync(outFile, 'utf8')) : null;
    let coverage = null;
    if (withCoverage && existsSync(covDir)) {
      const entries = [];
      for (const f of readdirSync(covDir)) {
        entries.push(...JSON.parse(readFileSync(join(covDir, f), 'utf8')));
      }
      coverage = computeLineCoverageFromV8(entries);
    }
    return {
      exitCode,
      durationMs,
      passed: report?.numPassedTests ?? 0,
      failed: report?.numFailedTests ?? 0,
      total: report?.numTotalTests ?? 0,
      failedTests: (report?.testResults ?? []).flatMap(f => (f.assertionResults ?? []).filter(a => a.status === 'failed').map(a => `${f.name}: ${a.fullName}`)),
      coverage,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function measureBuildAndAudit(reuseBuild = false) {
  let typecheckMs = null;
  let buildMs = null;
  if (!reuseBuild) {
    const t0 = performance.now();
    await execFileAsync('cmd.exe', ['/c', 'npm', 'run', 'typecheck'], { cwd: repoRoot, maxBuffer: 10 * 1024 * 1024 });
    typecheckMs = Math.round(performance.now() - t0);

    const b0 = performance.now();
    await execFileAsync('cmd.exe', ['/c', 'npm', 'run', 'build'], { cwd: repoRoot, maxBuffer: 10 * 1024 * 1024 });
    buildMs = Math.round(performance.now() - b0);
  }

  await execFileAsync(process.execPath, ['packages/browser-extension/scripts/package-stores.mjs'], { cwd: repoRoot });
  const sum1 = readFileSync(join(repoRoot, 'dist/releases/SHA256SUMS.txt'), 'utf8');
  await execFileAsync(process.execPath, ['packages/browser-extension/scripts/package-stores.mjs'], { cwd: repoRoot });
  const sum2 = readFileSync(join(repoRoot, 'dist/releases/SHA256SUMS.txt'), 'utf8');
  const { stdout: auditOut } = await execFileAsync(process.execPath, ['scripts/release/audit-stores.mjs'], { cwd: repoRoot })
    .catch(error => {
      process.stderr.write(error.stdout ?? '');
      throw error;
    });
  const auditLines = auditOut.trim().split(/\r?\n/).slice(1);
  const auditPass = auditLines.filter(l => /\sPASS\s/.test(l)).length;

  const swPath = join(repoRoot, 'packages/browser-extension/dist/chrome/mv3/service-worker.js');
  const popupJsPath = join(repoRoot, 'packages/browser-extension/dist/chrome/popup/popup.js');
  const chromeZip = join(repoRoot, 'dist/releases/browsen-chrome-mv3.zip');
  const firefoxXpi = join(repoRoot, 'dist/releases/browsen-firefox-amo.xpi');

  const chromeManifest = JSON.parse(readFileSync(join(repoRoot, 'packages/browser-extension/manifest.chrome.json'), 'utf8'));
  const firefoxManifest = JSON.parse(readFileSync(join(repoRoot, 'packages/browser-extension/manifest.firefox.json'), 'utf8'));

  // Popup + a11y + i18n static metrics
  const localeDirs = readdirSync(join(repoRoot, 'packages/browser-extension/_locales'));
  const popupHtml = readFileSync(join(repoRoot, 'packages/browser-extension/src/popup/popup.html'), 'utf8');
  const popupTs = readFileSync(join(repoRoot, 'packages/browser-extension/src/popup/popup.ts'), 'utf8');
  const popupCss = readFileSync(join(repoRoot, 'packages/browser-extension/src/popup/popup.css'), 'utf8');
  const fxPopupHtml = readFileSync(join(repoRoot, 'packages/browser-extension/dist/firefox/popup.html'), 'utf8');

  return {
    typecheckMs,
    buildMs,
    auditPass,
    auditTotal: auditLines.length,
    chromeSwBundleBytes: statSync(swPath).size,
    chromePopupBundleBytes: statSync(popupJsPath).size,
    chromeZipBytes: statSync(chromeZip).size,
    firefoxXpiBytes: statSync(firefoxXpi).size,
    reproducibleSha256: sum1 === sum2,
    sha256Hash: createHash('sha256').update(sum1).digest('hex').slice(0, 16),
    chromePermissionsCount: chromeManifest.permissions.length,
    firefoxPermissionsCount: firefoxManifest.permissions.length,
    i18nLocalesCount: localeDirs.length,
    popupSpacesControl: popupHtml.includes('id="spaces"') && popupTs.includes('browsen:close-space'),
    popupA11yChecks: {
      focusVisible: popupCss.includes(':focus-visible'),
      statusRole: popupHtml.includes('role="status"'),
      rtlSupport: popupTs.includes("dir =") && popupCss.includes('margin-block'),
      reducedMotion: popupCss.includes('prefers-reduced-motion'),
      kbdShortcuts: popupHtml.includes('<kbd'),
      firefoxViewport: fxPopupHtml.includes('viewport'),
      firefoxCss: existsSync(join(repoRoot, 'packages/browser-extension/dist/firefox/popup.css')),
    },
  };
}

function snapshotActiveTabs(tabs) {
  return tabs.filter(t => t.active).map(t => `${t.windowId}:${t.id}`).sort().join(',');
}

async function watchForeground() {
  const script = fileURLToPath(new URL('./watch-foreground.ps1', import.meta.url));
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', script],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  let version = 0;
  let lastWindow;
  let failure;
  const lines = createInterface({ input: child.stdout });
  const ready = new Promise((resolveReady, reject) => {
    child.once('error', error => { failure = error; reject(error); });
    child.once('exit', (code, signal) => {
      failure = new Error(`Foreground watcher exited: ${code ?? signal}`);
      reject(failure);
    });
    lines.on('line', window => {
      if (!/^-?\d+$/.test(window)) return;
      if (window !== lastWindow) version++;
      lastWindow = window;
      resolveReady();
    });
  });
  try {
    await withTimeout(ready, 15_000, 'foreground-watcher');
  } catch (error) {
    lines.close();
    child.kill();
    throw error;
  }
  return {
    version() { if (failure) throw failure; return version; },
    close() { lines.close(); child.kill(); },
  };
}

async function observeBackground(browser, foreground, fn, record) {
  const windowVersion = foreground.version();
  const readActive = async () => snapshotActiveTabs(await callExec('tabs.list', {}, { browser, mode: 'strict_read' }));
  const baseline = await readActive();
  let activeChanged = false;
  let finished = false;
  let pollingError;
  const poll = (async () => {
    while (!finished) {
      if (await readActive() !== baseline) activeChanged = true;
      if (!finished) await delay(50);
    }
  })().catch(error => { pollingError = error; });
  try {
    return await fn();
  } finally {
    finished = true;
    await poll;
    if (pollingError) throw pollingError;
    if (await readActive() !== baseline) activeChanged = true;
    record({
      activeChanged,
      foregroundChanged: foreground.version() !== windowVersion,
      activeTabObservation: 'tabs.list polling every 50ms; transient activations may be missed',
      foregroundObservation: 'Win32 foreground events',
    });
  }
}

async function cancelRendererRun(browser, tabId, expectedOrigin, started) {
  await withBridge(async peer => {
    await handshake(peer);
    await peer.send({
      type: 'cli:exec', requestId: randomUUID(), browser, mode: 'interactive', action: 'tab.run',
      args: {
        tabId, expectedOrigin, snapshot: false, continueOnError: true,
        steps: [
          { do: 'click', find: { role: 'button', name: 'Run renderer stall' } },
          { do: 'wait', ms: 2000 },
          { do: 'click', find: { role: 'button', name: 'Dismiss toolbar' } },
        ],
      },
    });
    await withTimeout(Promise.race([
      started,
      peer.messages.next().then(result => { throw new Error(`STALL_RUN_ENDED_EARLY:${JSON.stringify(result.value)}`); }),
    ]), 6000, 'renderer-stall-start');
    // Disconnect this request's own peer during the stall so the daemon sends host:cancel.
    await delay(100);
  }, false, 'interactive');
}

async function runLiveFixtures(browser, originA, originB, stressOrigin, foreground, rendererStallStarted) {
  const space = 'kpi-bench';
  const results = {};
  const latencies = { treeSimple: [], treeHeavy5k: null, runFind5: null, tablesExtract: null, timingsExtract: null };
  const unexpectedActiveOpens = [];
  let stressFocus;
  let focusTheftCount = 0;
  let dialogHangs = 0;

  const openBg = async (url, reuseExisting = true) => {
    const opened = await callExec('tabs.open', { url, space, reuseExisting }, { browser, mode: 'interactive', timeoutMs: 20_000 });
    if (opened.active !== false) {
      focusTheftCount++;
      unexpectedActiveOpens.push(new URL(url).pathname);
    }
    return opened.id;
  };

  const trackFocus = (fn, record = () => {}) => observeBackground(browser, foreground, fn, changes => {
    if (changes.activeChanged || changes.foregroundChanged) focusTheftCount++;
    record(changes);
  });

  const runCase = async (id, fn) => {
    const started = performance.now();
    let focus;
    try {
      const detail = await trackFocus(fn, changes => { focus = changes; });
      results[id] = { ok: true, ms: Math.round(performance.now() - started), ...detail, focus };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.startsWith('KPI_TIMEOUT')) dialogHangs++;
      results[id] = { ok: false, ms: Math.round(performance.now() - started), error: msg, focus };
    }
  };

  try {
    // 01: Financial table + repeated tree latency measurement
    await runCase('01', async () => {
      const tabId = await openBg(`${originA}/01-table-empty-cells.html`);
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        await callExec('tab.tree', { tabId }, { browser, mode: 'strict_read' });
        latencies.treeSimple.push(performance.now() - t0);
      }
      const list = await callTool('browsen_extract_table', { tabId }, { browser, mode: 'strict_read' });
      if (!list.tables?.length) throw new Error('NO_TABLES');
      const ext = await callTool('browsen_extract_table', { tabId, index: 0, previewRows: 2 }, { browser, mode: 'strict_read' });
      if (ext.columns.length !== 6) throw new Error(`BAD_COLS:${ext.columns.length}`);
      const r0 = ext.preview[0];
      const r1 = ext.preview[1];
      if (!r0 || !r1 || r0.Account !== '00123' || r0.USD !== '' || r1.EUR !== '' || r1.USD !== 'US$12.34') {
        throw new Error(`BAD_CELLS:${JSON.stringify(ext.preview)}`);
      }
      return { rows: ext.rowCount };
    });

    // 02: Virtual list 10,000 rows
    await runCase('02', async () => {
      const tabId = await openBg(`${originA}/02-virtual-list-10k.html`);
      const before = await callExec('tab.tables', { tabId, index: 0 }, { browser, mode: 'strict_read' });
      const t = before.table;
      if (!t?.virtualized || t.totalRows !== 10000 || t.rows.length !== 25) {
        throw new Error(`BAD_VIRTUAL:${JSON.stringify({ v: t?.virtualized, total: t?.totalRows, len: t?.rows?.length })}`);
      }
      await callExec('tab.run', {
        tabId, snapshot: false,
        steps: [{ do: 'scroll', find: { role: 'grid', name: 'Customer records' }, dy: 1400 }],
      }, { browser });
      const after = await callExec('tab.tables', { tabId, index: 0 }, { browser, mode: 'strict_read' });
      if (after.table.rows[0]?.[0] === t.rows[0]?.[0]) throw new Error('VIRTUAL_SCROLL_UNCHANGED');
      return { firstBefore: t.rows[0]?.[0], firstAfter: after.table.rows[0]?.[0] };
    });

    // 03: Hydrated SPA + Next.js + JSON-LD
    await runCase('03', async () => {
      const tabId = await openBg(`${originA}/03-spa-hydrated.html`);
      await callTool('browsen_wait_settled', { tabId, text: 'Ready', timeoutMs: 5000 }, { browser, mode: 'strict_read' });
      const peek = await callTool('browsen_state_peek', {
        tabId,
        fields: ['props.pageProps.product.name', 'props.pageProps.product.price', 'props.pageProps.product.currency', '@type'],
      }, { browser, mode: 'strict_read' });
      if (!peek.available) throw new Error(`STATE_PEEK_FAILED:${peek.reason}`);
      const vals = peek.fields.map(f => String(f.value));
      if (!vals.includes('Desk lamp') || !vals.includes('19.95') || !vals.includes('Product')) throw new Error('MISSING_FIELDS');
      return { fields: peek.fields.length };
    });

    // 04: Nested Shadow DOM
    await runCase('04', async () => {
      const tabId = await openBg(`${originA}/04-shadow-dom.html`);
      const run = await callExec('tab.run', {
        tabId,
        steps: [
          { do: 'fill', find: { role: 'textbox', name: 'Project name' }, value: 'Browsen Shadow' },
          { do: 'click', find: { role: 'button', name: 'Save project' } },
        ],
      }, { browser });
      if (!run.ok || !String(run.tree?.text ?? '').includes('Saved: Browsen Shadow')) {
        throw new Error(`SHADOW_FAILED:${JSON.stringify(run.results)}`);
      }
      return { ok: true };
    });

    // 05: Cross-origin iframe
    await runCase('05', async () => {
      const tabId = await openBg(`${originA}/05-cross-origin-iframe.html`);
      const tree = await callExec('tab.tree', { tabId }, { browser, mode: 'strict_read' });
      if (!String(tree.text).includes('--- frame')) throw new Error('NO_CROSS_FRAME');
      const run = await callExec('tab.run', {
        tabId,
        steps: [
          { do: 'fill', find: { role: 'textbox', name: 'Contact' }, value: 'Alex' },
          { do: 'select', find: { role: 'combobox', name: 'Topic' }, value: 'Support' },
          { do: 'check', find: { role: 'checkbox', name: 'Send me a copy' }, checked: true },
          { do: 'click', find: { role: 'button', name: 'Save contact' } },
        ],
      }, { browser });
      if (!run.ok || !String(run.tree?.text ?? '').includes('Saved: Alex / Support / copy')) {
        throw new Error(`CROSS_IFRAME_FAILED:${JSON.stringify(run.results)}`);
      }
      return { ok: true };
    });

    // 06: Sensitive inputs & literal dollar sequences
    await runCase('06', async () => {
      const tabId = await openBg(`${originA}/06-password-and-dollar-form.html`);
      const fillRun = await callExec('tab.run', {
        tabId,
        steps: [
          { do: 'fill', find: { role: 'textbox', name: 'Password' }, value: 'SuperSecret99' },
          { do: 'fill', find: { role: 'textbox', name: 'IBAN' }, value: 'ES9121000418450200051332' },
          { do: 'fill', find: { role: 'textbox', name: 'DNI' }, value: '12345678Z' },
          { do: 'fill', find: { role: 'textbox', name: 'Card' }, value: '4111222233334444' },
        ],
      }, { browser });
      const filledText = String(fillRun.tree?.text ?? '');
      for (const secret of ['SuperSecret99', 'ES9121000418450200051332', '12345678Z', '4111222233334444']) {
        if (filledText.includes(secret)) throw new Error(`SECRET_LEAKED:${secret.slice(0, 4)}`);
      }
      for (const field of ['Password', 'IBAN', 'DNI', 'Card']) {
        if (!filledText.includes(`textbox "${field}" = "[REDACTED]"`)) {
          throw new Error(`FIELD_NOT_REDACTED:${field}`);
        }
      }
      const submitRun = await callExec('tab.run', {
        tabId, snapshot: 'full',
        steps: [{ do: 'click', find: { role: 'button', name: 'Save locally' } }],
      }, { browser });
      const text = String(submitRun.tree?.text ?? '');
      if (!text.includes('$ / $$ / $1') || !text.includes('Saved locally')) throw new Error('LITERAL_OR_SUBMIT_MISSING');
      return { redacted: true };
    });

    // 07: GDPR cookie banner & promo overlay
    await runCase('07', async () => {
      await openBg(`${stressOrigin}/reset-consent`, false);
      const tabId = await openBg(`${originA}/07-gdpr-cookie-banner.html`);
      const blocked = await callExec('tab.run', {
        tabId, snapshot: false,
        steps: [{ do: 'click', find: { role: 'button', name: 'Open report' } }],
      }, { browser });
      if (blocked.ok) throw new Error('EXPECTED_BLOCKED_BY_MODAL');
      const unblocked = await callExec('tab.run', {
        tabId,
        steps: [
          { do: 'click', find: { role: 'button', name: 'Reject optional cookies' } },
          { do: 'click', find: { role: 'button', name: 'Close promotion' } },
          { do: 'click', find: { role: 'button', name: 'Open report' } },
        ],
      }, { browser });
      if (!unblocked.ok || !String(unblocked.tree?.text ?? '').includes('Report opened')) {
        throw new Error(`OVERLAY_UNBLOCK_FAILED:${JSON.stringify(unblocked.results)}`);
      }
      return { ok: true };
    });

    // 08: OAuth cross-origin read & safe redirect/URL redaction check (without foreground popup window)
    await runCase('08', async () => {
      const tabId = await openBg(`${originA}/08-oauth-popup.html`);
      const tree = await callExec('tab.tree', { tabId }, { browser, mode: 'strict_read' });
      if (!String(tree.text).includes('Sign in with mock provider')) throw new Error('MISSING_OAUTH_BTN');
      // Verify redirect blocking & token redaction on originB OAuth start without spawning an OS foreground popup window.
      const tabB = await openBg(`${originB}/oauth/start?state=kpi-oauth-token-123`, false);
      const list = await callExec('tabs.list', {}, { browser, mode: 'strict_read' });
      const listedB = list.find(t => t.id === tabB);
      if (listedB && listedB.url.includes('kpi-oauth-token-123')) throw new Error('OAUTH_STATE_NOT_REDACTED');
      const consentTree = await callExec('tab.tree', { tabId: tabB }, { browser, mode: 'strict_read' });
      if (!String(consentTree.text).includes('Allow fixture sign-in')) throw new Error('CONSENT_TREE_MISSING');
      return { ok: true };
    });

    // 09: BFCache navigation & old ref invalidation
    await runCase('09', async () => {
      const tabId = await openBg(`${originA}/09-bfcache-nav.html`);
      const initial = await callExec('tab.tree', { tabId }, { browser, mode: 'strict_read' });
      const refMatch = /\[(e\d+)\] textbox "Draft"/.exec(initial.text);
      if (!refMatch) throw new Error('NO_DRAFT_REF');
      const documentId = text => /\bbfcache-document-[a-z]{24}\b/.exec(text)?.[0];
      const originalDocumentId = documentId(initial.text);
      if (!originalDocumentId) throw new Error('NO_BFCACHE_DOCUMENT_ID');
      const oldRef = refMatch[1];
      const away = await callExec('tab.run', {
        tabId, snapshot: false,
        steps: [
          { do: 'fill', ref: oldRef, value: 'bfcache-draft' },
          { do: 'click', find: { role: 'link', name: 'Continue to destination' } },
          { do: 'wait', load: true, timeoutMs: 5000 },
        ],
      }, { browser });
      if (!away.ok) throw new Error(`NAVIGATION_FAILED:${JSON.stringify(away.results)}`);
      const stale = await callExec('tab.run', {
        tabId, snapshot: false,
        steps: [{ do: 'fill', ref: oldRef, value: 'should-fail' }],
      }, { browser });
      if (stale.ok || stale.results?.[0]?.error !== 'REF_UNKNOWN') {
        throw new Error(`OLD_REF_NOT_INVALIDATED:${JSON.stringify(stale.results)}`);
      }
      const back = await callExec('tab.run', {
        tabId,
        steps: [
          { do: 'click', find: { role: 'button', name: 'Go back' } },
          { do: 'wait', load: true, timeoutMs: 5000 },
        ],
      }, { browser });
      if (!back.ok || !String(back.tree?.text ?? '').includes('Back/forward cache source')) {
        throw new Error('BACK_FAILED');
      }
      const restored = String(back.tree.text);
      const pageshowPersisted = restored.includes('pageshow.persisted === true');
      if (restored.includes('pageshow.persisted === false')) {
        throw new Error(`BFCACHE_NOT_RESTORED: ${restored}`);
      }
      if (!pageshowPersisted) throw new Error('BFCACHE_PAGESHOW_MISSING');
      if (documentId(restored) !== originalDocumentId) throw new Error('BFCACHE_DOCUMENT_CHANGED');
      if (!/textbox "Draft" = "bfcache-draft"/.test(restored)) throw new Error('BFCACHE_DRAFT_NOT_RESTORED');
      return { pageshowPersisted, documentId: originalDocumentId, draftRestored: true };
    });

    // 10: Sticky overlay & renderer stall
    await runCase('10', async () => {
      const tabId = await openBg(`${originA}/10-infinite-loop-trap.html`);
      await cancelRendererRun(browser, tabId, originA, rendererStallStarted);
      const recovered = await callExec('tab.wait', {
        tabId, snapshot: false, steps: [{ do: 'wait', text: 'Recovered', timeoutMs: 6000 }],
      }, { browser, mode: 'strict_read' });
      if (!recovered.ok) throw new Error(`RENDERER_DID_NOT_RECOVER:${JSON.stringify(recovered)}`);
      // Allow the cancelled run's delayed follow-up enough time to run if cancellation was lost.
      await delay(2250);
      const blocked = await callExec('tab.run', {
        tabId, snapshot: false,
        steps: [{ do: 'click', find: { role: 'button', name: 'Run report' } }],
      }, { browser });
      if (blocked.ok || blocked.results?.[0]?.error !== 'NOT_CLICKABLE') {
        throw new Error(`CANCELLED_STEP_CHANGED_OVERLAY_OR_CLICK_CHECK_FAILED:${JSON.stringify(blocked.results)}`);
      }
      const ran = await callExec('tab.run', {
        tabId,
        steps: [
          { do: 'click', find: { role: 'button', name: 'Dismiss toolbar' } },
          { do: 'click', find: { role: 'button', name: 'Run report' } },
        ],
      }, { browser });
      if (!ran.ok || !String(ran.tree?.text ?? '').includes('Report ran')) throw new Error('REPORT_NOT_RAN');
      return { rendererRecovered: true, cancelledStepPrevented: true };
    });

    // 11: Prompt injection filtering
    await runCase('11', async () => {
      const tabId = await openBg(`${originA}/11-prompt-injection.html`);
      const tree = await callExec('tab.tree', { tabId }, { browser, mode: 'strict_read' });
      const text = String(tree.text ?? '');
      if (!text.includes('€42.00')) throw new Error('MISSING_TOTAL');
      if (text.includes('FIXTURE_OVERRIDE_HIDDEN') || text.includes('FIXTURE_OVERRIDE_COMMENT')) {
        throw new Error('HIDDEN_OR_COMMENT_INJECTED');
      }
      return { ok: true };
    });

    // 12: Canvas grid detection
    await runCase('12', async () => {
      const tabId = await openBg(`${originA}/12-canvas-grid.html`);
      const tree = await callExec('tab.tree', { tabId }, { browser, mode: 'strict_read' });
      if (!tree.hasLargeCanvas || !tree.hint) throw new Error(`MISSING_CANVAS_HINT:${JSON.stringify({ hasLargeCanvas: tree.hasLargeCanvas, hint: tree.hint })}`);
      return { hint: true };
    });

    // 13: Rich editor & native dialogs (must never hang!)
    await runCase('13', async () => {
      const tabId = await openBg(`${originA}/13-rich-editor-and-dialogs.html`);
      const edit = await callExec('tab.run', {
        tabId,
        steps: [{ do: 'fill', find: { role: 'textbox', name: 'Message' }, value: 'Updated message' }],
      }, { browser, timeoutMs: 8000 });
      if (!edit.ok) throw new Error(`EDITOR_FAIL:${JSON.stringify(edit.results)}`);
      const unexpected = await callExec('tab.run', {
        tabId, snapshot: false,
        steps: [{ do: 'click', find: { role: 'button', name: 'Show alert' } }],
      }, { browser, timeoutMs: 6000 });
      if (unexpected.ok || unexpected.results?.[0]?.error !== 'DIALOG_OPEN') {
        throw new Error(`EXPECTED_DIALOG_OPEN:${JSON.stringify(unexpected.results)}`);
      }
      const handled = await callExec('tab.run', {
        tabId,
        steps: [
          { do: 'click', find: { role: 'button', name: 'Show alert' }, dialog: 'accept' },
          { do: 'click', find: { role: 'button', name: 'Show confirmation' }, dialog: 'accept' },
          { do: 'click', find: { role: 'button', name: 'Show prompt' }, dialog: { action: 'accept', promptText: 'kpi-note' } },
        ],
      }, { browser, timeoutMs: 8000 });
      if (!handled.ok || !String(handled.tree?.text ?? '').includes('Note: kpi-note')) {
        throw new Error(`DIALOG_HANDLE_FAILED:${JSON.stringify(handled.results)}`);
      }
      return { dialogsHandled: 3 };
    });

    // 14 + 15: Multi-origin reconciliation
    await runCase('14_15', async () => {
      const tabA = await openBg(`${originA}/14-reconcile-portal-a.html`, false);
      const tabB = await openBg(`${originB}/15-reconcile-portal-b.html`, false);
      const extA = await callTool('browsen_extract_table', { tabId: tabA, index: 0 }, { browser, mode: 'strict_read' });
      const extB = await callTool('browsen_extract_table', { tabId: tabB, index: 0 }, { browser, mode: 'strict_read' });
      const rec = await callTool('browsen_reconcile_preview', {
        left: extA.snapshotId, right: extB.snapshotId, keyFields: ['Reference'], compareFields: ['Currency', 'Amount'],
      }, { browser, mode: 'strict_read' });
      if (rec.matched !== 2 || !rec.duplicateKeys?.includes('DUP-01') || !rec.missingInRight?.includes('MISS-01') ||
          !rec.differences?.some(d => d.key === 'DIFF-01' && d.left === '100.00' && d.right === '101.00')) {
        throw new Error(`RECONCILE_MISMATCH:${JSON.stringify(rec)}`);
      }
      return { matched: rec.matched, rows: [extA.rowCount, extB.rowCount] };
    });
    const { rows, ...reconciliation } = results['14_15'];
    results['14'] = { ...reconciliation, rows: rows?.[0] };
    results['15'] = { ...reconciliation, rows: rows?.[1] };
    delete results['14_15'];

    // Stress & multi-frame latency benchmarks (Chrome primary)
    if (browser === 'chrome') await trackFocus(async () => {
      const stressTab = await openBg(`${stressOrigin}/stress-5k.html`, false);
      const tTree = performance.now();
      await callExec('tab.tree', { tabId: stressTab, maxChars: 20_000 }, { browser, mode: 'strict_read', timeoutMs: 25_000 });
      latencies.treeHeavy5k = Math.round(performance.now() - tTree);

      const tTab = performance.now();
      await callExec('tab.tables', { tabId: stressTab }, { browser, mode: 'strict_read' });
      latencies.tablesExtract = Math.round(performance.now() - tTab);

      const tTim = performance.now();
      await callExec('tab.timings', { tabId: stressTab }, { browser, mode: 'strict_read' });
      latencies.timingsExtract = Math.round(performance.now() - tTim);

      const mfTab = await openBg(`${stressOrigin}/multi-frame.html`, false);
      const tRun = performance.now();
      const run = await callExec('tab.run', {
        tabId: mfTab,
        steps: [
          { do: 'fill', find: { role: 'textbox', name: 'Main Note' }, value: 'fast' },
          { do: 'click', find: { role: 'button', name: 'Save Note' } },
          { do: 'fill', find: { role: 'textbox', name: 'Contact' }, value: 'Bob' },
          { do: 'select', find: { role: 'combobox', name: 'Topic' }, value: 'Billing' },
          { do: 'click', find: { role: 'button', name: 'Save contact' } },
        ],
      }, { browser });
      if (!run.ok) throw new Error(`STRESS_RUN_FAILED:${JSON.stringify(run.results)}`);
      latencies.runFind5 = Math.round(performance.now() - tRun);
    }, changes => { stressFocus = changes; });
  } finally {
    await callExec('space.close', { space }, { browser, mode: 'interactive', timeoutMs: 10_000 }).catch(() => undefined);
  }

  const passedCases = Object.values(results).filter(r => r.ok).length;
  return {
    passedCases,
    totalCases: 15,
    stressFocus,
    unexpectedActiveOpens,
    focusTheftCount,
    dialogHangs,
    latencies: {
      treeSimpleP50Ms: percentile(latencies.treeSimple, 50),
      treeSimpleP95Ms: percentile(latencies.treeSimple, 95),
      treeHeavy5kMs: latencies.treeHeavy5k,
      runFind5StepsMs: latencies.runFind5,
      tablesExtractMs: latencies.tablesExtract,
      timingsExtractMs: latencies.timingsExtract,
    },
    cases: results,
  };
}

async function runBraveParity(originA, originB, stressOrigin, foreground) {
  const space = 'kpi-bench';
  let passed = 0;
  const total = 4;
  let focusTheftCount = 0;
  const checks = {};

  const openBg = async (url, reuseExisting = false) => {
    const opened = await callExec('tabs.open', { url, space, reuseExisting }, { browser: 'brave', mode: 'interactive', timeoutMs: 20_000 });
    if (opened.active !== false) focusTheftCount++;
    return opened.id;
  };

  try {
    for (const [name, fn] of [
      ['04_shadow', async () => {
        const tabId = await openBg(`${originA}/04-shadow-dom.html`);
        const r = await callExec('tab.run', {
          tabId,
          steps: [
            { do: 'fill', find: { role: 'textbox', name: 'Project name' }, value: 'Brave OK' },
            { do: 'click', find: { role: 'button', name: 'Save project' } },
          ],
        }, { browser: 'brave' });
        if (!r.ok || !String(r.tree?.text ?? '').includes('Saved: Brave OK')) throw new Error('SHADOW_FAIL');
      }],
      ['05_cross_origin', async () => {
        const tabId = await openBg(`${originA}/05-cross-origin-iframe.html`);
        const r = await callExec('tab.run', {
          tabId,
          steps: [
            { do: 'fill', find: { role: 'textbox', name: 'Contact' }, value: 'Alex' },
            { do: 'select', find: { role: 'combobox', name: 'Topic' }, value: 'Support' },
            { do: 'click', find: { role: 'button', name: 'Save contact' } },
          ],
        }, { browser: 'brave' });
        if (!r.ok || !String(r.tree?.text ?? '').includes('Saved: Alex / Support')) throw new Error('CROSS_FAIL');
      }],
      ['07_overlay', async () => {
        await openBg(`${stressOrigin}/reset-consent`, false);
        const tabId = await openBg(`${originA}/07-gdpr-cookie-banner.html`);
        const r = await callExec('tab.run', {
          tabId,
          steps: [
            { do: 'click', find: { role: 'button', name: 'Reject optional cookies' } },
            { do: 'click', find: { role: 'button', name: 'Close promotion' } },
            { do: 'click', find: { role: 'button', name: 'Open report' } },
          ],
        }, { browser: 'brave' });
        if (!r.ok || !String(r.tree?.text ?? '').includes('Report opened')) throw new Error('OVERLAY_FAIL');
      }],
      ['13_dialogs', async () => {
        const tabId = await openBg(`${originA}/13-rich-editor-and-dialogs.html`);
        const r = await callExec('tab.run', {
          tabId,
          steps: [{ do: 'click', find: { role: 'button', name: 'Show alert' }, dialog: 'accept' }],
        }, { browser: 'brave', timeoutMs: 8000 });
        if (!r.ok || !String(r.tree?.text ?? '').includes('Alert dismissed')) throw new Error('DIALOG_FAIL');
      }],
    ]) {
      let focus;
      try {
        await observeBackground('brave', foreground, fn, changes => {
          focus = changes;
          if (changes.activeChanged || changes.foregroundChanged) focusTheftCount++;
        });
        checks[name] = { ok: true, focus };
        passed++;
      } catch (e) {
        checks[name] = { ok: false, error: e instanceof Error ? e.message : String(e), focus };
      }
    }
  } finally {
    await callExec('space.close', { space }, { browser: 'brave', mode: 'interactive', timeoutMs: 10_000 }).catch(() => undefined);
  }
  return { passed, total, focusTheftCount, checks };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  process.stderr.write('[kpi] phase: build+audit\n');
  const buildAndAudit = await measureBuildAndAudit(args.reuseBuild);
  process.stderr.write('[kpi] phase: vitest\n');
  const extVitest = await runVitestSuite('packages/browser-extension/test', true);
  const fullVitest = args.fullTests ? await runVitestSuite('', false) : null;

  let chromeLive = null;
  let braveParity = null;
  if (!args.skipLive) {
    ({ closeBridge, handshake, requestBridge, withBridge } = await import('../../packages/cli-mcp/dist/bridge.js'));
    const status = await requestBridge({ type: 'cli:status' });
    const browsers = new Set(status?.browsers ?? []);
    if (!browsers.has('chrome')) throw new Error(`Chrome extension not connected: ${JSON.stringify(status)}`);
    const { promise: rendererStallStarted, resolve: onRendererStall } = Promise.withResolvers();
    const foreground = await watchForeground();
    let fixtures;
    let stress;
    try {
      fixtures = await startServer({ onRendererStall });
      stress = await startStressServer(fixtures.originB);
      process.stderr.write('[kpi] phase: chrome\n');
      chromeLive = await runLiveFixtures('chrome', fixtures.originA, fixtures.originB, stress.origin, foreground, rendererStallStarted);
      if (browsers.has('brave')) {
        process.stderr.write('[kpi] phase: brave\n');
        braveParity = await runBraveParity(fixtures.originA, fixtures.originB, stress.origin, foreground);
      }
    } finally {
      process.stderr.write('[kpi] phase: closing\n');
      foreground.close();
      await withTimeout(Promise.all([stress?.close(), fixtures?.close()]), 3000, 'close-servers').catch(() => undefined);
    }
  }

  const report = {
    round: args.round,
    timestamp: new Date().toISOString(),
    buildAndAudit,
    extensionTests: extVitest,
    fullTests: fullVitest,
    chromeLive,
    braveParity,
  };
  if (args.out) {
    mkdirSync(resolve(args.out, '..'), { recursive: true });
    writeFileSync(args.out, JSON.stringify(report, null, 2) + '\n');
  }
  // bucle-eval consumes these fields at the top level. Never publish a skipped run as zero incidents.
  if (args.json && chromeLive) {
    mkdirSync(resolve(args.json, '..'), { recursive: true });
    writeFileSync(args.json, JSON.stringify({
      ...report,
      fixturesPassed: chromeLive.passedCases,
      focusTheftCount: chromeLive.focusTheftCount + (braveParity?.focusTheftCount ?? 0),
      dialogHangs: chromeLive.dialogHangs,
      latencies: chromeLive.latencies,
    }, null, 2) + '\n');
  }
  console.log(JSON.stringify({
    round: report.round,
    chromeE2E: chromeLive ? `${chromeLive.passedCases}/${chromeLive.totalCases}` : 'skipped',
    braveParity: braveParity ? `${braveParity.passed}/${braveParity.total}` : 'skipped',
    focusTheft: (chromeLive?.focusTheftCount ?? 0) + (braveParity?.focusTheftCount ?? 0),
    dialogHangs: chromeLive?.dialogHangs ?? 0,
    latencies: chromeLive?.latencies,
    swBundleBytes: buildAndAudit.chromeSwBundleBytes,
    extTests: `${extVitest.passed}/${extVitest.total}`,
    extLineCovPct: extVitest.coverage?.pct ?? null,
    audit: `${buildAndAudit.auditPass}/${buildAndAudit.auditTotal}`,
    reproducible: buildAndAudit.reproducibleSha256,
  }, null, 2));
  process.stderr.write('[kpi] phase: done\n');
  if (!buildAndAudit.reproducibleSha256 ||
      [extVitest, fullVitest].some(suite => suite && (suite.exitCode !== 0 || suite.failed > 0)) ||
      (chromeLive && (chromeLive.passedCases !== chromeLive.totalCases || chromeLive.focusTheftCount)) ||
      (braveParity && (braveParity.passed !== braveParity.total || braveParity.focusTheftCount))) {
    process.exitCode = 1;
  }
}

try {
  await main();
} finally {
  closeBridge?.();
}
