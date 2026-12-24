import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { main, setup } from '../src/setup.js';

const id = 'a'.repeat(32);
let dir: string;
let source: string;
let root: string;
let args: string[];

async function profile(name: string, ids = [id], overrides = {}) {
  const folder = join(root, name);
  await mkdir(folder, { recursive: true });
  const settings = Object.fromEntries(ids.map(key => [key, {
    path: source, state: 1, manifest: { version: '1.0' }, ...overrides,
  }]));
  await writeFile(join(folder, 'Preferences'), JSON.stringify({ extensions: { settings } }));
}

async function snapshot() {
  const names = await readdir(dir, { recursive: true });
  return Promise.all(['', ...names.sort()].map(async name => {
    const file = join(dir, name);
    const info = await stat(file);
    return [name, info.mtimeMs, info.isFile() && await readFile(file, 'utf8')];
  }));
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'browsen-setup-'));
  source = join(dir, 'unpacked');
  root = join(dir, 'profiles');
  await mkdir(source);
  await writeFile(join(source, 'manifest.json'), JSON.stringify({ manifest_version: 3, version: '1.0' }));
  await profile('Default');
  args = ['--source', source, '--state-dir', join(dir, 'state'), '--user-data-dir', root,
    '--client', 'codex', '--config', join(dir, 'config.toml')];
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

it('prints the JSON preview without writing even transient locks', async () => {
  const before = await snapshot();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await main([...args, '--json', '--dry-run']);
  expect(JSON.parse(log.mock.calls[0]?.[0])).toMatchObject({
    dryRun: true, stages: [{ stage: 'source' }, { stage: 'pair', challenge: null }, { stage: 'client', status: 'preview' }],
  });
  expect(await snapshot()).toEqual(before);
});

it('finds an unpacked extension the way Chromium stores it, without state or manifest', async () => {
  await profile('Default', [id], { state: undefined, manifest: undefined, location: 4 });
  expect((await setup(args)).stages[1]).toMatchObject({ profile: 'Default', extensionId: id });
});

it('requires explicit selection for two profiles or multiple IDs', async () => {
  await profile('Profile 2', [id, 'b'.repeat(32)]);
  expect((await setup(args)).stages[1]?.candidates).toHaveLength(2);
  const selected = [...args, '--profile', 'Profile 2'];
  expect((await setup(selected)).stages[1]?.stage).toBe('selection');
  expect((await setup([...selected, '--extension-id', id])).stages[1]).toMatchObject({ profile: 'Profile 2', extensionId: id });
});

it('says in plain words what is wrong with an argument', async () => {
  await expect(main(['--browser', 'safari'])).rejects.toThrow(/^Navegador no válido/);
  await expect(main(['--client', 'foo'])).rejects.toThrow(/^Cliente no válido.*codex/);
  await expect(main(['--source', join(dir, 'nada')])).rejects.toThrow(/^No existe la carpeta de la extensión/);
  await expect(main(['--source', root])).rejects.toThrow(/falta manifest\.json/);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await main(['--source', source, '--user-data-dir', join(root, 'Default'), '--resume', '--dry-run']);
  expect(log.mock.calls.flat().join('\n')).toMatch(/^Simulación[^]*no está cargada la extensión/);
});

it('rejects invalid IDs from the CLI and the profile', async () => {
  await expect(setup([...args, '--extension-id', 'z'.repeat(32)])).rejects.toThrow(/Identificador no válido/);
  await profile('Default', ['bad']);
  await expect(setup(args)).rejects.toThrow(/Invalid extension ID/);
});

it.each([{ state: 0 }, { manifest: { version: '2' } }, { path: 'relative' }])('requires manual load for %j', async override => {
  await profile('Default', [id], override);
  const result = await setup(args);
  expect(result.stages[1]).toMatchObject({ stage: 'load', folder: source });
  expect(result.nextAction).toContain('chrome://extensions');
  expect(result.nextAction).toContain(source);
});

it('binds confirmation to one profile, rejects replay and leaves prepared setups untouched', async () => {
  const selected = [...args, '--profile', 'Default'];
  const challenge = (await setup(selected)).stages[1]?.challenge;
  expect(challenge).toMatch(/^[a-f0-9]{32}$/);
  const code = createHash('sha256').update(challenge + ':' + id).digest('hex').slice(0, 16);
  await profile('Other');
  const confirm = ['--resume', '--code', code];
  await expect(setup([...args, '--profile', 'Other', ...confirm])).rejects.toThrow(/no corresponde a este perfil/);
  expect((await setup([...selected, ...confirm])).nextAction).toBeNull();
  const before = await snapshot();
  await expect(setup([...selected, ...confirm])).rejects.toThrow(/ya se usó/);
  const first = await setup(selected);
  expect(first.stages.slice(1).map(stage => stage.status)).toEqual(['unchanged', 'unchanged']);
  expect(await setup(selected)).toEqual(first);
  expect(await snapshot()).toEqual(before);
});

// Found by the tester on 2026-12-24: without --json it printed raw JSON in English.
it('tells a person what is done and what to do next, with the code to paste', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await main(args);
  const text = log.mock.calls.map(([line]) => line).join('\n');
  expect(text).not.toMatch(/[{}]|null|undefined/);
  expect(text).toMatch(/pega esto:\n {2}\S{16,}\nDespués repite la orden con --resume --code/);
  expect(text).toContain('Listo: configuración del asistente en');
});
