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
    summary: 'Ejecutar pasos · Rellenar un campo, Pulsar, Escribir, '
      + 'Mantener pulsado el botón del ratón, Soltar el botón del ratón', outcome: 'SITE_BLOCKED', durationMs: 150, page: expect.any(String),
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

// Found by the tester on 2026-12-24: the log showed "Recoger lista (13, END_OF_LIST)" to the user.
it('describes a collection in plain words and says when it is not complete', () => {
  const now = new Date(2026, 11, 24, 10, 0, 0);
  const log = new ActivityLog();
  for (const input of [{ items: 13, status: 'done', endReason: 'end_of_list' }, { items: 1, status: 'done', endReason: 'count' },
    { items: 40, status: 'done', endReason: 'minutes' }, { items: 7, status: 'stopped' }]) {
    log.append({ tool: 'browsen_collect', activity: { evidence: [] }, input, result: { ok: true }, startedAt: now }, now);
  }
  expect(log.read('2026-12-24', now).slice(-4).map(entry => entry.summary)).toEqual(['Recoger lista (13 elementos)',
    'Recoger lista (1 elemento)', 'Recoger lista (40 elementos, sin terminar)', 'Recoger lista (7 elementos, sin terminar)']);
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

it('shows the newest line first', () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 8, 16) });
  const log = new ActivityLog();
  const at = (minute: number) => new Date(2026, 11, 8, 15, minute);
  for (const minute of [1, 2, 3]) log.append({ tool: 'browsen_open', activity: { browser: 'chrome', evidence: [] }, input: { url: `https://site.test/${minute}` }, result: { ok: true, result: {} }, startedAt: at(minute) }, at(minute));
  const { rows } = log.page('2026-12-08');
  vi.useRealTimers();
  expect(rows.map(row => row.time)).toEqual(['15:03:00.000', '15:02:00.000', '15:01:00.000']);
});

it('names the button of a sensitive action and nothing else', () => {
  const now = new Date(2026, 11, 8, 15, 0, 0);
  const log = new ActivityLog();
  log.append({ tool: 'browsen_run', activity: { evidence: [] }, startedAt: now,
    input: { steps: [{ do: 'fill', value: '3', find: { name: 'Cantidad' } }, { do: 'click', find: { name: 'Ana García' } }, { do: 'click', ref: 'e5' }] },
    result: { ok: true, result: { ok: true, results: [{ ok: true }, { ok: true }, { ok: true, delicate: true, label: 'Comprar ahora', approvedBy: 'site' }] } } }, now);
  expect(JSON.parse(readFileSync(join(dir, '2026-12-08.jsonl'), 'utf8')))
    .toMatchObject({ summary: 'Ejecutar pasos · Rellenar un campo, Pulsar, Pulsar «Comprar ahora»', approved: 'site' });
});

// Found by the tester on 2026-12-25: a thousand equal reads left one line on the page, and two different pages read as one opened twice.
it('fills a page with whole lines and joins only what is the same', () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 8, 16) });
  const log = new ActivityLog(), now = new Date();
  const add = (tool: string, input: object) => log.append({ tool, activity: { evidence: [] }, input, result: { ok: true, result: {} }, startedAt: new Date(now.getTime() - 2) }, now);
  for (let i = 0; i < 60; i++) { add('browsen_tabs', {}); add('browsen_tabs', {}); add('browsen_read', {}); }
  for (const path of ['a', 'b', 'b']) add('browsen_open', { url: `https://site.test/${path}?private=1` });
  const first = log.page('2026-12-08'), second = log.page('2026-12-08', { before: first.next! });
  vi.useRealTimers();
  expect(first.rows.slice(0, 4)).toEqual([expect.objectContaining({ summary: 'Abrir página', times: 2, durationMs: 4 }),
    expect.not.objectContaining({ times: expect.anything() }), expect.objectContaining({ summary: 'Leer página' }), expect.objectContaining({ summary: 'Listar pestañas', times: 2 })]);
  expect([first.rows.length, second.rows.length, second.next]).toEqual([50, 50, expect.any(Number)]);
  expect(first.rows[0]).not.toHaveProperty('page');
  expect(readFileSync(join(dir, '2026-12-08.jsonl'), 'utf8')).not.toContain('private');
});

// Found by the tester on 2026-12-24: the next page repeated the rows of the one before while the agent kept working.
it('searches, filters and goes on from the last line seen while new ones arrive', () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 8, 16) });
  const log = new ActivityLog(), now = new Date();
  const add = (url: string, ok = true, times = 1) => { for (let i = 0; i < times; i++) log.append({ tool: 'browsen_open', activity: { evidence: [] }, input: { url: `${url}/${i}` }, result: ok ? { ok, result: {} } : { ok, error: 'WAIT_TIMEOUT' }, startedAt: now }, now); };
  add('https://banco.test', false); add('https://tienda.test', true, 60);
  const first = log.page('2026-12-08');
  add('https://nueva.test', true, 7);
  const second = log.page('2026-12-08', { before: first.next! });
  expect([first.rows.length, second.rows.length, second.next]).toEqual([50, 11, null]);
  expect(second.rows.at(-1)).toMatchObject({ origin: 'https://banco.test' });
  expect(log.page('2026-12-08', { q: 'BANCO página' })).toMatchObject({ counts: { all: 1, failed: 1, delicate: 0 } });
  expect(log.page('2026-12-08', { only: 'failed' }).rows).toHaveLength(1);
  // The words of the row, as the page shows them.
  expect(log.page('2026-12-08', { q: 'banco, tiempo' }).counts.all).toBe(1);
  // Blocked site outcome is searchable by "bloqueado" and "blocked".
  log.append({ tool: 'browsen_open', activity: { evidence: [] }, input: { url: 'https://bloqueado.test/x' }, result: { ok: false, error: 'SITE_BLOCKED:https://bloqueado.test' }, startedAt: now }, now);
  expect(log.page('2026-12-08', { q: 'bloqueado' })).toMatchObject({ counts: { all: 1, failed: 1 }, rows: [{ origin: 'https://bloqueado.test' }] });
  expect(log.page('2026-12-08', { q: 'blocked site', lang: 'en' })).toMatchObject({ counts: { all: 1, failed: 1 } });
  // The same rows for a browser in English.
  expect(log.page('2026-12-08', { q: 'open page, timed out', lang: 'en' })).toMatchObject({ counts: { all: 1 }, total: 69, rows: [{ summary: 'Open page' }] });
  log.append({ tool: 'browsen_recipe_run', activity: { evidence: [], steps: [{ do: 'fill' }, { do: 'fill' }, { do: 'click' }] }, input: { recipeId: 'apuntar-gasto' }, result: { ok: true, result: {} }, startedAt: now }, now);
  log.append({ tool: 'browsen_handover', activity: { evidence: [] }, input: {}, result: { ok: true, result: { status: 'waiting' } }, startedAt: now }, now);
  expect(log.page('2026-12-08').rows.slice(0, 2)).toMatchObject([{ pending: true }, { summary: 'Ejecutar receta «apuntar-gasto» · Rellenar un campo (2 veces), Pulsar' }]);
  expect(log.page('2026-12-08', { lang: 'en' }).rows[1]).toMatchObject({ summary: 'Run recipe “apuntar-gasto” · Fill a field (2 times), Click' });
  vi.useRealTimers();
});

it('caches parsed day entries and invalidates on append, overwrite or removal', () => {
  const now = new Date(2026, 11, 8, 15, 0, 0);
  const log = new ActivityLog();
  log.append({ tool: 'browsen_tabs', activity: { evidence: [] }, input: {}, result: { ok: true, result: {} }, startedAt: now }, now);
  const first = log.read('2026-12-08', now);
  const second = log.read('2026-12-08', now);
  expect(second).toBe(first);
  expect(first).toHaveLength(1);

  log.append({ tool: 'browsen_read', activity: { evidence: [] }, input: {}, result: { ok: true, result: {} }, startedAt: now }, now);
  const afterAppend = log.read('2026-12-08', now);
  expect(afterAppend).not.toBe(first);
  expect(afterAppend).toHaveLength(2);

  const file = join(dir, '2026-12-08.jsonl');
  writeFileSync(file, `${JSON.stringify(afterAppend[0])}\n`);
  const afterTruncate = log.read('2026-12-08', now);
  expect(afterTruncate).toHaveLength(1);

  rmSync(file);
  expect(log.read('2026-12-08', now)).toEqual([]);
});
