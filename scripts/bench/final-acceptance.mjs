// node scripts/bench/final-acceptance.mjs --json --evidence frozen.json --runtime runtime.zip
// frozen.json: { gitSha, serviceWorkerSha256, installMatrix, observerTrace,
//   effects: [{ effectId, receiptId, receiptConsistent: true }] }.
// Store archives and the runtime kit are frozen separately. Consume the saved
// install-matrix JSON only, matching every sample against the supplied kit.
import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { evaluateForegroundTrace } from './background-matrix.mjs';
import { budgets, initialize, initialized, listTools } from './catalog-budget.mjs';
import { TOKEN_FIXTURE_ORACLES } from './token-fixtures.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const sha256 = value => createHash('sha256').update(value).digest('hex');
const digest = value => /^[a-f0-9]{64}$/.test(value);
const storeArchives = {
  chrome: 'browsen-chrome-mv3.zip',
  firefox: 'browsen-firefox-amo.xpi',
};
const workerPath = 'mv3/service-worker.js';
const installBrowsers = ['brave', 'chrome'];
const forbidden = Object.values(TOKEN_FIXTURE_ORACLES).flatMap(row => row.forbidden ?? []);
const leaked = text => /synthetic[-_ ]secret|secret[-_ ](?:marker|canary)|browsen[-_ ]secret/i.test(text)
  || forbidden.some(marker => text.includes(marker));

// Frozen tools/list at 27ddfec7. Counts alone would miss a renamed tool.
const read = 'tabs spaces tree read timings accessibility screenshot diagnostics snapshot state_peek extract_table extract_fields query page_cursor reconcile_preview wait_settled network';
const baseline = {
  strict_read: read,
  interactive: read + ' webmcp storage collect open run space_close tab_close act batch_act fetch_in_session handover download_watch upload_local recipe_run',
};
export const toolNames = Object.fromEntries(Object.entries(baseline)
  .map(([key, names]) => [key, names.split(' ').map(name => 'browsen_' + name)]));

export async function inspectRuntime(archive, stores) {
  const { verifyKit } = await import('../../packages/cli-mcp/dist/kit.js');
  const hash = sha256(archive);
  const entries = verifyKit(archive, hash);
  const extensionMatches = {};
  for (const [browser, store] of Object.entries(storeArchives)) {
    const prefix = 'extensions/' + browser + '/';
    const extension = Object.fromEntries([...entries]
      .filter(([name]) => name.startsWith(prefix))
      .map(([name, data]) => [name.slice(prefix.length), sha256(data)]));
    extensionMatches[browser] = isDeepStrictEqual(extension, stores[store]?.entries);
  }
  const worker = entries.get('extensions/chrome/' + workerPath);
  return { verified: true, sha256: hash, bytes: archive.length, extensionMatches,
    serviceWorker: worker && { sha256: sha256(worker), bytes: worker.length } };
}

export function validateAcceptanceReport(report) {
  const { gitSha, platform, nodeVersion, validated, artifacts, catalog, evidence,
    parallelRead, runtimeMatrix } = report;
  const reasons = [];
  if (!/^[a-f0-9]{40}$/.test(gitSha) || !platform || !nodeVersion || report.finalGitSha !== gitSha)
    reasons.push('Missing metadata or Git SHA changed');
  if (report.dirty) reasons.push('Working tree is dirty');
  if (!isDeepStrictEqual(validated, artifacts)) reasons.push('Artifact hash or size changed after validation');
  const files = artifacts?.releases ?? {};
  const payloads = Object.entries(files).filter(([name]) => name !== 'SHA256SUMS.txt');
  if (!validated?.verified || !artifacts?.verified || !digest(files['SHA256SUMS.txt']) ||
      ![...Object.values(storeArchives), 'browsen-amo-source.zip'].every(name => digest(files[name])) ||
      payloads.some(([, hash]) => !digest(hash)))
    reasons.push('Release SHA256SUMS verification failed');
  const worker = artifacts?.serviceWorker;
  if (!digest(worker?.sha256) || !Number.isSafeInteger(worker?.bytes) || worker.bytes <= 0)
    reasons.push('Invalid service-worker.js hash or size');
  else if (worker.bytes > 220000) reasons.push('service-worker.js exceeds hard limit 220000 B');
  else if (worker.bytes > 195000) reasons.push('service-worker.js exceeds 195000 B');
  const runtime = artifacts?.runtime;
  if (runtime?.verified !== true || !digest(runtime.sha256) ||
      !Number.isSafeInteger(runtime.bytes) || runtime.bytes <= 0 ||
      payloads.some(([, hash]) => hash === runtime.sha256) ||
      !Object.keys(storeArchives).every(browser => runtime.extensionMatches?.[browser] === true) ||
      !isDeepStrictEqual(runtime.serviceWorker, worker))
    reasons.push('Missing, invalid or mismatched frozen runtime (--runtime)');

  for (const [profile, expected] of Object.entries(toolNames)) {
    const row = catalog?.profiles?.[profile];
    const names = catalog?.names?.[profile];
    if (!Array.isArray(names) || row?.toolCount !== expected.length || row?.duplicateCount !== 0 ||
        !isDeepStrictEqual([...names].sort(), [...expected].sort()))
      reasons.push(profile + ' tool inventory changed');
    const within = (value, limit) => Number.isSafeInteger(value) && value > 0 && value <= limit;
    if (!within(row?.tokens, budgets[profile].target)) reasons.push(profile + ' token budget failed');
    if (catalog?.compactAvailable && !within(catalog.compact?.[profile]?.tokens, budgets[profile].compact))
      reasons.push(profile + ' compact budget failed');
  }
  if (!parallelRead?.passed || !parallelRead.results?.length ||
      !parallelRead.results.every(row => row.fieldsEqual === true)) reasons.push('parallel-read failed');
  if (!(runtimeMatrix?.summary?.count > 0) || runtimeMatrix.summary.failures !== 0)
    reasons.push('runtime-matrix failed');

  if (evidence?.gitSha !== gitSha || evidence?.serviceWorkerSha256 !== worker?.sha256)
    reasons.push('Missing or mismatched frozen evidence (--evidence)');
  const install = evidence?.installMatrix;
  if (install?.passed !== true || install.platform !== platform || install.hashCheckBlockedTampered !== true ||
      install.setupIdempotent !== true || !Array.isArray(install.samples) || !install.samples.length ||
      install.runs !== install.samples.length || !Array.isArray(install.browsers) ||
      !isDeepStrictEqual([...install.browsers].sort(), installBrowsers) ||
      !install.samples.every(sample => digest(sample?.hash) && sample.hash === runtime?.sha256 &&
        sample.cli === 'kit' && Array.isArray(sample.results) &&
        isDeepStrictEqual(sample.results.map(result => result?.browser).sort(), installBrowsers) &&
        sample.results.every(({ setup }) => setup?.preview === 'preview' && setup.first === 'changed' &&
          setup.second === 'unchanged' && setup.loadRequired === true)))
    reasons.push('install-matrix missing, failed or runtime hash mismatch');
  const trace = evidence?.observerTrace;
  const focus = evaluateForegroundTrace(Array.isArray(trace) ? trace : [], { requireStopped: true });
  if (!focus.passed || focus.reason !== 'stable') reasons.push('Focus: ' + focus.reason);
  const effects = evidence?.effects;
  if (!Array.isArray(effects) || !effects.length || effects.some(effect =>
    !effect?.effectId || !effect.receiptId || effect.receiptConsistent !== true ||
    effect.duplicate || effect.executions > 1) ||
    new Set(effects.map(e => e.effectId)).size !== effects.length ||
    new Set(effects.map(e => e.receiptId)).size !== effects.length)
    reasons.push('Missing or duplicate effect or inconsistent receipt');
  if (report.secretDetected || leaked(JSON.stringify(report))) reasons.push('Synthetic marker leaked');
  return { passed: reasons.length === 0, reasons };
}

export function evaluateCandidate(input) {
  const verdict = validateAcceptanceReport(input);
  if (verdict.reasons.includes('Synthetic marker leaked')) {
    return { secretDetected: true, ...verdict };
  }
  return { ...input, ...verdict };
}

const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args],
  { cwd: root, windowsHide: true, encoding: 'utf8' }).trim();

async function collect(evidencePath, runtimePath) {
  const gitSha = git('rev-parse', 'HEAD');
  const dirty = () => Boolean(git('status', '--porcelain'));
  const initiallyDirty = dirty();
  let secretDetected = false;
  function run(script, ...args) {
    const result = spawnSync(process.execPath, ['scripts/' + script + '.mjs', '--json', ...args],
      { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
    secretDetected ||= leaked(result.stdout ?? '') || leaked(result.stderr ?? '');
    try {
      const row = JSON.parse(result.stdout);
      secretDetected ||= leaked(JSON.stringify(row));
      if (result.status === 0) return row;
      return { error: row.error ?? script + ' failed', exitCode: result.status };
    } catch {
      return { error: result.error?.code ?? 'Invalid JSON from ' + script };
    }
  }
  async function snapshot() {
    const check = run('release/verify-repro', '--dir-a', 'dist/releases');
    const releases = Object.fromEntries(Object.entries(check.files ?? {}).map(([name, file]) => [name, file.sha256]));
    let serviceWorker;
    try {
      const bytes = readFileSync(new URL('../../packages/browser-extension/dist/chrome/mv3/service-worker.js', import.meta.url));
      serviceWorker = { bytes: bytes.length, sha256: sha256(bytes) };
    } catch (error) { serviceWorker = { error: error.code }; }
    let runtime;
    if (runtimePath) {
      try {
        runtime = await inspectRuntime(readFileSync(runtimePath), check.files ?? {});
      } catch (error) {
        runtime = { verified: false, error: error.code ?? error.message };
      }
    }
    return { verified: check.ok === true, releases, serviceWorker, runtime, error: check.error };
  }
  const validated = await snapshot();
  let evidence;
  if (evidencePath) {
    const raw = readFileSync(evidencePath, 'utf8');
    secretDetected ||= leaked(raw);
    evidence = JSON.parse(raw);
  }
  const catalog = run('bench/catalog-budget');
  catalog.names = {};
  if (catalog.profiles) {
    const { createMcpServer } = await import('../../packages/cli-mcp/dist/mcp-server.js');
    for (const profile of Object.keys(toolNames)) {
      const server = createMcpServer(profile, { execute: async () => { throw new Error('Unexpected tool call'); } });
      for (const request of [initialize, initialized, listTools]) {
        const reply = await server.handleLine(JSON.stringify(request));
        secretDetected ||= leaked(JSON.stringify(reply) ?? '');
        if (request === listTools) catalog.names[profile] = reply.result.tools.map(tool => tool.name);
      }
    }
  }
  const parallelRead = run('bench/parallel-read');
  const runtimeMatrix = run('bench/runtime-matrix', '--offline');
  const artifacts = await snapshot();
  return evaluateCandidate({ gitSha, platform: process.platform, nodeVersion: process.version,
    validated, artifacts, evidence, catalog, parallelRead, runtimeMatrix, secretDetected,
    finalGitSha: git('rev-parse', 'HEAD'), dirty: initiallyDirty || dirty() });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: {
      json: { type: 'boolean' }, evidence: { type: 'string' }, runtime: { type: 'string' },
    } });
    const report = await collect(values.evidence, values.runtime);
    console.log(JSON.stringify(report, null, values.json ? 0 : 2));
    if (!report.passed) process.exitCode = 1;
  } catch (error) {
    console.log(JSON.stringify({ passed: false, reasons: ['Cannot collect acceptance evidence'], code: error.code }));
    process.exitCode = 1;
  }
}
