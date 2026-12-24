import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { configureClient } from '../src/init.js';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'browsen-init-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it('previews the exact entry and restores the original bytes without duplicating a backup', async () => {
  const file = join(dir, 'mcp.json');
  const original = '{"mcpServers":{"other":{"command":"existing"}}}\r\n';
  await writeFile(file, original);
  const print = vi.fn<(line: string) => void>();
  const options = { client: 'cursor' as const, file, print };
  expect(await configureClient({ ...options, dryRun: true })).toBe('preview');
  expect(await readdir(dir)).toEqual(['mcp.json']);
  expect(await readFile(file, 'utf8')).toBe(original);
  expect(await configureClient(options)).toBe('changed');
  const installed = await readFile(file, 'utf8');
  const entry = JSON.parse(installed).mcpServers.browsen;
  expect(isAbsolute(entry.command)).toBe(true);
  expect(isAbsolute(entry.args[0])).toBe(true);
  expect(entry).toEqual({ command: process.execPath, args: [fileURLToPath(new URL('../src/bin.js', import.meta.url)), 'mcp'] });
  expect(JSON.parse(print.mock.calls[0]?.[0] ?? '')).toEqual([{
    op: 'add', path: '/mcpServers/browsen', value: JSON.parse(installed).mcpServers.browsen,
  }]);
  expect(JSON.parse(installed).mcpServers.other.command).toBe('existing');
  expect(await configureClient(options)).toBe('unchanged');
  expect(await readFile(file, 'utf8')).toBe(installed);
  expect((await readdir(dir)).filter(name => name.includes('browsen-backup'))).toHaveLength(1);
  expect(await configureClient({ ...options, undo: true })).toBe('changed');
  expect(await readFile(file, 'utf8')).toBe(original);
  expect(await configureClient({ ...options, undo: true })).toBe('unchanged');
});

it('removes the generated file when undoing an installation into a missing config', async () => {
  const options = { client: 'opencode' as const, file: join(dir, 'opencode.json'), print: vi.fn() };
  expect(await configureClient(options)).toBe('changed');
  expect(await configureClient({ ...options, undo: true })).toBe('changed');
  expect(await readdir(dir)).toEqual([]);
});

it('restores Codex TOML without interpreting existing entries as JSON', async () => {
  const file = join(dir, 'config.toml');
  const original = '# Keep this comment\r\n[mcp_servers.other]\r\ncommand = "existing"\r\n';
  const options = { client: 'codex' as const, file, print: vi.fn() };
  await writeFile(file, original);
  expect(await configureClient(options)).toBe('changed');
  expect(await readFile(file, 'utf8')).toContain('[mcp_servers.browsen]\r\n');
  expect(await configureClient(options)).toBe('unchanged');
  expect(await configureClient({ ...options, undo: true })).toBe('changed');
  expect(await readFile(file, 'utf8')).toBe(original);
});

it('keeps post-install edits when undo detects a conflict', async () => {
  const file = join(dir, 'mcp.json');
  const options = { client: 'cursor' as const, file, print: vi.fn() };
  await configureClient(options);
  await writeFile(file, '{"custom":true}');
  await expect(configureClient({ ...options, undo: true })).rejects.toThrow(/changed since/);
  expect(await readFile(file, 'utf8')).toBe('{"custom":true}');
});

it.each([
  '"mcp_servers" = {}', "'mcp_servers' = {}", 'mcp_servers = {}',
  '[mcp_servers.browsen]', '["mcp_servers"."browsen"]',
  'mcp_servers.browsen = {}', '["mcp_servers"."brow\\u0073en"]',
  '["mcp\\u005Fservers"."br\\u006Fws\\u0065n"]',
  '["mcp_servers"."br\\U0000006fws\\U00000065n"]',
  '[mcp_servers]\nbrowsen = {}', '[mcp_servers]\n"bro\\U00000077sen" = {}',
  '[mcp_servers]\n\'browsen\'.command = "existing"',
  '[[mcp_servers]]', '[[mcp_servers.browsen]]',
  '[mcp_servers]\nexample = """\n[unrelated]\n"""\nbrowsen = {}',
  "[mcp_servers]\nexample = '''\n[unrelated]\n'''\nbrowsen = {}",
  '# """\n[mcp_servers.browsen]',
])('rejects a conflicting TOML definition %s', async original => {
  const file = join(dir, 'config.toml');
  await writeFile(file, original);
  await expect(configureClient({ client: 'codex', file, print: vi.fn() })).rejects.toThrow(/already define/);
  expect(await readFile(file, 'utf8')).toBe(original);
  expect(await readdir(dir)).toEqual(['config.toml']);
});

it.each([
  '[mcp_servers]', '["mcp_servers"]',
  '[mcp_servers]\nother = { command = "existing" }',
  '[mcp_servers]\nother.command = "existing"',
  '[unrelated]\nmcp_servers = {}',
  '[unrelated]\nmcp_servers.browsen = {}',
  '["unrelated"."mcp_servers"]\nbrowsen = {}',
  '[mcp_servers.other]\nbrowsen = {}',
  '[unrelated]\nexample = """\n[mcp_servers]\nbrowsen = {}\n"""\nmcp_servers = {}',
  "[unrelated]\nexample = '''\n[mcp_servers]\nbrowsen = {}\n'''\nmcp_servers = {}",
  '[unrelated]\nexample = "\'\'\'"\nmcp_servers = {}',
])('preserves a compatible TOML table scope %s', async original => {
  const file = join(dir, 'config.toml');
  await writeFile(file, original);
  const options = { client: 'codex' as const, file, print: vi.fn() };
  await expect(configureClient(options)).resolves.toBe('changed');
  const installed = await readFile(file, 'utf8');
  expect(installed.startsWith(original)).toBe(true);
  expect(installed).toContain('[mcp_servers.browsen]\n');
  await expect(configureClient(options)).resolves.toBe('unchanged');
  await expect(configureClient({ ...options, undo: true })).resolves.toBe('changed');
  expect(await readFile(file, 'utf8')).toBe(original);
});

it.each([
  ['opencode', 'opencode.json', 'mcp'],
  ['cursor', 'mcp.jsonc', 'mcpServers'],
] as const)('reads JSONC for %s and preserves comments and long integers', async (client, filename, key) => {
  const file = join(dir, filename);
  const original = '{// comment\n"values":[123456789012345678901,-9007199254740993,],'
    + '"literal":"http://example.test/* 123456789012345678901 */", /* comment */\n}';
  await writeFile(file, original);
  const options = { client, file, print: vi.fn() };
  await expect(configureClient(options)).resolves.toBe('changed');
  const installed = await readFile(file, 'utf8');
  expect(installed.endsWith(original.slice(1))).toBe(true);
  expect(installed).toContain(`"${key}": {\n    "browsen": {`);
  await expect(configureClient(options)).resolves.toBe('unchanged');
  await expect(configureClient({ ...options, undo: true })).resolves.toBe('changed');
  expect(await readFile(file, 'utf8')).toBe(original);
});

it.each([
  ['cursor', 'mcp.json', 'mcpServers', false],
  ['cursor', 'mcp.json', 'mcpServers', true],
  ['opencode', 'opencode.jsonc', 'mcp', false],
  ['opencode', 'opencode.jsonc', 'mcp', true],
] as const)('preserves every raw numeric token for %s (%s, existing %s=%s)', async (client, filename, key, existing) => {
  const file = join(dir, filename);
  const values = '[9007199254740993e0,9007199254740993.0,1e400,-1E+400,1e-400,-0,1.2300,123456789012345678901]';
  const original = `{"values":${values}${existing ? `,"${key}":{"other":{"command":"existing"}}` : ''}}`;
  await writeFile(file, original);
  const options = { client, file, print: vi.fn() };
  await expect(configureClient(options)).resolves.toBe('changed');
  const installed = await readFile(file, 'utf8');
  expect(installed).toContain(`"values":${values}`);
  expect(JSON.parse(installed)[key].browsen).toBeDefined();
  if (existing) expect(JSON.parse(installed)[key].other.command).toBe('existing');
  await expect(configureClient(options)).resolves.toBe('unchanged');
  await expect(configureClient({ ...options, undo: true })).resolves.toBe('changed');
  expect(await readFile(file, 'utf8')).toBe(original);
});

it('inserts into the root server object without changing BOM, CRLF, escaped keys or JSONC comments', async () => {
  const file = join(dir, 'mcp.jsonc');
  const original = '\uFEFF{\r\n  "nested": {"mcpServers": {}},\r\n'
    + '  "mcp\\u0053ervers": { // keep server comment\r\n'
    + '    "other": {"command": "existing"}, /* trailing server comment */\r\n'
    + '  },\r\n  "value": 9007199254740993e0, // keep root comment\r\n}\r\n';
  await writeFile(file, original);
  const options = { client: 'cursor' as const, file, print: vi.fn() };
  await expect(configureClient(options)).resolves.toBe('changed');
  const installed = await readFile(file, 'utf8');
  const start = original.indexOf('{ // keep server comment') + 1;
  const preservedSuffix = original.slice(start);
  expect(installed.startsWith(original.slice(0, start))).toBe(true);
  expect(installed.endsWith(preservedSuffix)).toBe(true);
  expect(installed.slice(start, -preservedSuffix.length)).toMatch(/^\r\n    "browsen": \{/);
  expect(installed.replaceAll('\r\n', '')).not.toContain('\n');
  await expect(configureClient(options)).resolves.toBe('unchanged');
  await expect(configureClient({ ...options, undo: true })).resolves.toBe('changed');
  expect(await readFile(file, 'utf8')).toBe(original);
});

it.each([
  '{9007199254740993: true}',
  '{"value": 9007199254740993e0 /* comment */ 2}',
  '{"value": 1,,}',
  '{"value": ,}',
  '{"value": 1, /* unterminated comment}',
])('rejects invalid normalized JSONC without changing the file: %s', async original => {
  const file = join(dir, 'mcp.jsonc');
  await writeFile(file, original);
  await expect(configureClient({ client: 'cursor', file, print: vi.fn() })).rejects.toThrow(/valid JSON settings object/);
  expect(await readFile(file, 'utf8')).toBe(original);
  expect(await readdir(dir)).toEqual(['mcp.jsonc']);
});

// Found by the tester on 2026-12-23: the guide says to open a page next, and what init wrote could only read.
it('writes the mode that can open pages when asked for it', async () => {
  const { configuration } = await import('../src/init.js');
  expect(configuration('cursor', true).entry).toMatchObject({ args: [expect.any(String), 'mcp', '--mode', 'interactive'] });
  expect(configuration('cursor').entry).toMatchObject({ args: [expect.any(String), 'mcp'] });
});
