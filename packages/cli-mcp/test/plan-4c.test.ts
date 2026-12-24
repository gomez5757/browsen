import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const release = '../../../scripts/release/';
const { audit, auditArchives } = await import(release + 'audit-stores.mjs');
const { zip } = await import(release + 'zip.mjs');
const worker = 'mv3/service-worker.js';
const archive = 'browsen-chrome-mv3.zip';
function build(bytes: number, char = 'a') {
  return new Map([
    ['manifest.json', Buffer.from(JSON.stringify({ background: { service_worker: worker } }))],
    [worker, Buffer.from('//é'.padEnd(bytes - 1, char))],
  ]);
}

type Row = [string, string, string, string];
it.each([
  [195_000, 'ok', 'PASS'],
  [200_000, 'warning', 'PASS'],
  [220_000, 'warning', 'PASS'],
  [220_001, 'blocked', 'FAIL'],
] as const)('measures %i uncompressed UTF-8 bytes', async (size, state, status) => {
  const rows: Row[] = await audit('chrome', 'fixture', async () => build(size));
  const result = rows.find(row => row[2] === 'Chrome worker size');
  expect(result?.[1]).toBe(status);
  expect(result?.[3]).toContain(`${size} bytes (${worker}) ${state}`);
});

it('rejects a ZIP worker differing from dist even at identical length', async () => {
  for (const char of ['a', 'b']) {
    const rows: Row[] = await auditArchives({
      loadWorker: async () => build(300).get(worker),
      load: async (name: string) => {
        if (name === archive) return zip(build(300, char));
        throw Object.assign(new Error(name), { code: 'ENOENT' });
      },
    });
    expect(rows.find(row => row[2] === 'Chrome worker matches dist')?.[1]).toBe(char === 'a' ? 'PASS' : 'FAIL');
  }
});

it('compares real ZIP entries across builds and checks missing and stale sums', () => {
  const dir = mkdtempSync(join(root, '.release-audit-test-'));
  const a = join(dir, 'a');
  const b = join(dir, 'b');
  function pack(path: string, char: string) {
    const bytes = zip(build(300, char));
    writeFileSync(join(path, archive), bytes);
    writeFileSync(join(path, 'SHA256SUMS.txt'), createHash('sha256').update(bytes).digest('hex') + '  ' + archive + '\n');
  }
  function verify(expected: number) {
    const result = spawnSync(process.execPath, ['scripts/release/verify-repro.mjs', '--json', '--dir-a', a, '--dir-b', b],
      { cwd: root, encoding: 'utf8' });
    expect(result.status, result.stderr + result.stdout).toBe(expected);
    return JSON.parse(result.stdout);
  }
  try {
    mkdirSync(a);
    mkdirSync(b);
    pack(a, 'a');
    pack(b, 'a');
    expect(verify(0).ok).toBe(true);
    pack(b, 'b');
    expect(verify(1).differences).toContain(`${archive}!/${worker}`);
    writeFileSync(join(b, archive), zip(build(300)));
    expect(verify(1).error).toMatch(/mismatch/);
    rmSync(join(b, archive));
    expect(verify(1).error).toMatch(/Missing file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
