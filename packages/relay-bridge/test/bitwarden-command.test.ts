import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { bitwardenCommand } from '../src/auth/bitwarden.js';

const made: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it.runIf(process.platform === 'win32')('finds bw.exe first and runs an npm install through Node without a shell', () => {
  const npm = mkdtempSync(join(tmpdir(), 'browsen-bw-npm-'));
  const exe = mkdtempSync(join(tmpdir(), 'browsen-bw-exe-'));
  made.push(npm, exe);
  writeFileSync(join(npm, 'bw.cmd'), '@echo off');
  const script = join(npm, 'node_modules', '@bitwarden', 'cli', 'build', 'bw.js');
  mkdirSync(join(script, '..'), { recursive: true });
  writeFileSync(script, '');
  vi.stubEnv('PATH', `"${npm}"`);
  expect(bitwardenCommand()).toEqual({ file: process.execPath, prefix: [script] });
  writeFileSync(join(exe, 'bw.exe'), '');
  vi.stubEnv('PATH', `${exe};${npm}`);
  expect(bitwardenCommand()).toEqual({ file: join(exe, 'bw.exe'), prefix: [] });
  vi.stubEnv('PATH', 'relative\dir');
  expect(bitwardenCommand()).toBeUndefined();
});
