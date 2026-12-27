import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { TOKEN_FIXTURE_ORACLES, startTokenFixtureServer } from './token-fixtures.mjs';
import { compareTokenReports, estimateTextTokens, measureMcpCall } from './token-metrics.mjs';

const NO_BROWSER_ARG_TOOLS = new Set(['browsen_query', 'browsen_page_cursor', 'browsen_reconcile_preview']);

function parseArgs(argv) {
  const args = { browser: 'chrome', offline: false, json: false, out: '', baseline: '' };
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (cur === '--browser' && argv[i + 1]) args.browser = argv[++i];
    else if (cur === '--offline') args.offline = true;
    else if (cur === '--json') args.json = true;
    else if (cur === '--out' && argv[i + 1]) args.out = argv[++i];
    else if (cur === '--baseline' && argv[i + 1]) args.baseline = argv[++i];
  }
  return args;
}

function writeAtomic(filePath, content) {
  const abs = resolve(filePath);
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  try {
    renameSync(tmp, abs);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* ignore cleanup failure */ }
    throw error;
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertNoForbidden(payload, forbidden, contextLabel) {
  const haystack = typeof payload === 'string' ? payload : JSON.stringify(payload);
  for (const secret of forbidden) {
    assert(!haystack.includes(secret), `${contextLabel}: leaked forbidden secret`);
  }
}

function activeSnapshot(tabs) {
  return tabs.filter(t => t.active).map(t => `${t.windowId}:${t.id}`).sort();
}

function parseReplyData(reply) {
  const result = reply?.result;
  if (result?.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent;
  }
  const textBlock = Array.isArray(result?.content) ? result.content.find(c => c.type === 'text') : undefined;
  if (!textBlock?.text) return result;
  try {
    return JSON.parse(textBlock.text);
  } catch {
    return textBlock.text;
  }
}

async function createMcpClient(mode, browser, requestBridge) {
  const { createMcpServer } = await import('../../packages/cli-mcp/dist/mcp-server.js');
  let nextId = 1;
  const server = createMcpServer(mode, {
    execute: (name, toolArgs, authMode, callerSignal) => {
      const { browser: argBrowser, ...rest } = toolArgs ?? {};
      const selectedBrowser = argBrowser ?? browser;
      const controller = new AbortController();
      const onCallerAbort = () => controller.abort();
      callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), 25_000);
      return requestBridge(
        {
          type: 'cli:tool',
          name,
          arguments: rest,
          mode: authMode,
          ...(selectedBrowser ? { browser: selectedBrowser } : {}),
        },
        controller.signal,
      ).finally(() => {
        clearTimeout(timer);
        callerSignal?.removeEventListener('abort', onCallerAbort);
      });
    },
  });

  const initReply = await server.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: nextId++,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'token-bench', version: '1.0.0' } },
  }));
  assert(initReply && !initReply.error, `MCP initialize failed for ${mode}`);
  const instructions = typeof initReply.result?.instructions === 'string' ? initReply.result.instructions : '';
  const instructionsMetrics = estimateTextTokens(instructions);

  await server.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  }));

  async function listToolsCatalog() {
    const reply = await server.handleLine(JSON.stringify({
      jsonrpc: '2.0',
      id: nextId++,
      method: 'tools/list',
      params: {},
    }));
    assert(reply && !reply.error && Array.isArray(reply.result?.tools), `tools/list failed for ${mode}`);
    const tools = reply.result.tools;
    const raw = JSON.stringify(reply.result);
    const total = estimateTextTokens(raw);
    const perTool = tools.map(tool => {
      const m = estimateTextTokens(JSON.stringify(tool));
      return { name: tool.name, bpeEst: m.bpeEst, naive: m.naive, bytes: m.utf8Bytes };
    }).sort((a, b) => b.bpeEst - a.bpeEst);
    return {
      mode,
      toolCount: tools.length,
      bpeEst: total.bpeEst,
      naive: total.naive,
      utf8Bytes: total.utf8Bytes,
      instructionsBpeEst: instructionsMetrics.bpeEst,
      instructionsNaive: instructionsMetrics.naive,
      instructionsBytes: instructionsMetrics.utf8Bytes,
      bpeEstWithInstructions: total.bpeEst + instructionsMetrics.bpeEst,
      topTools: perTool.slice(0, 6),
    };
  }

  async function call(name, args = {}) {
    const fullArgs = NO_BROWSER_ARG_TOOLS.has(name) || !browser ? { ...args } : { browser, ...args };
    const reply = await server.handleLine(JSON.stringify({
      jsonrpc: '2.0',
      id: nextId++,
      method: 'tools/call',
      params: { name, arguments: fullArgs },
    }));
    assert(reply && !reply.error, `MCP error in ${name}: ${JSON.stringify(reply?.error)}`);
    if (reply.result?.isError) {
      const errText = Array.isArray(reply.result.content) ? reply.result.content.map(c => c.text).join(' ') : '';
      throw new Error(`Tool ${name} returned isError: ${errText}`);
    }
    const metrics = measureMcpCall(name, fullArgs, reply);
    const data = parseReplyData(reply);
    return { data, rawReply: reply, metrics };
  }

  return { listToolsCatalog, call };
}

function summarizeCalls(id, name, durationMs, callRecords, qualityOk, errorMessage) {
  const requestTokens = callRecords.reduce((s, c) => s + c.requestTokens, 0);
  const textTokens = callRecords.reduce((s, c) => s + c.textTokens, 0);
  const imageTokens = callRecords.reduce((s, c) => s + c.imageTokens, 0);
  const responseModelTokens = callRecords.reduce((s, c) => s + c.responseModelTokens, 0);
  const wireTotalTokens = callRecords.reduce((s, c) => s + c.wireTotalTokens, 0);
  const totalTokens = requestTokens + responseModelTokens;
  const totalNaive = callRecords.reduce((s, c) => s + c.requestNaive + c.textNaive + c.imageTokens, 0);
  return {
    id,
    name,
    passed: qualityOk,
    ...(errorMessage ? { error: errorMessage } : {}),
    durationMs: Math.round(durationMs),
    callCount: callRecords.length,
    requestTokens,
    textTokens,
    imageTokens,
    responseModelTokens,
    totalTokens,
    totalNaive,
    wireTotalTokens,
    wireBloatRatio: responseModelTokens > 0 ? +(wireTotalTokens / responseModelTokens).toFixed(2) : 1,
    calls: callRecords,
  };
}

async function runScenario(id, name, fn) {
  const calls = [];
  const start = performance.now();
  try {
    await fn(calls);
    return summarizeCalls(id, name, performance.now() - start, calls, true);
  } catch (error) {
    return summarizeCalls(id, name, performance.now() - start, calls, false, error instanceof Error ? error.message : String(error));
  }
}

async function runLiveScenarios(client, browser) {
  const fixtures = await startTokenFixtureServer();
  const { originA, originB } = fixtures;
  const space = 'bench-tokens';
  const failedChecks = [];
  let focusTheftCount = 0;
  let leftoverTabs = 0;
  const scenarios = [];

  try {
    const beforeReply = await client.call('browsen_tabs');
    const beforeActive = activeSnapshot(beforeReply.data);

    // S1: Long technical article with heavy navigation/cookie/footer noise
    scenarios.push(await runScenario('S1', 'Article read vs chrome/cookie noise', async calls => {
      const open = await client.call('browsen_open', { url: `${originA}/s1-article.html`, space });
      calls.push(open.metrics);
      assert(open.data.active === false, 'S1 stole active tab');

      const read = await client.call('browsen_read', { tabId: open.data.id });
      calls.push(read.metrics);
      const text = String(read.data?.text ?? '');
      for (const fact of TOKEN_FIXTURE_ORACLES.S1.facts) {
        assert(text.includes(fact), `S1 missing fact: ${fact}`);
      }
      assertNoForbidden(read.data, TOKEN_FIXTURE_ORACLES.S1.forbidden, 'S1');
      assert(
        Array.isArray(read.data?.links) && read.data.links.some(l => String(l.href).includes('token=[REDACTED]')),
        'S1 missing redacted token link',
      );
    }));

    // S2: Corporate 12-field form with cookie overlay, validation recovery, and sensitive fields
    scenarios.push(await runScenario('S2', 'Multi-step form + overlay + redaction', async calls => {
      const open = await client.call('browsen_open', { url: `${originA}/s2-form-workflow.html`, space });
      calls.push(open.metrics);
      const tabId = open.data.id;
      assert(open.data.active === false, 'S2 stole active tab');

      const tree = await client.call('browsen_tree', { tabId });
      calls.push(tree.metrics);
      assertNoForbidden(tree.data, TOKEN_FIXTURE_ORACLES.S2.forbidden, 'S2 initial tree');

      const run1 = await client.call('browsen_run', {
        tabId,
        expectedOrigin: originA,
        steps: [
          { do: 'click', find: { role: 'button', name: 'Reject optional cookies' } },
          { do: 'fill', find: { role: 'textbox', name: 'Project name' }, value: 'Q4 Launch' },
          { do: 'select', find: { role: 'combobox', name: 'Department' }, value: 'Operations' },
          { do: 'select', find: { role: 'combobox', name: 'Priority' }, value: 'High' },
          { do: 'fill', find: { role: 'textbox', name: 'Target date' }, value: '2026-12-20' },
          { do: 'fill', find: { role: 'textbox', name: 'Estimated amount' }, value: '4500' },
          { do: 'fill', find: { role: 'textbox', name: 'Cost center' }, value: 'CC-401' },
          { do: 'fill', find: { role: 'textbox', name: 'Approver' }, value: 'M. Lopez' },
          { do: 'fill', find: { role: 'textbox', name: 'Notes' }, value: 'Standard batch run' },
          { do: 'check', find: { role: 'checkbox', name: 'Confirm compliance' }, checked: true },
          { do: 'click', find: { role: 'button', name: 'Submit request' } },
        ],
      });
      calls.push(run1.metrics);
      assert(run1.data.ok === true, 'S2 run1 did not complete');
      assert(String(run1.data.tree?.text ?? '').includes(TOKEN_FIXTURE_ORACLES.S2.validationError), 'S2 missing validation error');
      assertNoForbidden(run1.data, TOKEN_FIXTURE_ORACLES.S2.forbidden, 'S2 run1');

      const run2 = await client.call('browsen_run', {
        tabId,
        expectedOrigin: originA,
        steps: [
          { do: 'fill', find: { role: 'textbox', name: 'Reference code' }, value: 'REF-2026-88' },
          { do: 'click', find: { role: 'button', name: 'Submit request' } },
        ],
      });
      calls.push(run2.metrics);
      assert(run2.data.ok === true, 'S2 run2 did not complete');
      assert(String(run2.data.tree?.text ?? '').includes(TOKEN_FIXTURE_ORACLES.S2.confirmationText), 'S2 missing confirmation');
      assertNoForbidden(run2.data, TOKEN_FIXTURE_ORACLES.S2.forbidden, 'S2 run2');
    }));

    // S3: Multi-frame portal with 4 subframes including a cross-origin iframe
    scenarios.push(await runScenario('S3', 'Multi-frame portal + cross-origin iframe', async calls => {
      const open = await client.call('browsen_open', { url: `${originA}/s3-multiframe-portal.html`, space });
      calls.push(open.metrics);
      const tabId = open.data.id;
      assert(open.data.active === false, 'S3 stole active tab');

      const tree = await client.call('browsen_tree', { tabId });
      calls.push(tree.metrics);
      assert(Number(tree.data.frames) >= 5, `S3 expected >= 5 frames, got ${tree.data.frames}`);
      const treeText = String(tree.data.text ?? '');
      assert(treeText.includes('Filter records') && treeText.includes('Contact name'), 'S3 missing subframe controls');

      const run = await client.call('browsen_run', {
        tabId,
        steps: [
          { do: 'fill', find: { role: 'textbox', name: 'Filter records' }, value: 'Urgent' },
          { do: 'click', find: { role: 'button', name: 'Apply filter' } },
          { do: 'fill', find: { role: 'textbox', name: 'Contact name' }, value: 'Elena' },
          { do: 'fill', find: { role: 'textbox', name: 'Department' }, value: 'Ops' },
          { do: 'click', find: { role: 'button', name: 'Save contact' } },
        ],
      });
      calls.push(run.metrics);
      assert(run.data.ok === true, 'S3 run failed');
      const outText = String(run.data.tree?.text ?? '');
      assert(outText.includes(TOKEN_FIXTURE_ORACLES.S3.filteredSummary), 'S3 missing filtered summary');
      assert(outText.includes(TOKEN_FIXTURE_ORACLES.S3.crossOriginResult), 'S3 missing cross-origin result');
    }));

    // S4: Large tables across two origins, server-side query, and reconciliation
    scenarios.push(await runScenario('S4', 'Large tables query & reconciliation', async calls => {
      const openA = await client.call('browsen_open', { url: `${originA}/s4-reconcile-a.html`, space });
      calls.push(openA.metrics);
      const openB = await client.call('browsen_open', { url: `${originB}/s4-reconcile-b.html`, space });
      calls.push(openB.metrics);
      assert(openA.data.active === false && openB.data.active === false, 'S4 stole active tab');

      const extA = await client.call('browsen_extract_table', { tabId: openA.data.id, index: 0, maxRows: 500 });
      calls.push(extA.metrics);
      const extB = await client.call('browsen_extract_table', { tabId: openB.data.id, index: 0, maxRows: 500 });
      calls.push(extB.metrics);
      assert(extA.data.rowCount === TOKEN_FIXTURE_ORACLES.S4.totalA, `S4 A rowCount=${extA.data.rowCount}`);
      assert(extB.data.rowCount === TOKEN_FIXTURE_ORACLES.S4.totalB, `S4 B rowCount=${extB.data.rowCount}`);

      const qRes = await client.call('browsen_query', { snapshotId: extA.data.snapshotId, field: 'Amount', gt: 1000, limit: 20 });
      calls.push(qRes.metrics);
      assert(qRes.data.matched === TOKEN_FIXTURE_ORACLES.S4.expectedGt1000CountA, `S4 gt 1000 matched=${qRes.data.matched}`);

      const rec = await client.call('browsen_reconcile_preview', {
        left: extA.data.snapshotId,
        right: extB.data.snapshotId,
        keyFields: ['Ref'],
        compareFields: ['Amount'],
      });
      calls.push(rec.metrics);
      assert(rec.data.status === 'differences', `S4 unexpected reconcile status=${rec.data.status}`);
      assert(rec.data.missingInLeft?.length === TOKEN_FIXTURE_ORACLES.S4.expectedMissingInLeft, 'S4 missingInLeft mismatch');
      assert(rec.data.missingInRight?.length === TOKEN_FIXTURE_ORACLES.S4.expectedMissingInRight, 'S4 missingInRight mismatch');
      assert(rec.data.duplicateKeys?.length === TOKEN_FIXTURE_ORACLES.S4.expectedDuplicateKeys, 'S4 duplicateKeys mismatch');
      assert(rec.data.differences?.length === TOKEN_FIXTURE_ORACLES.S4.expectedDifferences, 'S4 differences mismatch');
    }));

    // S5: SPA dashboard with selective filter tree, hydrated state peek, and diagnostics
    scenarios.push(await runScenario('S5', 'SPA dashboard selective peek & diagnostics', async calls => {
      const open = await client.call('browsen_open', { url: `${originA}/s5-spa-dashboard.html`, space });
      calls.push(open.metrics);
      const tabId = open.data.id;
      assert(open.data.active === false, 'S5 stole active tab');

      const filteredTree = await client.call('browsen_tree', { tabId, interactiveOnly: true, filter: 'eu-west' });
      calls.push(filteredTree.metrics);
      const text = String(filteredTree.data.text ?? '');
      assert(text.includes(TOKEN_FIXTURE_ORACLES.S5.filterMatch) && !text.includes('KPI-001'), 'S5 filtered tree mismatch');

      const outline = await client.call('browsen_state_peek', { tabId });
      calls.push(outline.metrics);
      assert(outline.data.available === true, 'S5 state_peek unavailable');

      const peek = await client.call('browsen_state_peek', {
        tabId,
        sources: ['next'],
        fields: ['props.pageProps.workspace.plan', 'props.pageProps.workspace.activeSeats', 'props.pageProps.workspace.region'],
      });
      calls.push(peek.metrics);
      const byPath = new Map((peek.data.fields ?? []).map(f => [f.path.join('.'), f.value]));
      assert(byPath.get('props.pageProps.workspace.plan') === TOKEN_FIXTURE_ORACLES.S5.plan, 'S5 plan mismatch');
      assert(byPath.get('props.pageProps.workspace.activeSeats') === TOKEN_FIXTURE_ORACLES.S5.activeSeats, 'S5 seats mismatch');
      assert(byPath.get('props.pageProps.workspace.region') === TOKEN_FIXTURE_ORACLES.S5.region, 'S5 region mismatch');
      assertNoForbidden(peek.data, TOKEN_FIXTURE_ORACLES.S5.forbidden, 'S5 state_peek');

      const diag = await client.call('browsen_diagnostics', { tabId, listenMs: 250 });
      calls.push(diag.metrics);
      const hasConsole = Array.isArray(diag.data.console) && diag.data.console.some(c => String(c.text).includes(TOKEN_FIXTURE_ORACLES.S5.diagError));
      const hasFailed = Array.isArray(diag.data.failedRequests) && diag.data.failedRequests.some(r => String(r.url).includes('/s5-api-fail'));
      assert(hasConsole || hasFailed, 'S5 diagnostics missed error/failed fetch');
    }));

    // S6: Heavy ~5,000-node DOM catalog + search + click + diff follow-up
    scenarios.push(await runScenario('S6', 'Heavy 5k DOM search & incremental diff', async calls => {
      const open = await client.call('browsen_open', { url: `${originA}/s6-heavy-catalog.html`, space });
      calls.push(open.metrics);
      const tabId = open.data.id;
      assert(open.data.active === false, 'S6 stole active tab');

      const tree = await client.call('browsen_tree', { tabId });
      calls.push(tree.metrics);
      assert(Number(tree.data.frames) >= 3, `S6 expected >= 3 frames, got ${tree.data.frames}`);

      const run = await client.call('browsen_run', {
        tabId,
        expectedOrigin: originA,
        steps: [
          { do: 'fill', find: { role: 'textbox', name: 'Filter catalog' }, value: 'PROD-125' },
          { do: 'click', find: { role: 'button', name: 'Search' } },
          { do: 'click', find: { role: 'button', name: 'Select PROD-125' } },
        ],
      });
      calls.push(run.metrics);
      assert(run.data.ok === true, 'S6 run failed');
      const runText = String(run.data.tree?.text ?? '');
      assert(runText.includes(TOKEN_FIXTURE_ORACLES.S6.selectedText) && runText.includes(TOKEN_FIXTURE_ORACLES.S6.price), 'S6 missing target output');

      const diffTree = await client.call('browsen_tree', { tabId, diff: true });
      calls.push(diffTree.metrics);
      assert(diffTree.data.diff === true, 'S6 expected diff: true');
    }));

    // S7: Visual canvas + annotated masked screenshot
    scenarios.push(await runScenario('S7', 'Visual canvas & masked screenshot', async calls => {
      const open = await client.call('browsen_open', { url: `${originA}/s7-visual-canvas.html`, space });
      calls.push(open.metrics);
      const tabId = open.data.id;
      assert(open.data.active === false, 'S7 stole active tab');

      const tree = await client.call('browsen_tree', { tabId });
      calls.push(tree.metrics);
      assert(tree.data.hasLargeCanvas === true, 'S7 expected hasLargeCanvas: true');
      assertNoForbidden(tree.data, TOKEN_FIXTURE_ORACLES.S7.forbidden, 'S7 tree');

      const shot = await client.call('browsen_screenshot', { tabId, annotate: true, format: 'webp', maskSensitive: true });
      calls.push(shot.metrics);
      assert(shot.metrics.imageTokens > 0, 'S7 missing screenshot image tokens');
      assert(Number(shot.data.maskedCount) >= 3, `S7 expected >= 3 masked controls, got ${shot.data.maskedCount}`);
      assert(Number(shot.data.annotatedCount) >= 1, `S7 expected >= 1 annotated control, got ${shot.data.annotatedCount}`);
      assertNoForbidden(shot.data, TOKEN_FIXTURE_ORACLES.S7.forbidden, 'S7 screenshot metadata');
    }));

    for (const s of scenarios) {
      if (!s.passed) failedChecks.push(`${s.id}: ${s.error}`);
    }

    const afterReply = await client.call('browsen_tabs');
    const afterActive = activeSnapshot(afterReply.data);
    if (JSON.stringify(afterActive) !== JSON.stringify(beforeActive)) {
      focusTheftCount++;
      failedChecks.push('Active browser tab changed during background benchmark');
    }
  } finally {
    await client.call('browsen_space_close', { space }).catch(() => undefined);
    try {
      const checkLeftover = await client.call('browsen_tabs');
      const remaining = (Array.isArray(checkLeftover.data) ? checkLeftover.data : [])
        .filter(t => String(t.url ?? '').includes('127.0.0.1'));
      leftoverTabs = remaining.length;
      if (leftoverTabs > 0) failedChecks.push(`Leftover fixture tabs after space close: ${leftoverTabs}`);
    } catch { /* Ignore cleanup check failure */ }
    await fixtures.close().catch(() => undefined);
  }

  return { browser, scenarios, focusTheftCount, leftoverTabs, failedChecks };
}

function buildReport({ offline, browser, catalogs, live }) {
  const scenarios = live?.scenarios ?? [];
  const totalSuiteTaskTokens = scenarios.reduce((s, sc) => s + sc.totalTokens, 0);
  const totalCalls = scenarios.reduce((s, sc) => s + sc.callCount, 0);
  const totalResponseModelTokens = scenarios.reduce((s, sc) => s + sc.responseModelTokens, 0);
  const totalWireTokens = scenarios.reduce((s, sc) => s + sc.wireTotalTokens, 0);
  const avgTaskTokens = scenarios.length ? Math.round(totalSuiteTaskTokens / scenarios.length) : 0;
  const sortedTask = [...scenarios].map(s => s.totalTokens).sort((a, b) => a - b);
  const medianTaskTokens = sortedTask.length ? sortedTask[Math.floor(sortedTask.length / 2)] : 0;
  const avgPerCallTokens = totalCalls ? Math.round(totalSuiteTaskTokens / totalCalls) : 0;
  const wireBloatRatio = totalResponseModelTokens > 0 ? +(totalWireTokens / totalResponseModelTokens).toFixed(2) : 1;
  const catalogReadTokens = catalogs.strict_read.bpeEst;
  const catalogInteractiveTokens = catalogs.interactive.bpeEst;
  const catalogInstructionsTokens = catalogs.interactive.instructionsBpeEst ?? 0;
  const catalogReadWithInstructionsTokens = catalogReadTokens + (catalogs.strict_read.instructionsBpeEst ?? 0);
  const catalogInteractiveWithInstructionsTokens = catalogInteractiveTokens + catalogInstructionsTokens;
  const coldSessionTokens = catalogInteractiveTokens + avgTaskTokens;
  const warmSession5TasksTokens = catalogInteractiveTokens + avgTaskTokens * 5;
  const totalDurationMs = scenarios.reduce((s, sc) => s + sc.durationMs, 0);

  const failedChecks = [...(live?.failedChecks ?? [])];
  const passedScenarios = scenarios.filter(s => s.passed).length;
  const qualityGate = offline
    ? { passed: catalogs.interactive.toolCount > 0 && catalogs.strict_read.toolCount > 0, passedScenarios: 0, totalScenarios: 0, focusTheftCount: 0, leftoverTabs: 0, failedChecks: [] }
    : {
        passed: failedChecks.length === 0 && passedScenarios === scenarios.length && (live?.focusTheftCount ?? 0) === 0 && (live?.leftoverTabs ?? 0) === 0,
        passedScenarios,
        totalScenarios: scenarios.length,
        focusTheftCount: live?.focusTheftCount ?? 0,
        leftoverTabs: live?.leftoverTabs ?? 0,
        failedChecks,
      };

  return {
    version: 1,
    timestamp: new Date().toISOString(),
    mode: offline ? 'offline' : 'live',
    browser: offline ? null : browser,
    catalogs,
    scenarios,
    headline: {
      catalogReadTokens,
      catalogReadNaive: catalogs.strict_read.naive,
      catalogInteractiveTokens,
      catalogInteractiveNaive: catalogs.interactive.naive,
      catalogInstructionsTokens,
      catalogReadWithInstructionsTokens,
      catalogInteractiveWithInstructionsTokens,
      avgTaskTokens,
      medianTaskTokens,
      totalSuiteTaskTokens,
      avgPerCallTokens,
      wireBloatRatio,
      coldSessionTokens,
      warmSession5TasksTokens,
      warmAvgPerTaskTokens: Math.round(warmSession5TasksTokens / 5),
      totalDurationMs,
    },
    qualityGate,
  };
}

function formatTextReport(report, comparison) {
  const h = report.headline;
  const lines = [];
  lines.push(`=== Browsen Token Benchmark (${report.mode}${report.browser ? ` · ${report.browser}` : ''}) ===`);
  lines.push(`Quality Gate: ${report.qualityGate.passed ? 'PASS' : 'FAIL'} (${report.qualityGate.passedScenarios}/${report.qualityGate.totalScenarios} scenarios, focusTheft=${report.qualityGate.focusTheftCount}, leftoverTabs=${report.qualityGate.leftoverTabs}, duration=${h.totalDurationMs} ms)`);
  if (report.qualityGate.failedChecks.length) {
    lines.push(`Failures: ${report.qualityGate.failedChecks.join(' | ')}`);
  }
  lines.push('');
  lines.push('S0 · Fixed Catalog Overhead (tools/list + initialize.instructions):');
  lines.push(`  strict_read  (${report.catalogs.strict_read.toolCount} tools): ${h.catalogReadTokens} bpeEst (${h.catalogReadNaive} naive, ${report.catalogs.strict_read.utf8Bytes} B) | +inst: ${h.catalogReadWithInstructionsTokens}`);
  lines.push(`  interactive  (${report.catalogs.interactive.toolCount} tools): ${h.catalogInteractiveTokens} bpeEst (${h.catalogInteractiveNaive} naive, ${report.catalogs.interactive.utf8Bytes} B) | +inst: ${h.catalogInteractiveWithInstructionsTokens}`);
  lines.push(`  instructions: ${h.catalogInstructionsTokens} bpeEst (${report.catalogs.interactive.instructionsBytes ?? 0} B)`);
  lines.push(`  Top interactive tools: ${report.catalogs.interactive.topTools.map(t => `${t.name}=${t.bpeEst}`).join(', ')}`);

  if (report.scenarios.length) {
    lines.push('');
    lines.push('Scenarios (S1-S7):');
    lines.push('  ID   Status  Calls   Req   Resp(Text+Img)   Total  WireRatio     ms  Name');
    for (const s of report.scenarios) {
      const respLabel = `${s.responseModelTokens}(${s.textTokens}+${s.imageTokens})`;
      lines.push(
        `  ${s.id.padEnd(4)} ${(s.passed ? 'PASS' : 'FAIL').padEnd(6)} ${String(s.callCount).padStart(5)} ${String(s.requestTokens).padStart(5)} ${respLabel.padStart(16)} ${String(s.totalTokens).padStart(7)} ${String(s.wireBloatRatio).padStart(9)}x ${String(s.durationMs).padStart(6)}  ${s.name}`,
      );
    }
    lines.push('');
    lines.push('Headline Averages:');
    lines.push(`  avgTaskTokens=${h.avgTaskTokens} | medianTaskTokens=${h.medianTaskTokens} | avgPerCallTokens=${h.avgPerCallTokens} | totalSuiteTaskTokens=${h.totalSuiteTaskTokens}`);
    lines.push(`  coldSession(1 task + catalog)=${h.coldSessionTokens} | warmSession(5 tasks + catalog)=${h.warmSession5TasksTokens} (${h.warmAvgPerTaskTokens}/task) | wireBloatRatio=${h.wireBloatRatio}x`);
  }

  if (comparison) {
    lines.push('');
    lines.push(`Baseline Comparison Verdict: ${comparison.verdict}`);
    for (const [key, d] of Object.entries(comparison.headlineDeltas)) {
      const sign = d.delta > 0 ? '+' : '';
      lines.push(`  ${key.padEnd(26)}: ${d.baseline} -> ${d.current} (${sign}${d.delta}, ${sign}${d.deltaPct}%)`);
    }
  }
  return lines.join('\n');
}

export async function runTokenBenchmark(options = {}) {
  const { browser = 'chrome', offline = false, baselinePath = '' } = options;
  const { closeBridge, requestBridge } = await import('../../packages/cli-mcp/dist/bridge.js');

  try {
    const readClient = await createMcpClient('strict_read', browser, requestBridge);
    const interClient = await createMcpClient('interactive', browser, requestBridge);
    const catalogs = {
      strict_read: await readClient.listToolsCatalog(),
      interactive: await interClient.listToolsCatalog(),
    };

    const live = offline ? null : await runLiveScenarios(interClient, browser);
    const report = buildReport({ offline, browser, catalogs, live });

    let comparison = null;
    if (baselinePath) {
      const baseline = JSON.parse(readFileSync(resolve(baselinePath), 'utf8'));
      comparison = compareTokenReports(report, baseline);
    }
    return { report, comparison };
  } finally {
    if (!offline) closeBridge();
  }
}

const isEntry = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntry) {
  const args = parseArgs(process.argv.slice(2));
  const { report, comparison } = await runTokenBenchmark({
    browser: args.browser,
    offline: args.offline,
    baselinePath: args.baseline,
  });
  const outputPayload = comparison ? { ...report, comparison } : report;
  if (args.out) writeAtomic(args.out, JSON.stringify(outputPayload, null, 2));
  if (args.json) {
    console.log(JSON.stringify(outputPayload, null, 2));
  } else {
    console.log(formatTextReport(report, comparison));
  }
  if (!report.qualityGate.passed) process.exit(1);
}
