import type * as Scripts from '../page/scripts.js';

export type PageScriptName = keyof typeof Scripts | 'readList';

// Large page scripts that only some tools use live in page/scripts.json inside the extension package, so the worker
// stays small. Only that packaged file is read; no code ever comes from the daemon or the network.
let loaded: Promise<Record<string, unknown>> | undefined;

export async function pageScript(name: PageScriptName | number): Promise<string> {
  loaded ??= fetch(chrome.runtime.getURL('page/scripts.json')).then(response => response.json() as Promise<Record<string, unknown>>)
    .catch(() => { loaded = undefined; throw new Error('PAGE_SCRIPT_MISSING'); });
  const scripts = await loaded;
  // The packager verifies the split points against the actual switch clauses.
  // Keep the shared helpers once on disk and send only the selected case over CDP.
  if (typeof name === 'number' && !scripts[name] && typeof scripts.toolOp === 'string') {
    const parts = scripts.toolOp.slice(0, -2).split(/(?=case \d+:|default:)/);
    const prefix = parts.shift()!;
    for (const part of parts) scripts[part.startsWith('default:') ? 25 : parseInt(part.slice(5))] = prefix + part + '}}';
  }
  const source = scripts[name];
  if (typeof source !== 'string') throw new Error('PAGE_SCRIPT_MISSING');
  return source;
}
