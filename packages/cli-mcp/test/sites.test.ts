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
    await expect(main(['block', 'https://exa mple.es/a'], root)).rejects.toThrow('Patrón inválido');
    await expect(main(['block', 'banco'], root)).rejects.toThrow('banco.es');
    expect(await readFile(path, 'utf8')).toBe(contents);
    expect(await readdir(root)).toEqual(['sites.json']);
    await mkdir(path + '.lock');
    await expect(main(['allow', 'other.es'], root)).rejects.toThrow('otro cambio de reglas');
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

it('says that an allowed site is still blocked and how to open it, and takes a pasted address', async () => {
  const root = await mkdtemp(join(tmpdir(), 'browsen-sites-'));
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const said = () => log.mock.calls.splice(0).map(([line]) => String(line)).join('\n');
  try {
    await main(['block', 'https://otro.es/cuenta?x=1'], root);
    expect(said()).toBe('Bloqueo guardado: https://otro.es');
    await main(['block', '*.banco.es'], root);
    said();
    for (const [site, rule] of [['https://otro.es/', 'https://otro.es'], ['otro.es', 'https://otro.es'], ['app.banco.es', '*.banco.es'], ['*.banco.es', '*.banco.es']] as const) {
      await main(['allow', site], root);
      expect(said()).toMatch(new RegExp(`^Permiso guardado: .*\nPero sigue bloqueado.*browsen sites remove ${rule.replace('*', '\\*')}$`));
    }
    await main(['allow', 'libre.es'], root);
    expect(said()).toBe('Permiso guardado: libre.es');
    expect(JSON.parse(await readFile(join(root, 'sites.json'), 'utf8')).block).toEqual(['https://otro.es', '*.banco.es']);
    await main(['remove', 'https://otro.es/cuenta'], root);
    expect(said()).toBe('Regla retirada: https://otro.es');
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
    await expect(main(['clear'], root)).rejects.toThrow('otro cambio de reglas');
    await rm(path + '.lock', { recursive: true });
    await expect(main([], root)).rejects.toThrow(/Uso: browsen sites <comando>\n  list \[--json\]/);
  } finally {
    log.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
