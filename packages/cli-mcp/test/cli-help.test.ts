import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const run = (...args: string[]) => spawnSync(process.execPath, [bin, ...args],
  { encoding: 'utf8', windowsHide: true, timeout: 15000 });

it.each(['setup', 'doctor', 'update'])('shows %s help before running the command', command => {
  const result = run(command, '--help');
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('Uso: browsen ' + command);
  expect(result.stderr).toBe('');
});

it('explains every command, and answers --help instead of running it', () => {
  const all = run('help');
  expect(all.status).toBe(0);
  for (const command of ['registro', 'bench', 'run', 'exec', 'panic', 'daemon', 'mcp']) {
    expect(all.stdout).toMatch(new RegExp(`^  ${command} +\\S`, 'm'));
    expect(run(command, '--help')).toMatchObject({ status: 0, stderr: '', stdout: expect.stringContaining('Ejemplo: browsen ' + command) });
  }
  expect(run('init', '--help')).toMatchObject({ status: 0, stdout: expect.stringContaining('Uso: browsen init') });
}, 60_000);

it('keeps invalid doctor arguments machine-readable', () => {
  const result = run('doctor', 'invalid', '--json');
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
  expect(result.stderr).toBe('');
});
