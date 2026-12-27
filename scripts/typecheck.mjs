import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const defaultConfig = fileURLToPath(new URL('../tsconfig.typecheck.json', import.meta.url));
const runnerVersion = ts.sys.createHash(ts.sys.readFile(fileURLToPath(import.meta.url)));
const queryMethods = ['readFile', 'fileExists', 'directoryExists', 'getDirectories', 'readDirectory', 'realpath'];
// Classic racy-clean guard: only trust mtime+size when the file is at least 2s old.
const RACY_WINDOW_MS = 2000;

function keyOf(method, args) {
  return args.length === 1 && typeof args[0] === 'string' ? `${method}\0${args[0]}` : `${method}\0${JSON.stringify(args)}`;
}

function statOf(path) {
  try {
    const info = statSync(path);
    return info.isFile() ? [info.size, info.mtimeMs] : null;
  } catch { return null; }
}

function fingerprint(method, value) {
  if (method === 'readFile' && value !== undefined) return ts.sys.createHash(value);
  return Array.isArray(value) ? [...value].sort() : value ?? null;
}

function sameValue(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameResult(a, b) {
  if (!a || !b) return false;
  if ('error' in a || 'error' in b) return a.error === b.error;
  return sameValue(a.value, b.value);
}

function queryValue(method, args) {
  // JSON encodes optional undefined arguments as null; restore the API's optional arguments on replay.
  try { return { value: fingerprint(method, ts.sys[method](...args.map(value => value ?? undefined))) }; }
  catch (error) { return { error: error.code ?? String(error) }; }
}

function queryUnchanged(query, cutoffMs) {
  const { method, args, result, stat } = query;
  if (!queryMethods.includes(method) || typeof ts.sys[method] !== 'function') return false;
  if (method === 'readFile' && args.length === 1 && typeof args[0] === 'string' && !('error' in (result ?? {}))) {
    const current = statOf(args[0]);
    if (result?.value === null) return current === null && ts.sys.fileExists(args[0]) === false;
    if (current && Array.isArray(stat) && current[0] === stat[0] && current[1] === stat[1] && current[1] <= cutoffMs) {
      return true;
    }
  }
  return sameResult(queryValue(method, args), result);
}

export function typecheck(configFile = defaultConfig, { onProjectCheck } = {}) {
  configFile = resolve(configFile);
  const inventoryFile = `${configFile}.inputs.tsbuildinfo`;
  const identity = `${ts.version}:${runnerVersion}:${ts.sys.getCurrentDirectory()}`;
  const cutoffMs = Date.now() - RACY_WINDOW_MS;
  let previous;
  try { previous = JSON.parse(ts.sys.readFile(inventoryFile)); } catch {}
  // Build mode checks roots and explicit references. Record its filesystem inputs as well so imported
  // declarations, package exports and previously missing resolution candidates cannot leave a consumer stale.
  const unchanged = previous?.identity === identity && Array.isArray(previous.queries)
    && previous.queries.every(query => queryUnchanged(query, cutoffMs));
  const buildInfosValid = Array.isArray(previous?.buildInfos) && previous.buildInfos.length > 0
    && previous.buildInfos.every(path => ts.sys.fileExists(path));
  if (unchanged && previous.ok === true && buildInfosValid) return [];

  const queries = new Map(unchanged ? previous.queries.map(query => [keyOf(query.method, query.args), query]) : []);
  const buildInfos = new Set();
  const readHashCache = new Map();
  const system = { ...ts.sys };
  for (const method of queryMethods) {
    if (!ts.sys[method]) continue;
    system[method] = (...args) => {
      const path = String(args[0]);
      const isBuildInfo = path.endsWith('.tsbuildinfo');
      if (isBuildInfo && method === 'readFile') buildInfos.add(path);
      const key = isBuildInfo ? '' : keyOf(method, args);
      try {
        const value = ts.sys[method](...args);
        if (!isBuildInfo) {
          let resultValue;
          let stat;
          if (method === 'readFile' && args.length === 1 && typeof args[0] === 'string') {
            if (value !== undefined) {
              resultValue = readHashCache.get(path);
              if (resultValue === undefined) {
                resultValue = ts.sys.createHash(value);
                readHashCache.set(path, resultValue);
              }
              stat = statOf(path) ?? undefined;
            } else {
              resultValue = null;
            }
          } else {
            resultValue = fingerprint(method, value);
          }
          const entry = { method, args, result: { value: resultValue } };
          if (stat) entry.stat = stat;
          queries.set(key, entry);
        }
        return value;
      } catch (error) {
        if (!isBuildInfo) queries.set(key, { method, args, result: { error: error.code ?? String(error) } });
        throw error;
      }
    };
  }
  const origWriteFile = ts.sys.writeFile;
  if (origWriteFile) {
    system.writeFile = (path, data, writeByteOrderMark) => {
      if (path.endsWith('.tsbuildinfo')) buildInfos.add(path);
      return origWriteFile(path, data, writeByteOrderMark);
    };
  }
  const diagnostics = [];
  const host = ts.createSolutionBuilderHost(system, undefined, diagnostic => diagnostics.push(diagnostic));
  host.afterProgramEmitAndDiagnostics = program => onProjectCheck?.(program.getCompilerOptions().configFilePath);
  ts.createSolutionBuilder(host, [configFile], { incremental: true, force: !unchanged }).build();
  const sorted = ts.sortAndDeduplicateDiagnostics(diagnostics);
  const ok = sorted.length === 0;
  if (!unchanged || previous?.ok !== ok || !buildInfosValid) {
    ts.sys.writeFile(inventoryFile, JSON.stringify({ identity, ok, buildInfos: [...buildInfos].sort(), queries: [...queries.values()] }));
  }
  return sorted;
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
