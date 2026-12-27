import { readFile } from 'node:fs/promises';
import { requestBridge } from './bridge.js';
import { findTool } from './tools.js';

async function readArguments(file?: string): Promise<unknown> {
  if (!file) return {};
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    throw new Error('No se pudo leer un objeto JSON de argumentos.');
  }
}

export async function main(args: string[]): Promise<void> {
  const interactive = args.includes('--interactive');
  const positional = args.filter(arg => arg !== '--interactive');
  const [name, file] = positional;
  if (!name || positional.length > 2) throw new Error('Uso: browsen run <herramienta> [argumentos.json] [--interactive] (p. ej. browsen run browsen_tabs)');
  const mode = interactive ? 'interactive' : 'strict_read';
  const tool = findTool(mode, name);
  if (!tool) throw new Error('Herramienta desconocida o requiere --interactive. Comprueba el nombre o añade --interactive.');
  const parsed = tool.spec[1].safeParse(await readArguments(file));
  if (!parsed.success) throw new Error('Argumentos inválidos para la herramienta.');
  const { browser, ...rest } = 'browser' in parsed.data ? parsed.data : { ...parsed.data, browser: undefined };
  const selectedBrowser = browser ?? process.env.BROWSEN_BROWSER;
  const result = await requestBridge({
    type: 'cli:tool', name: tool.name, arguments: rest, mode,
    ...(selectedBrowser ? { browser: selectedBrowser } : {}),
  });
  console.log(JSON.stringify(result, null, 2));
}

export async function exec(args: string[]): Promise<void> {
  const interactive = args.includes('--interactive');
  const browserFlags = args.filter(arg => arg.startsWith('--browser='));
  const [browserFlag] = browserFlags;
  const browser = browserFlag ? browserFlag.slice('--browser='.length).trim().toLowerCase() : undefined;
  if (browserFlags.length > 1 || (browser !== undefined && !['chrome', 'brave', 'edge'].includes(browser))) {
    throw new Error('Indica un solo navegador con --browser=chrome|brave|edge.');
  }
  const positional = args.filter(arg => arg !== '--interactive' && !arg.startsWith('--browser='));
  const [action, file] = positional;
  if (!action || positional.length > 2) throw new Error('Uso: browsen exec <acción> [argumentos.json] [--interactive] [--browser=chrome|brave|edge]');
  if (!interactive && (action === 'tab.eval' || action === 'tab.run'))
    throw new Error('Usa --interactive. Ejecutar código en la página requiere permisos «Sin preguntar».');
  const input = await readArguments(file);
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('Los argumentos deben ser un objeto JSON.');
  }
  const result = await requestBridge({
    type: 'cli:exec', action, args: input, mode: interactive ? 'interactive' : 'strict_read',
    ...(browser ? { browser } : {}),
  });
  console.log(JSON.stringify(result, null, 2));
}
