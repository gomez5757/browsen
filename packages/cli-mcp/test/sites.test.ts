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
    // Left empty by a power cut: the blocked sites must not vanish without a word.
    await writeFile(path, '  \n');
    await expect(main(['allow', 'EXAMPLE.es'], root)).rejects.toThrow('browsen sites clear');
    await rm(path);
    await main(['allow', 'EXAMPLE.es'], root);
    await main(['allow', 'example.es'], root);
    await main(['block', 'example.ES'], root);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ allow: ['example.es'], block: ['example.es'] });
    await main(['list'], root);
    expect(log).toHaveBeenLastCalledWith('Permitidos: example.es\nBloqueados: example.es');
    await main(['list', '--json'], root);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({ allow: ['example.es'], block: ['example.es'] });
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

it('checks concrete URLs against local block and allow rules in text and JSON modes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'browsen-sites-check-'));
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await main(['block', '*.banco.es'], root);
    await main(['check', 'https://app.banco.es/login', '--json'], root);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({
      url: 'https://app.banco.es/login',
      origin: 'https://app.banco.es',
      allowed: false,
      blockedOrigin: 'https://app.banco.es',
    });
    await main(['check', 'https://docs.example.test/guia', '--json'], root);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({
      url: 'https://docs.example.test/guia',
      origin: 'https://docs.example.test',
      allowed: true,
      blockedOrigin: null,
    });
    await main(['check', 'https://app.banco.es/login'], root);
    expect(log).toHaveBeenLastCalledWith('Bloqueado: https://app.banco.es');
    await expect(main(['check', 'nota-url'], root)).rejects.toThrow('URL inválida');
  } finally {
    log.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it('supports batch URL checking and atomic clear in text and JSON modes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'browsen-sites-v8-'));
  const path = join(root, 'sites.json');
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await main(['allow', 'docs.example.test'], root);
    await main(['block', '*.banco.es'], root);
    await main(['check', 'https://app.banco.es/login', 'https://docs.example.test/guia', '--json'], root);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([
      {
        url: 'https://app.banco.es/login',
        origin: 'https://app.banco.es',
        allowed: false,
        blockedOrigin: 'https://app.banco.es',
      },
      {
        url: 'https://docs.example.test/guia',
        origin: 'https://docs.example.test',
        allowed: true,
        blockedOrigin: null,
      },
    ]);
    await main(['check', 'https://app.banco.es/login', 'https://docs.example.test/guia'], root);
    expect(log).toHaveBeenLastCalledWith('Bloqueado: https://app.banco.es\nPermitido: https://docs.example.test');
    await expect(main(['check', 'https://docs.example.test/guia', 'no-url', '--json'], root)).rejects.toThrow('URL inválida');
    await main(['clear', '--allow'], root);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ allow: [], block: ['*.banco.es'] });
    await main(['allow', 'docs.example.test'], root);
    await main(['clear', '--block'], root);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ allow: ['docs.example.test'], block: [] });
    await main(['block', '*.banco.es'], root);
    await main(['clear'], root);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ allow: [], block: [] });
    await mkdir(path + '.lock');
    await expect(main(['clear'], root)).rejects.toThrow('otra edición');
    await rm(path + '.lock', { recursive: true });
  } finally {
    log.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
