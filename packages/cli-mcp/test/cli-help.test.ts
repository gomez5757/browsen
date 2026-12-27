import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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

it.each([['sites', ['list', 'allow', 'block', 'remove', 'check', 'clear']], ['permisos', ['subir', 'ask_all']], ['panic', ['--status', '--reset', '--clear']],
  ['bitwarden', ['olvidar']], ['run', ['--interactive']], ['exec', ['--interactive', '--browser=']], ['bench', ['--svg']]] as const)('lists the options of %s in both forms of help', (command, words) => {
  const [topic, flag] = [run('help', command), run(command, '--help')];
  expect(topic).toMatchObject({ status: 0, stderr: '' });
  expect(flag.stdout).toBe(topic.stdout);
  for (const word of words) expect(topic.stdout).toContain(word);
});

it.each(['version', '--version', '-v'])('says the installed version with %s', flag => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  expect(run(flag)).toMatchObject({ status: 0, stdout: version + '\n', stderr: '' });
});

it.each([['stauts', 'status'], ['STATUS', 'status'], ['ayuda', 'help'], ['sitess', 'sites'], ['--versio', 'version']])('suggests the closest command to %s', (typed, meant) => {
  expect(run(typed)).toMatchObject({ status: 1, stderr: expect.stringContaining(`¿Querías decir «browsen ${meant}»?`) });
});

it('suggests nothing for an unrelated word, also inside help', () => {
  expect(run('zanahoria').stderr).not.toContain('Querías');
  expect(run('help', 'stauts').stderr).toContain('«browsen status»');
});

it('keeps invalid doctor arguments machine-readable', () => {
  const result = run('doctor', 'invalid', '--json');
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' });
  expect(result.stderr).toBe('');
});
