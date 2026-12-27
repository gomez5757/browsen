import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scheduleDamage, secretSitesDamage } from '@browsen/relay-bridge';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { damagedFiles } from '../src/doctor.js';

let root = '';
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'browsen-doctor-')); vi.stubEnv('BROWSEN_RECIPES_DIR', root); });
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });
const check = () => damagedFiles(root, () => scheduleDamage(), () => secretSitesDamage(root));

it('finds nothing wrong with missing or good files', async () => {
  expect(await check()).toEqual([]);
  await writeFile(join(root, 'sites.json'), '{"allow":[],"block":["banco.es"]}');
  await writeFile(join(root, '.schedules.json'), '[]');
  await mkdir(join(root, '.browsen'), { recursive: true });
  await writeFile(join(root, '.browsen', 'secret-sites.json'), '{}');
  expect(await check()).toEqual([]);
});

it.each(['', '{cut', '{"allow":1}'])('names each damaged file and what stops working: %j', async text => {
  await writeFile(join(root, 'sites.json'), text);
  await writeFile(join(root, '.schedules.json'), text);
  const [sites, schedules, ...rest] = await check();
  expect(rest).toEqual([]);
  expect(sites).toMatch(/sites\.json.*ningún sitio.*browsen sites clear/);
  expect(schedules).toMatch(/\.schedules\.json.*No se lanza ninguna/);
});

it.each(['', '{cut', '[]'])('reports damaged secret-sites.json: %j', async text => {
  await mkdir(join(root, '.browsen'), { recursive: true });
  await writeFile(join(root, '.browsen', 'secret-sites.json'), text);
  const [secrets, ...rest] = await check();
  expect(rest).toEqual([]);
  expect(secrets).toMatch(/secret-sites\.json.*no se ocultan tras reiniciar/);
});

it('counts the scheduled tasks that cannot be read', async () => {
  await writeFile(join(root, '.schedules.json'), '[{"scheduleId":1},{}]');
  expect(await check()).toEqual([expect.stringContaining('2 de ellas no se lanzan')]);
});
