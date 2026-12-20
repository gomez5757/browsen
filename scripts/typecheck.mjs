import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const defaultConfig = fileURLToPath(new URL('../tsconfig.typecheck.json', import.meta.url));
const runnerVersion = ts.sys.createHash(ts.sys.readFile(fileURLToPath(import.meta.url)));
const queryMethods = ['readFile', 'fileExists', 'directoryExists', 'getDirectories', 'readDirectory', 'realpath'];

function fingerprint(method, value) {
  if (method === 'readFile' && value !== undefined) return ts.sys.createHash(value);
  return Array.isArray(value) ? [...value].sort() : value ?? null;
}

function queryValue(method, args) {
  // JSON encodes optional undefined arguments as null; restore the API's optional arguments on replay.
  try { return { value: fingerprint(method, ts.sys[method](...args.map(value => value ?? undefined))) }; }
  catch (error) { return { error: error.code ?? String(error) }; }
}

export function typecheck(configFile = defaultConfig, { onProjectCheck } = {}) {
  configFile = resolve(configFile);
  const inventoryFile = `${configFile}.inputs.tsbuildinfo`;
  const identity = `${ts.version}:${runnerVersion}:${ts.sys.getCurrentDirectory()}`;
  let previous;
  try { previous = JSON.parse(ts.sys.readFile(inventoryFile)); } catch {}
  // Build mode checks roots and explicit references. Record its filesystem inputs as well so imported
  // declarations, package exports and previously missing resolution candidates cannot leave a consumer stale.
  const unchanged = previous?.identity === identity && Array.isArray(previous.queries)
    && previous.queries.every(({ method, args, result }) => queryMethods.includes(method)
      && typeof ts.sys[method] === 'function'
      && JSON.stringify(queryValue(method, args)) === JSON.stringify(result));
  const queries = new Map(unchanged ? previous.queries.map(query => [JSON.stringify([query.method, query.args]), query]) : []);
  const system = { ...ts.sys };
  for (const method of queryMethods) {
    if (!ts.sys[method]) continue;
    system[method] = (...args) => {
      const key = JSON.stringify([method, args]);
      // Build information is generated output, whose freshness and diagnostics TypeScript handles itself.
      const input = !String(args[0]).endsWith('.tsbuildinfo');
      try {
        const value = ts.sys[method](...args);
        if (input) queries.set(key, { method, args, result: { value: fingerprint(method, value) } });
        return value;
      } catch (error) {
        if (input) queries.set(key, { method, args, result: { error: error.code ?? String(error) } });
        throw error;
      }
    };
  }
  const diagnostics = [];
  const host = ts.createSolutionBuilderHost(system, undefined, diagnostic => diagnostics.push(diagnostic));
  host.afterProgramEmitAndDiagnostics = program => onProjectCheck?.(program.getCompilerOptions().configFilePath);
  ts.createSolutionBuilder(host, [configFile], { incremental: true, force: !unchanged }).build();
  ts.sys.writeFile(inventoryFile, JSON.stringify({ identity, queries: [...queries.values()] }));
  return ts.sortAndDeduplicateDiagnostics(diagnostics);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const diagnostics = typecheck(process.argv[2] ? resolve(process.argv[2]) : defaultConfig);
  if (diagnostics.length) {
    process.stderr.write(ts.formatDiagnostics(diagnostics, {
      getCanonicalFileName: path => path,
      getCurrentDirectory: ts.sys.getCurrentDirectory,
      getNewLine: () => ts.sys.newLine,
    }));
  }
  process.exitCode = diagnostics.some(diagnostic => diagnostic.category === ts.DiagnosticCategory.Error) ? 1 : 0;
}
