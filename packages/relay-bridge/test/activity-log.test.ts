import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ActivityLog } from '../src/activity-log.js';
import { agentTools } from '../src/agent-tools.js';
import { toolActions } from '../src/daemon.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'browsen-activity-'));
  vi.stubEnv('BROWSEN_LOG_DIR', dir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it('writes one local JSON line using only allowlisted action metadata', () => {
  const now = new Date(2026, 11, 8, 15, 16, 17, 18);
  const log = new ActivityLog();
  log.append({
    tool: 'browsen_run', activity: { browser: 'brave', evidence: [] },
    input: { url: 'https://name:password@site.test/private?token=hidden', steps: [
      { do: 'fill', value: 'silent-password', find: { name: 'private label' } },
      { do: 'click', ref: '@e3' }, { do: 'type', text: 'secret-text', at: { x: 1, y: 2 } },
      { do: 'mouse', action: 'down', ref: 'e4' }, { do: 'mouse', action: 'up', at: { x: 1, y: 2 } },
    ] },
    result: { ok: true, result: { ok: false, results: [{ ok: false, error: 'SITE_BLOCKED:private' }] } },
    startedAt: new Date(now.getTime() - 150),
  }, now);
  const raw = readFileSync(join(dir, '2026-12-08.jsonl'), 'utf8');
  expect(raw.split('\n')).toHaveLength(2);
  expect(JSON.parse(raw)).toEqual({
    time: '15:16:17.018', tool: 'browsen_run', browser: 'brave', origin: 'https://site.test',
    summary: 'Ejecutar pasos · Rellenar (15 caracteres), Pulsar [@e3], Escribir (11 caracteres), '
      + 'Mantener pulsado el botón del ratón [e4], Soltar el botón del ratón', outcome: 'SITE_BLOCKED', durationMs: 150,
  });
  expect(raw).not.toMatch(/silent-password|secret-text|private|hidden|token|password/);
  expect(log.read('2026-12-08', now)).toEqual([JSON.parse(raw)]);
});

it('prunes only expired day files and their evidence directories and checks once per local day', () => {
  const log = new ActivityLog();
  for (const day of ['2026-09-08', '2026-09-09', '2026-09-10']) {
    writeFileSync(join(dir, `${day}.jsonl`), '');
    mkdirSync(join(dir, day));
    writeFileSync(join(dir, day, 'evidence.webp'), '');
  }
  writeFileSync(join(dir, '2026-02-31.jsonl'), '');
  mkdirSync(join(dir, 'other'));
  log.prune(new Date(2026, 11, 8));
  expect(readdirSync(dir).sort()).toEqual([
    '2026-02-31.jsonl', '2026-09-09', '2026-09-09.jsonl', '2026-09-10', '2026-09-10.jsonl', 'other',
  ]);
  log.prune(new Date(2026, 11, 8, 23));
  expect(readdirSync(dir)).toContain('2026-09-09.jsonl');
  log.prune(new Date(2026, 11, 9));
  expect(readdirSync(dir)).not.toContain('2026-09-09.jsonl');
  expect(() => log.read('../other')).toThrow('INVALID_LOG_DAY');
});

it('names every tool the daemon runs, so none shows as unknown', () => {
  const now = new Date(2026, 11, 17, 10, 0, 0);
  const log = new ActivityLog();
  const tools = [...Object.keys(toolActions), ...Object.keys(agentTools)];
  for (const tool of tools) log.append({ tool, activity: { evidence: [] }, input: {}, result: { ok: true }, startedAt: now }, now);
  log.append({ tool: 'browsen_storage', activity: { evidence: [] }, input: { action: 'restore', sessionId: 'x' }, result: { ok: true }, startedAt: now }, now);
  log.append({ tool: 'browsen_webmcp', activity: { evidence: [] }, input: { action: 'call', name: 'secret_tool' }, result: { ok: true }, startedAt: now }, now);
  const entries = log.read('2026-12-17', now);
  expect(entries.filter(entry => entry.tool === 'UNKNOWN_TOOL' || entry.summary === 'Herramienta desconocida')).toEqual([]);
  expect(entries.slice(-2).map(entry => entry.summary)).toEqual(['Restaurar sesión del sitio', 'Usar herramienta de la web']);
});
