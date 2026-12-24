import { expect, it } from 'vitest';
import { isoDate } from '../src/data/extract.js';
import { isSensitive, scrubText } from '../src/data/scrub.js';
import type { CallExtension } from '../src/agent-tools.js';
import { CollectJobs } from '../src/data/collect-jobs.js';
import { TableStore } from '../src/data/table-store.js';
import { liveRecordingSchema, recordRecipe } from '../src/recipes/recorder.js';
import { checkField } from '../src/data/field-values.js';

it('leaves ranges of amounts, years and file dates, and hides a phone written with long dashes', () => {
  for (const text of ['25.000–30.000 €', 'Salario 25000-30000 €', '1.200.000-1.500.000 €', 'Cursos 2019–2020 2021', 'backup-20261223-1200.zip'])
    expect(scrubText(text), text).toBe(text);
  for (const text of ['+34 600–123–456', '600–123–456', 'DNI 12345678−Z']) expect(scrubText(text), text).toContain('[REDACTED]');
});

it('takes a Spanish key for a password unless its words say otherwise', () => {
  for (const name of ['Clave', 'Clave de seguridad', 'clave_smtp', 'admin_clave', 'Clave de firma', 'Clave maestra', 'claveCifrado', 'Clave de un solo uso', 'db_clave'])
    expect(isSensitive(name), name).toBe(true);
  for (const name of ['Clave de producto', 'claveSat', 'clave_prodserv', 'Clave del artículo', 'Clave pública', 'Datos clave', 'Palabra clave', 'Hitos clave'])
    expect(isSensitive(name), name).toBe(false);
});

it('reads a date without a zone as UTC, whatever its form', () => {
  for (const text of ['Dec 23, 2026', '2026-12-23']) expect(isoDate(text), text).toBe('2026-12-23T00:00:00.000Z');
  for (const text of ['2026-12-23 22:00:00+00', '2026-12-23 10:00 PM', '2026-12-23, 22:00', '2026-12-23T22:00:00', 'Dec 23, 2026 10:00 PM', 'Wed Dec 23 23:00:00 +0100 2026', '2026-12-24T00:00:00+02'])
    expect(isoDate(text), text).toBe('2026-12-23T22:00:00.000Z');
});

it('does not guess whether $3.459 is three dollars or three thousand', () => {
  expect(checkField('amount', '$3.459')).toMatchObject({ error: 'INVALID_FORMAT' });
  expect(checkField('amount', '$3,459')).toMatchObject({ value: { amount: 3459 } });
  expect(checkField('amount', '3.459 €')).toMatchObject({ value: { amount: 3459 } });
});

it('keeps going back, and an address typed again after leaving it', () => {
  const url = 'https://a.test/', find = { role: 'link', name: 'One' };
  const steps = [{ do: 'goto' as const, url }, { do: 'click' as const, find }, { do: 'wait' as const, load: true as const }, { do: 'back' as const }, { do: 'click' as const, find }, { do: 'wait' as const, load: true as const }, { do: 'goto' as const, url }];
  expect(recordRecipe('r', liveRecordingSchema.parse({ url, steps })).steps).toEqual(steps.slice(1));
});

it('asks to sign in only when the list itself refuses the visitor', async () => {
  const url = 'https://a.test/list';
  const me = { url: 'https://a.test/api/me', status: 401, body: '{}' };
  const list = { url: 'https://a.test/api/items', status: 200, body: JSON.stringify({ items: [{ id: '1', name: 'one' }, { id: '2', name: 'two' }] }) };
  const collect = async (chunks: object[], more: object = {}) => {
    const call = (async (action, _input, _ms, stream) => {
      if (action === 'permissions.get') return { ok: true, result: { level: 'no_ask' } };
      if (action === 'tabs.open') return { ok: true, result: { id: 1, url } };
      for (const chunk of chunks) stream?.onChunk?.(chunk);
      return { ok: true, result: { endOfList: true } };
    }) as CallExtension;
    return new CollectJobs(new TableStore()).run({ url, ...more }, () => ({ call }));
  };
  expect(await collect([me, list])).toMatchObject({ status: 'done', items: 2 });
  expect(await collect([me])).toMatchObject({ status: 'failed', error: 'NEEDS_SIGN_IN' });
  expect(await collect([{ ...list, status: 403, body: '' }], { match: '/api/items' })).toMatchObject({ status: 'failed', error: 'NEEDS_SIGN_IN' });
  expect(await collect([])).toMatchObject({ status: 'failed', error: 'COLLECT_NOTHING' });
  // Six empty failures in a row do not fill the five places.
  const jobs = new CollectJobs(new TableStore());
  const nothing = (async action => action === 'permissions.get' ? { ok: true, result: { level: 'no_ask' } }
    : { ok: true, result: action === 'tabs.open' ? { id: 1, url } : { endOfList: true } }) as CallExtension;
  for (let i = 0; i < 6; i++) expect(await jobs.run({ url }, () => ({ call: nothing }))).toMatchObject({ error: 'COLLECT_NOTHING' });
});
