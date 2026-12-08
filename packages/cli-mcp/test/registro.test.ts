import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { localLogDay } from '@browsen/relay-bridge';
import { main } from '../src/registro.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('prints the local day in Spanish and rejects an invalid date', () => {
  const dir = mkdtempSync(join(tmpdir(), 'browsen-registro-'));
  try {
    vi.stubEnv('BROWSEN_LOG_DIR', dir);
    const print = vi.spyOn(console, 'log').mockImplementation(() => {});
    writeFileSync(join(dir, `${localLogDay()}.jsonl`), JSON.stringify({
      time: '10:00:00.000', tool: 'browsen_open', browser: 'chrome', origin: 'https://site.test',
      summary: 'Abrir página', outcome: 'ok', durationMs: 120,
    }) + '\n');
    main([]);
    expect(print).toHaveBeenCalledExactlyOnceWith(
      '10:00:00.000 | https://site.test · chrome | Abrir página | Correcto (120 ms)',
    );
    expect(() => main(['2026-02-31'])).toThrow('Elige una fecha');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
