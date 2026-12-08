import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { main } from '../src/sites.js';

it('lists, normalizes, adds and removes local rules using atomic file replacement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'browsen-sites-'));
  const path = join(root, 'sites.json');
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await main(['list'], root);
    expect(log).toHaveBeenLastCalledWith('Permitidos: ninguna regla\nBloqueados: ninguna regla');
    expect(await readdir(root)).toEqual([]);
    await writeFile(path, '  \n');
    await main(['allow', 'EXAMPLE.es'], root);
    await main(['allow', 'example.es'], root);
    await main(['block', 'example.ES'], root);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ allow: ['example.es'], block: ['example.es'] });
    await main(['list'], root);
    expect(log).toHaveBeenLastCalledWith('Permitidos: example.es\nBloqueados: example.es');
    await main(['remove', 'example.es'], root);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ allow: [], block: [] });
    const contents = await readFile(path, 'utf8');
    await expect(main(['block', 'https://example.es/a'], root)).rejects.toThrow('Patrón inválido');
    expect(await readFile(path, 'utf8')).toBe(contents);
    expect(await readdir(root)).toEqual(['sites.json']);
    await mkdir(path + '.lock');
    await expect(main(['allow', 'other.es'], root)).rejects.toThrow('otra edición');
    expect(await readFile(path, 'utf8')).toBe(contents);
    await rm(path + '.lock', { recursive: true });
    await writeFile(path, '{invalid');
    await expect(main(['block', 'example.es'], root)).rejects.toThrow('sites.json no es válido');
    expect(await readFile(path, 'utf8')).toBe('{invalid');
    expect(await readdir(root)).toEqual(['sites.json']);
  } finally {
    log.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
