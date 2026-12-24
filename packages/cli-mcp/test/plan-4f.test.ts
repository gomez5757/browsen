import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));

test('CI runs the same pinned release checks on all three platforms', () => {
  const yaml = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')
    .replace(/ +#.*$/gm, '').replaceAll('\r', '');
  expect(yaml).toMatch(/^permissions:\n  contents: read\n(?:\n)*jobs:/m);
  const runners = yaml.match(/^        os: \[([^\]]+)\]$/m)?.[1]?.split(/,\s*/);
  expect(runners?.sort()).toEqual(['macos-latest', 'ubuntu-latest', 'windows-latest']);
  expect(yaml).toMatch(/^    runs-on: \$\{\{ matrix\.os \}\}$/m);
  expect(yaml).toContain("node-version: '24.14.1'");
  const actions = [...yaml.matchAll(/^\s*(?:- )?uses: (.+)$/gm)].map(match => match[1]);
  expect(actions.length).toBeGreaterThanOrEqual(2);
  for (const action of actions) expect(action).toMatch(/^[\w./-]+@[0-9a-f]{40}$/i);
  const commands = [...yaml.matchAll(/^      - run: (.+)$/gm)].map(match => match[1]);
  expect(commands).toEqual([
    'npm ci --ignore-scripts --no-audit --no-fund',
    'npm run build', 'npm run typecheck', 'npm test',
    'npm run package:stores',
    expect.stringContaining("renameSync('dist/releases', 'dist/releases-first')"),
    'npm run package:stores',
    'node scripts/release/verify-repro.mjs --dir-a dist/releases-first --dir-b dist/releases',
    'node scripts/release/audit-stores.mjs --require-archives',
    'node scripts/bench/install-matrix.mjs --json',
  ]);
});

test('isolated install rejects a bad digest and repeats setup for Chrome and Brave', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'browsen-4f-'));
  try {
    const report = JSON.parse(execFileSync(process.execPath,
      [join(root, 'scripts/bench/install-matrix.mjs'), '--json'], {
        cwd, encoding: 'utf8', windowsHide: true, timeout: 170_000,
        env: { ...process.env, TMP: cwd, TEMP: cwd, TMPDIR: cwd },
      }));
    expect(report).toMatchObject({
      platform: process.platform, browsers: ['chrome', 'brave'], passed: true,
      hashCheckBlockedTampered: true, setupIdempotent: true, runs: 1,
    });
    expect(report.samples).toHaveLength(1);
    expect(report.samples[0].hash).toMatch(/^[a-f0-9]{64}$/);
    expect(report.samples[0].results).toMatchObject(['chrome', 'brave'].map(browser => ({
      browser,
      setup: { preview: 'preview', first: 'changed', second: 'unchanged', loadRequired: true },
      doctor: { browser, ok: false, code: 'HOST_MISSING' },
      status: expect.stringContaining('No authenticated local bridge'),
    })));
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}, 180_000);
