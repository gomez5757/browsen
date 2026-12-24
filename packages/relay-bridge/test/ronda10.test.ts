import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { scrubText } from '../src/data/scrub.js';
import { extractRows } from '../src/data/extract.js';
import { TableStore, parseNumber } from '../src/data/table-store.js';
import { readEnvValue, upsertEnv } from '../src/secrets.js';

afterEach(() => vi.unstubAllEnvs());

it('hides phones with brackets, foreign accounts and accented addresses', () => {
  for (const text of ['(415) 555-2671', '+1 (415) 555-2671', '(91) 123 45 67', '34 600 123 456', 'josé@correo.es', 'ana@español.es', 'NO93 8601 1117 947', 'NO9386011117947'])
    expect(scrubText(text), text).toBe('[REDACTED]');
});

it('leaves page links, prices, years, versions and plain words alone', () => {
  for (const text of ['Página 1 2 3 4 5 6 7 8 9 10 Siguiente', 'Precios 12.50 13.20 14.10', 'Open 101.20 102.50 100.10 101.90', '2026-12 2027-01 2027-02', '40.4167754', '2026.12.23 10:30', 'Años 1999 2000 2001 2002',
    '10.0.26300.1234', 'FY26 plan will grow fast next year'])
    expect(scrubText(text), text).toBe(text);
});

it('reads a picture written as text without stopping', () => {
  const picture = Array.from({ length: 300_000 }, (_, i) => 'aB3+/x9Z-_'[(i * 7 + (i >> 3)) % 10]).join('');
  const start = performance.now();
  scrubText(picture);
  expect(performance.now() - start).toBeLessThan(1500);
});

it('takes only real currencies for a unit before a number', () => {
  expect(parseNumber('EUR 100')).toBe(100);
  expect(parseNumber('12 PCS')).toBe(12);
  expect(parseNumber('REF100')).toBeUndefined();
  const store = new TableStore();
  const put = (value: string) => store.put({ headers: ['k', 'v'], rows: [['1', value]], tabId: 1, origin: 'https://a.test', frameUrl: 'https://a.test' }).snapshotId;
  expect(store.reconcilePreview(put('FAC2024.10'), put('FAC2024.1'), ['k'], ['v']).status).toBe('differences');
  expect(store.reconcilePreview(put('EUR 100'), put('100'), ['k'], ['v']).status).toBe('all_matched');
});

it('keeps every column of an export when two names are hidden', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'browsen-r10-'));
  vi.stubEnv('BROWSEN_DATA_DIR', dir);
  try {
    const store = new TableStore();
    const id = store.put({ headers: ['ana@a.com', 'luis@b.com'], rows: [['10', '20']], tabId: 1, origin: 'https://a.test', frameUrl: 'https://a.test' }).snapshotId;
    expect(readFileSync((await store.export(id, 'csv', {})).file, 'utf8')).toMatch(/10"?,"?20/);
    const row = JSON.parse(readFileSync((await store.export(id, 'jsonl', {})).file, 'utf8').trim().split('\n')[1]!);
    expect(Object.values(row)).toEqual(['10', '20']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('turns only date fields into dates', () => {
  const values = extractRows({ items: [{ id: 1, mandate_number: 1700000001, lifetime_sales: 1250000000, candidate_votes: 1234567890, createdAt: 1700000000, startdate: 1700000000, updated: 1700000000 }] })[0]!.values;
  expect(values).toMatchObject({ mandate_number: 1700000001, lifetime_sales: 1250000000, candidate_votes: 1234567890 });
  for (const name of ['createdAt', 'startdate', 'updated']) expect(values[name], name).toMatch(/^2023-11-14T/);
});

it('reads and replaces a key of several lines', () => {
  const dir = mkdtempSync(join(tmpdir(), 'browsen-r10-')), file = join(dir, '.env');
  try {
    writeFileSync(file, 'A=1\nKEY="-----BEGIN\nabc\n-----END"\nB=2\n');
    expect(readEnvValue(file, 'KEY')).toBe('-----BEGIN\nabc\n-----END');
    upsertEnv(file, 'KEY', 'nueva');
    expect(readFileSync(file, 'utf8')).toMatch(/^A=1\nKEY=.*nueva.*\nB=2\n$/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('says a list may be incomplete when the site failed on one of its pages', async () => {
  const { CollectJobs } = await import('../src/data/collect-jobs.js');
  const run = async (statuses: number[]) => {
    const tables = new TableStore(), jobs = new CollectJobs(tables);
    const call = async (action: string, _input: unknown, _ms: unknown, stream?: { onChunk(chunk: object): void }) => {
      if (action === 'permissions.get') return { ok: true, result: { level: 'no_ask' } };
      if (action === 'tabs.open') return { ok: true, result: { id: 1, url: 'https://a.test/list' } };
      statuses.forEach((status, i) => stream!.onChunk({ url: `https://a.test/api/list?page=${i}`, status, body: status === 200 ? JSON.stringify({ items: [{ id: i + 1, ref: `P${i}` }] }) : '{}' }));
      return { ok: true, result: { endOfList: true } };
    };
    return jobs.run({ url: 'https://a.test/list' } as never, (() => ({ call })) as never);
  };
  expect(await run([200, 500])).toMatchObject({ status: 'done', items: 1, incomplete: true });
  expect(await run([200, 500, 200])).not.toHaveProperty('incomplete');
});
