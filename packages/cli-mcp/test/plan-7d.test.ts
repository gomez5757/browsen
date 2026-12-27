import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const script = new URL('scripts/bench/final-acceptance.mjs', new URL('../../../', import.meta.url));
const { evaluateCandidate, validateAcceptanceReport, toolNames } = await import(script.href);

function candidate() {
  const gitSha = 'a'.repeat(40);
  const serviceWorker = { bytes: 195000, sha256: 'b'.repeat(64) };
  const hash = 'c'.repeat(64);
  const validated = { verified: true, serviceWorker,
    runtime: { verified: true, sha256: hash, bytes: 42, serviceWorker,
      extensionMatches: { chrome: true, firefox: true } },
    releases: { 'SHA256SUMS.txt': 'd'.repeat(64), 'browsen-chrome-mv3.zip': '1'.repeat(64),
      'browsen-firefox-amo.xpi': '2'.repeat(64), 'browsen-amo-source.zip': '3'.repeat(64) } };
  return {
    gitSha, finalGitSha: gitSha, platform: 'win32', nodeVersion: 'v22.0.0',
    validated, artifacts: structuredClone(validated),
    catalog: { names: structuredClone(toolNames), profiles: {
      interactive: { tokens: 7500, toolCount: 31, duplicateCount: 0 },
      strict_read: { tokens: 3200, toolCount: 17, duplicateCount: 0 },
    } },
    parallelRead: { passed: true, results: [{ fieldsEqual: true }] },
    runtimeMatrix: { summary: { failures: 0, count: 5 } },
    evidence: {
      gitSha, serviceWorkerSha256: serviceWorker.sha256,
      installMatrix: { passed: true, platform: 'win32', runs: 1, browsers: ['chrome', 'brave'],
        samples: [{ hash, cli: 'kit', results: ['chrome', 'brave'].map(browser => ({ browser,
          setup: { preview: 'preview', first: 'changed', second: 'unchanged', loadRequired: true },
        })) }],
        hashCheckBlockedTampered: true, setupIdempotent: true },
      observerTrace: ['heartbeat', 'heartbeat', 'heartbeat', 'stopped']
        .map((kind, i) => ({ kind, seq: i + 1, hwnd: 1 })),
      effects: [{ effectId: 'pay', receiptId: 'one', receiptConsistent: true }],
    },
  };
}

function reject(input: unknown, reason: RegExp) {
  expect(validateAcceptanceReport(input)).toMatchObject({
    passed: false, reasons: expect.arrayContaining([expect.stringMatching(reason)]),
  });
}

it('accepts a frozen candidate at the inclusive limits', () => {
  expect(evaluateCandidate(candidate())).toMatchObject({ passed: true, reasons: [] });
});

it('rechecks release hashes even if a saved verdict says passed', () => {
  const report = evaluateCandidate(candidate());
  report.artifacts.releases['browsen-chrome-mv3.zip'] = 'f'.repeat(64);
  reject(report, /hash.*changed/);
});

it('rejects a gap in observer events', () => {
  const input = candidate();
  input.evidence.observerTrace.splice(1, 1);
  reject(input, /OBSERVER_EVENT_LOST/);
});

it('rejects a focus jump even after restoration', () => {
  const input = candidate();
  input.evidence.observerTrace[1] = { kind: 'foreground_change', hwnd: 2, seq: 2 };
  reject(input, /focus_jump_and_restore/);
});

it('rejects a synthetic marker in nested output without echoing it', () => {
  const marker = 's2-pass-secret-99';
  const report = evaluateCandidate({ ...candidate(), output: [{ stderr: 'log ' + marker }] });
  expect(report).toMatchObject({ passed: false, secretDetected: true });
  expect(JSON.stringify(report)).not.toContain(marker);
});

it('rejects duplicate effects even with different receipts', () => {
  const input = candidate();
  input.evidence.effects.push({ effectId: 'pay', receiptId: 'two', receiptConsistent: true });
  reject(input, /duplicate effect/);
});

it('rejects an inconsistent receipt', () => {
  const input = candidate();
  input.evidence.effects[0]!.receiptConsistent = false;
  reject(input, /inconsistent receipt/);
});

it('enforces both worker ceilings, token limits and tool identity', () => {
  const input = candidate();
  input.artifacts.serviceWorker.bytes = 195001;
  reject(input, /195000/);
  input.artifacts.serviceWorker.bytes = 220001;
  reject(input, /220000/);
  input.catalog.profiles.strict_read.tokens++;
  reject(input, /strict_read token/);
  input.catalog.names.interactive[0] = 'new_tool';
  reject(input, /inventory/);
});

it('runs the real JSON CLI without changing Git status or ignored frozen files', () => {
  const hasGit = existsSync(join(root, '.git'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  function snapshot() {
    const dir = join(root, 'dist/releases');
    const paths = existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter(file => file.isFile()).map(file => join(file.parentPath, file.name)) : [];
    paths.push(join(root, 'packages/browser-extension/dist/chrome/mv3/service-worker.js'));
    return [hasGit ? git('status', '--porcelain') : null, ...paths.sort().map(path =>
      [path, existsSync(path) && createHash('sha256').update(readFileSync(path)).digest('hex')])];
  }
  const before = snapshot();
  const result = spawnSync(process.execPath, [fileURLToPath(script), '--json'],
    { cwd: root, windowsHide: true, encoding: 'utf8', timeout: 120000 });
  expect(snapshot()).toEqual(before);
  expect(result.error).toBeUndefined();
  const report = JSON.parse(result.stdout);
  expect(result.status).toBe(1);
  if (hasGit) {
    expect(report).toMatchObject({ gitSha: git('rev-parse', 'HEAD'), platform: process.platform,
      nodeVersion: process.version, passed: false, reasons: expect.arrayContaining([expect.stringMatching(/--evidence/)]) });
    expect(validateAcceptanceReport(report).reasons).toEqual(report.reasons);
  } else {
    // Cloud/export copies omit .git; still verify the CLI fails closed without touching frozen artifacts.
    expect(report).toMatchObject({ passed: false, reasons: expect.arrayContaining([expect.stringMatching(/Cannot collect acceptance evidence|--evidence/)]) });
  }
}, 130000);
