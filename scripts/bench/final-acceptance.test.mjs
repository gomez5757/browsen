import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { zip } from '../release/zip.mjs';
import { inspectRuntime, toolNames, validateAcceptanceReport } from './final-acceptance.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');

function fixture(editManifest = () => {}) {
  const chrome = { 'manifest.json': '{}', 'mv3/service-worker.js': 'worker' };
  const firefox = { 'manifest.json': '{}', 'popup.js': 'popup' };
  const stores = {};
  const host = 'node_modules/@browsen/native-host';
  const files = new Map([
    'cli/dist/bin.js', 'cli/dist/daemon.js', `${host}/dist/index.js`, `${host}/dist/host-main.js`,
    ...(process.platform === 'win32' ? ['browsen.cmd', 'node.exe', `${host}/bridge.exe`] : ['browsen', 'node']),
  ].map(name => [name, Buffer.from(name)]));
  for (const [browser, extension, store] of [
    ['chrome', chrome, 'browsen-chrome-mv3.zip'], ['firefox', firefox, 'browsen-firefox-amo.xpi'],
  ]) {
    const contents = Object.entries(extension).map(([name, value]) => [name, Buffer.from(value)]);
    stores[store] = { sha256: sha256(zip(new Map(contents))),
      entries: Object.fromEntries(contents.map(([name, value]) => [name, sha256(value)])) };
    for (const [name, value] of contents) files.set(`extensions/${browser}/${name}`, value);
  }
  const manifest = { format: 1, version: '0.15.0', platform: process.platform, arch: process.arch,
    entries: [...files].map(([path, value]) => ({ path, size: value.length, sha256: sha256(value) })) };
  editManifest(manifest);
  files.set('manifest.json', Buffer.from(JSON.stringify(manifest)));
  return { archive: zip(files), stores };
}

async function candidate({ archive, stores } = fixture()) {
  const runtime = await inspectRuntime(archive, stores);
  const gitSha = 'a'.repeat(40);
  const validated = { verified: true, runtime, serviceWorker: structuredClone(runtime.serviceWorker), releases: {
    ...Object.fromEntries(Object.entries(stores).map(([name, file]) => [name, file.sha256])),
    'SHA256SUMS.txt': 'b'.repeat(64), 'browsen-amo-source.zip': 'c'.repeat(64),
  } };
  const browsers = ['chrome', 'brave'];
  const sample = { cli: 'kit', hash: runtime.sha256, results: browsers.map(browser => ({ browser,
    setup: { preview: 'preview', first: 'changed', second: 'unchanged', loadRequired: true },
  })) };
  return {
    gitSha, finalGitSha: gitSha, platform: process.platform, nodeVersion: process.version,
    validated, artifacts: structuredClone(validated),
    catalog: { names: toolNames, profiles: Object.fromEntries(Object.entries(toolNames)
      .map(([profile, names]) => [profile, { tokens: 1000, toolCount: names.length, duplicateCount: 0 }])) },
    parallelRead: { passed: true, results: [{ fieldsEqual: true }] },
    runtimeMatrix: { summary: { failures: 0, count: 1 } },
    evidence: { gitSha, serviceWorkerSha256: validated.serviceWorker.sha256,
      installMatrix: { passed: true, platform: process.platform, browsers, runs: 2,
        samples: [sample, structuredClone(sample)], hashCheckBlockedTampered: true, setupIdempotent: true },
      observerTrace: ['heartbeat', 'heartbeat', 'heartbeat', 'stopped']
        .map((kind, i) => ({ kind, seq: i + 1, hwnd: 1 })),
      effects: [{ effectId: 'effect', receiptId: 'receipt', receiptConsistent: true }],
    },
  };
}

test('accepts a separate runtime ZIP with the same extensions as the stores', async () => {
  assert.deepEqual(validateAcceptanceReport(await candidate()), { passed: true, reasons: [] });
});

test('rejects a corrupt archive or an inconsistent manifest even with a fresh ZIP checksum', async () => {
  const { archive, stores } = fixture();
  await assert.rejects(inspectRuntime(archive.subarray(0, -1), stores));
  const corrupt = fixture(manifest => { manifest.entries[0].sha256 = 'f'.repeat(64); });
  await assert.rejects(inspectRuntime(corrupt.archive, stores), /entry digest mismatch/i);
});

test('rejects changes to files other than the Chrome service worker', async () => {
  const input = fixture();
  input.stores['browsen-firefox-amo.xpi'].entries['popup.js'] = sha256('mismatched');
  const verdict = validateAcceptanceReport(await candidate(input));
  assert.equal(verdict.passed, false);
  assert.match(verdict.reasons.join('\n'), /mismatched frozen runtime/);
});

test('rejects a store digest, workspace CLI, incomplete sample, and changes between snapshots', async () => {
  for (const mutate of [
    input => { input.evidence.installMatrix.samples[0].hash = input.artifacts.releases['browsen-chrome-mv3.zip']; },
    input => { input.evidence.installMatrix.samples[0].cli = 'workspace'; },
    input => { input.evidence.installMatrix.samples[0].results.pop(); },
    input => { input.artifacts.runtime.bytes++; },
    input => {
      for (const snapshot of [input.artifacts, input.validated]) {
        snapshot.releases['browsen-chrome-mv3.zip'] = snapshot.runtime.sha256;
      }
    },
  ]) {
    const input = await candidate();
    mutate(input);
    assert.equal(validateAcceptanceReport(input).passed, false);
  }
});
