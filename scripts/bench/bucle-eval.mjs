#!/usr/bin/env node
/**
 * Evaluador unificado para el bucle de optimizacion extrema de la extension de Browsen.
 *
 * Inspirado en el patron de `certeza/herramientas/bucle_eval.py`:
 *   - 3 perfiles: `micro` (~4-6 s), `rapido` (~15-20 s), `completo` (~60-120 s con Chrome real).
 *   - Veredicto estricto ACEPTADO (exit 0) / RECHAZADO (exit 1) al usar --comparar.
 *   - Ratcheting de linea base con --guardar-base y bitacora JSONL con --anotar-historial.
 *   - Salvavidas --snapshot / --restore para iterar sin ejecutar nunca `git checkout -- .`
 *     cuando hay trabajo sin commit en el arbol.
 *
 * Uso:
 *   node scripts/bench/bucle-eval.mjs --perfil micro
 *   node scripts/bench/bucle-eval.mjs --perfil rapido --guardar-base .benchmarks/bucle-baseline-rapido.json
 *   node scripts/bench/bucle-eval.mjs --perfil rapido --comparar .benchmarks/bucle-baseline-rapido.json --anotar-historial "iter-1: ..."
 *   node scripts/bench/bucle-eval.mjs --snapshot
 *   node scripts/bench/bucle-eval.mjs --restore
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, cpSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect as netConnect, createServer as netCreateServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { gzipSync } from 'node:zlib';
import { estimateTextTokens } from './token-metrics.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const EXT_ROOT = path.join(REPO_ROOT, 'packages/browser-extension');
const BENCH_DIR = path.join(REPO_ROOT, '.benchmarks');
const HISTORIAL_PATH = path.join(BENCH_DIR, 'bucle-historial.jsonl');
const SNAPSHOT_DIR = path.join(BENCH_DIR, 'wip-snapshot');

const extRequire = createRequire(path.join(EXT_ROOT, 'package.json'));

// ---------------------------------------------------------------------------
// Reglas de decision ACEPTADO / RECHAZADO
// ---------------------------------------------------------------------------
// dir:
//   - "min": menor es mejor (regresion si actual > base + tol)
//   - "max": mayor es mejor (regresion si actual < base - tol)
//   - "bool_true": debe ser estrictamente true
//   - "eq_zero": debe ser estrictamente 0
// hardMax: limite absoluto innegociable aunque base estuviera cerca.
const REGLAS = {
  // Pesos de bundle (tolerancia 0 en bytes: cada byte cuenta; tope duro 220 KB en SW)
  'bundle.service_worker_bytes': { dir: 'min', rel: 0.0, abs: 0, hardMax: 220_000 },
  'bundle.service_worker_gzip_bytes': { dir: 'min', rel: 0.01, abs: 128 },
  'bundle.page_scripts_bytes': { dir: 'min', rel: 0.0, abs: 0 },
  'bundle.permissions_rules_bytes': { dir: 'min', rel: 0.0, abs: 0 },
  'bundle.popup_js_bytes': { dir: 'min', rel: 0.01, abs: 128 },
  'bundle.rolldown_ms': { dir: 'min', rel: 0.25, abs: 80 },
  'bundle.sw_compile_ms': { dir: 'min', rel: 0.25, abs: 6 },

  // Microbenchmarks CPU (p25 de 9 rondas + banda anti-ruido Windows para evitar falsos rechazos)
  'cpu.redact_clean_ms': { dir: 'min', rel: 0.20, abs: 3.0 },
  'cpu.redact_secrets_ms': { dir: 'min', rel: 0.20, abs: 3.0 },
  'cpu.tree_normalize_ms': { dir: 'min', rel: 0.20, abs: 3.0 },
  'cpu.tree_read_5k_ms': { dir: 'min', rel: 0.20, abs: 4.0 },
  'cpu.permissions_classify_ms': { dir: 'min', rel: 0.20, abs: 2.5 },
  'cpu.screenshot_bounds_ms': { dir: 'min', rel: 0.20, abs: 3.0 },
  'cpu.network_shape_ms': { dir: 'min', rel: 0.20, abs: 25.0 },
  'cpu.screencast_dispatch_ms': { dir: 'min', rel: 0.20, abs: 2.0 },
  'cpu.viewer_hub_60frames_ms': { dir: 'min', rel: 0.25, abs: 1.5 },

  // Conteos deterministas de CDP y chrome.storage (0% ruido -> tolerancia 0!)
  'io.cdp_cmds_tree_3frames': { dir: 'min', rel: 0.0, abs: 0 },
  'io.cdp_cmds_tree_noisy_frames': { dir: 'min', rel: 0.0, abs: 0 },
  'io.storage_reads_perm10': { dir: 'min', rel: 0.0, abs: 0 },
  'io.storage_reads_spaces10': { dir: 'min', rel: 0.0, abs: 0 },
  'io.wait_load_complete_ms': { dir: 'min', rel: 0.15, abs: 12 },
  'io.native_framing_1mb_ms': { dir: 'min', rel: 0.25, abs: 2.5 },
  'io.native_framing_500_small_ms': { dir: 'min', rel: 0.25, abs: 2.5 },

  // Puente / CLI / MCP (latencias reales de punta a punta)
  'bridge.cli_status_wall_ms': { dir: 'min', rel: 0.25, abs: 80 },
  'bridge.mcp_cold_start_ms': { dir: 'min', rel: 0.25, abs: 40 },
  'bridge.mcp_dispatch_p50_ms': { dir: 'min', rel: 0.25, abs: 0.5 },
  'bridge.mcp_dispatch_p95_ms': { dir: 'min', rel: 0.30, abs: 1.5 },
  'bridge.ipc_roundtrip_p50_ms': { dir: 'min', rel: 0.25, abs: 0.5 },
  'bridge.ipc_roundtrip_p95_ms': { dir: 'min', rel: 0.30, abs: 1.5 },

  // Eficiencia de tokens MCP y salida de paginas (determinista -> tolerancia 0!)
  'tokens.catalog_interactive_bpe': { dir: 'min', rel: 0.0, abs: 0 },
  'tokens.catalog_strict_read_bpe': { dir: 'min', rel: 0.0, abs: 0 },
  'tokens.tree_heavy_page_bpe': { dir: 'min', rel: 0.0, abs: 0 },

  // Memoria / higiene de fugas
  'memoria.watch_requests_leak': { dir: 'min', rel: 0.0, abs: 0 },
  'memoria.viewer_backpressure_leak': { dir: 'eq_zero' },
  'memoria.cli_mcp_rss_mb': { dir: 'min', rel: 0.12, abs: 5.0 },
  'memoria.native_host_rss_mb': { dir: 'min', rel: 0.12, abs: 5.0 },

  // Integridad (perfil rapido y completo)
  'integridad.build_chrome_ok': { dir: 'bool_true' },
  'integridad.audit_stores_ok': { dir: 'bool_true' },
  'integridad.typecheck_errors': { dir: 'min', rel: 0.0, abs: 0 },
  'integridad.typecheck_ms': { dir: 'min', rel: 0.25, abs: 2500 },
  'integridad.ext_tests_pass': { dir: 'max', rel: 0.0, abs: 0 },
  'integridad.ext_tests_fail': { dir: 'min', rel: 0.0, abs: 0 },

  // Perfil completo (monorepo + Chrome real en segundo plano)
  'integridad.all_tests_pass': { dir: 'max', rel: 0.0, abs: 0 },
  'integridad.all_tests_fail': { dir: 'min', rel: 0.0, abs: 0 },
  'real.focus_theft_count': { dir: 'eq_zero' },
  'real.dialog_hangs': { dir: 'eq_zero' },
  'real.fixtures_passed': { dir: 'max', rel: 0.0, abs: 0 },
  'real.tree_simple_p50_ms': { dir: 'min', rel: 0.20, abs: 15 },
  'real.tree_heavy_5k_ms': { dir: 'min', rel: 0.20, abs: 40 },
  'real.run_find_5steps_ms': { dir: 'min', rel: 0.20, abs: 60 },
  'real.tables_extract_ms': { dir: 'min', rel: 0.20, abs: 25 },
  'real.timings_extract_ms': { dir: 'min', rel: 0.20, abs: 20 },
};

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const opts = {
    perfil: 'rapido',
    comparar: null,
    guardarBase: null,
    anotarHistorial: null,
    json: false,
    snapshot: false,
    restore: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--perfil') opts.perfil = argv[++i] || 'rapido';
    else if (a === '--comparar') opts.comparar = argv[++i] || null;
    else if (a === '--guardar-base') opts.guardarBase = argv[++i] || null;
    else if (a === '--anotar-historial') opts.anotarHistorial = argv[++i] || '';
    else if (a === '--json') opts.json = true;
    else if (a === '--snapshot') opts.snapshot = true;
    else if (a === '--restore') opts.restore = true;
    else if (a === '-h' || a === '--help') {
      console.log(
        'Uso: node scripts/bench/bucle-eval.mjs [--perfil micro|rapido|completo] ' +
        '[--comparar <json>] [--guardar-base <json>] [--anotar-historial "<nota>"] [--json] [--snapshot|--restore]',
      );
      process.exit(0);
    }
  }
  if (!['micro', 'rapido', 'completo'].includes(opts.perfil)) {
    throw new Error(`Perfil invalido: ${opts.perfil} (usa micro, rapido o completo)`);
  }
  return opts;
}

function round(n, digits = 3) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function p25(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length * 0.25)];
}

function pct(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))));
  return round(sorted[idx], 3);
}

function measureMedianMs(fn, { warmup = 3, runs = 9 } = {}) {
  for (let i = 0; i < warmup; i++) fn();
  const times = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  return round(p25(times), 3);
}

async function measureMedianAsyncMs(fn, { warmup = 2, runs = 7 } = {}) {
  for (let i = 0; i < warmup; i++) await fn();
  const times = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    await fn();
    times.push(performance.now() - t0);
  }
  return round(p25(times), 3);
}

function gitInfo() {
  try {
    const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true,
    }).trim();
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true,
    }).trim();
    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true,
    });
    const dirtyCount = status ? status.trim().split('\n').filter(Boolean).length : 0;
    return { commit, branch, sucio: dirtyCount > 0, archivos_sucios: dirtyCount };
  } catch {
    return { commit: 'unknown', branch: 'unknown', sucio: false, archivos_sucios: 0 };
  }
}

// ---------------------------------------------------------------------------
// Salvavidas --snapshot / --restore (protege el WIP sin tocar git)
// ---------------------------------------------------------------------------
const SNAPSHOT_TARGETS = [
  'packages/browser-extension/src',
  'packages/browser-extension/scripts',
  'packages/browser-extension/test',
  'packages/browser-extension/manifest.chrome.json',
  'packages/browser-extension/manifest.firefox.json',
];

function doSnapshot() {
  mkdirSync(BENCH_DIR, { recursive: true });
  rmSync(SNAPSHOT_DIR, { recursive: true, force: true });
  mkdirSync(SNAPSHOT_DIR, { recursive: true });
  for (const rel of SNAPSHOT_TARGETS) {
    const src = path.join(REPO_ROOT, rel);
    if (!existsSync(src)) continue;
    const dst = path.join(SNAPSHOT_DIR, rel);
    mkdirSync(path.dirname(dst), { recursive: true });
    cpSync(src, dst, { recursive: true });
  }
  writeFileSync(
    path.join(SNAPSHOT_DIR, 'meta.json'),
    JSON.stringify({ fecha: new Date().toISOString(), ...gitInfo(), targets: SNAPSHOT_TARGETS }, null, 2),
  );
  console.log(`Snapshot guardado en ${SNAPSHOT_DIR}`);
}

function doRestore() {
  if (!existsSync(path.join(SNAPSHOT_DIR, 'meta.json'))) {
    console.error(`No existe snapshot en ${SNAPSHOT_DIR}. Ejecuta --snapshot primero.`);
    process.exit(1);
  }
  for (const rel of SNAPSHOT_TARGETS) {
    const snap = path.join(SNAPSHOT_DIR, rel);
    const dst = path.join(REPO_ROOT, rel);
    if (!existsSync(snap)) continue;
    if (existsSync(dst)) rmSync(dst, { recursive: true, force: true });
    mkdirSync(path.dirname(dst), { recursive: true });
    cpSync(snap, dst, { recursive: true });
  }
  console.log(`Restaurado desde ${SNAPSHOT_DIR}`);
}

// ---------------------------------------------------------------------------
// Suite 1: Bundle & Compilacion (Rolldown en memoria)
// ---------------------------------------------------------------------------
async function measureBundle() {
  const { rolldown } = await import(pathToFileURL(extRequire.resolve('rolldown')).href);
  const { buildPageScripts } = await import(pathToFileURL(path.join(EXT_ROOT, 'scripts/page-scripts.mjs')).href);
  const { buildPermissionRulesJson } = await import(pathToFileURL(path.join(EXT_ROOT, 'scripts/permission-rules.mjs')).href);

  const t0 = performance.now();
  const bundle = await rolldown({
    cwd: EXT_ROOT,
    input: {
      'mv3/service-worker': './src/mv3/service-worker.ts',
      'popup/popup': './src/popup/popup.ts',
      'log/log': './src/log/log.ts',
    },
    platform: 'browser',
    treeshake: { moduleSideEffects: false },
    tsconfig: path.join(EXT_ROOT, 'tsconfig.build.json'),
  });

  let swCode = '';
  let popupCode = '';
  let logCode = '';
  let topModules = [];
  try {
    const out = await bundle.generate({
      format: 'esm',
      comments: false,
      minify: { compress: true, mangle: { toplevel: true } },
    });
    for (const item of out.output) {
      if (item.type !== 'chunk') continue;
      if (item.fileName === 'mv3/service-worker.js') {
        swCode = item.code;
        topModules = Object.entries(item.modules || {})
          .map(([id, info]) => ({
            modulo: path.relative(REPO_ROOT, id).replaceAll('\\', '/'),
            rendered_chars: info.renderedLength ?? 0,
          }))
          .sort((a, b) => b.rendered_chars - a.rendered_chars)
          .slice(0, 12);
      } else if (item.fileName === 'popup/popup.js') {
        popupCode = item.code;
      } else if (item.fileName === 'log/log.js') {
        logCode = item.code;
      }
    }
  } finally {
    await bundle.close();
  }
  const rolldownMs = round(performance.now() - t0, 2);

  const pageScriptsJson = JSON.stringify(await buildPageScripts(EXT_ROOT));
  const permRulesJson = JSON.stringify(await buildPermissionRulesJson(EXT_ROOT));

  // Tiempo de parseo/compilacion V8 del service worker (sin ejecutarlo).
  // Prefijo unico por corrida para evitar que V8 reutilice la cache de compilacion por cadena identica.
  const compilable = swCode.replace(/export\s*\{[^}]*\};?\s*$/, '');
  let compileRun = 0;
  const swCompileMs = measureMedianMs(() => {
    compileRun += 1;
    // eslint-disable-next-line no-new
    new vm.Script(`/*run-${compileRun}*/\n${compilable}`, { filename: `service-worker-${compileRun}.js` });
  }, { warmup: 1, runs: 5 });

  return {
    bundle: {
      service_worker_bytes: Buffer.byteLength(swCode, 'utf8'),
      service_worker_gzip_bytes: gzipSync(swCode, { level: 9 }).byteLength,
      page_scripts_bytes: Buffer.byteLength(pageScriptsJson, 'utf8'),
      permissions_rules_bytes: Buffer.byteLength(permRulesJson, 'utf8'),
      popup_js_bytes: Buffer.byteLength(popupCode, 'utf8'),
      log_js_bytes: Buffer.byteLength(logCode, 'utf8'),
      rolldown_ms: rolldownMs,
      sw_compile_ms: swCompileMs,
    },
    bundle_top_modules: topModules,
    permRulesRaw: JSON.parse(permRulesJson),
  };
}

// ---------------------------------------------------------------------------
// Suite 2: Microbenchmarks CPU + Contadores deterministas I/O/CDP + Memoria
// Compila un harness efimero con Rolldown sobre el codigo TS REAL de src/mv3/
// ---------------------------------------------------------------------------
async function measureMicroAndIO(permRulesRaw) {
  const { rolldown } = await import(pathToFileURL(extRequire.resolve('rolldown')).href);
  const tmpDir = path.join(os.tmpdir(), `browsen-bucle-${process.pid}-${Date.now()}`);
  mkdirSync(tmpDir, { recursive: true });
  const entryPath = path.join(tmpDir, 'entry.ts');
  const outPath = path.join(tmpDir, 'bundle.mjs');

  const mv3 = (file) => path.join(EXT_ROOT, 'src/mv3', file).replaceAll('\\', '/');
  writeFileSync(
    entryPath,
    `
export { redactSensitiveText, isSensitiveValue, isSecretName } from '${mv3('redact-sensitive.ts')}';
export { normalizeName, readPageTree, invalidateTreeCache } from '${mv3('page-tree.ts')}';
export { compilePermissionRules, ensurePermissionRules } from '${mv3('permission-rules.ts')}';
export { isDelicate, classifyAction, readLevel } from '${mv3('permissions.ts')}';
export { contentBounds } from '${mv3('page-screenshot.ts')}';
export { shapeBody, redactJson } from '${mv3('page-network.ts')}';
export { acquireScreencast, clearTabScreencast } from '${mv3('screencast-mux.ts')}';
export { watchRequests, tabRequestStarts } from '${mv3('cdp-session.ts')}';
export { isOwnedAgentTab } from '${mv3('spaces.ts')}';
export { runSteps } from '${mv3('run-steps.ts')}';
`,
    'utf8',
  );

  let mod;
  try {
    const b = await rolldown({
      cwd: EXT_ROOT,
      input: entryPath,
      platform: 'browser',
      tsconfig: path.join(EXT_ROOT, 'tsconfig.build.json'),
    });
    try {
      await b.write({ file: outPath, format: 'esm' });
    } finally {
      await b.close();
    }

    // Instala mock instrumentado de `chrome.*` antes de importar/ejecutar
    const counters = {
      cdpSend: 0,
      storageLocalGet: 0,
      storageSessionGet: 0,
      tabsGet: 0,
    };
    const debuggerListeners = new Set();
    const webReqBefore = new Set();
    const webReqDone = new Set();
    const webReqErr = new Set();
    const tabRemovedListeners = new Set();
    const storageState = {
      local: { permissionLevel: 'ask_sensitive' },
      session: {
        agentSpaces: { groups: [10], tabs: [1, 2, 3] },
        browsenRefCounters: {},
      },
    };

    let cdpResponder = async () => ({});

    globalThis.chrome = {
      runtime: {
        getURL: (p) => `chrome-extension://bench/${p}`,
        lastError: undefined,
      },
      storage: {
        local: {
          get: async (keys) => {
            counters.storageLocalGet += 1;
            if (keys === null || keys === undefined) return { ...storageState.local };
            if (typeof keys === 'string') return { [keys]: storageState.local[keys] };
            const res = {};
            for (const k of Array.isArray(keys) ? keys : Object.keys(keys)) {
              if (k in storageState.local) res[k] = storageState.local[k];
            }
            return res;
          },
          set: async (obj) => { Object.assign(storageState.local, obj); },
          remove: async (k) => { delete storageState.local[k]; },
        },
        session: {
          get: async (keys) => {
            counters.storageSessionGet += 1;
            if (keys === null || keys === undefined) return { ...storageState.session };
            if (typeof keys === 'string') return { [keys]: storageState.session[keys] };
            const res = {};
            for (const k of Array.isArray(keys) ? keys : Object.keys(keys)) {
              if (k in storageState.session) res[k] = storageState.session[k];
            }
            return res;
          },
          set: async (obj) => { Object.assign(storageState.session, obj); },
          remove: async (k) => { delete storageState.session[k]; },
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
      tabs: {
        get: async (id) => {
          counters.tabsGet += 1;
          return { id, url: 'https://example.test/dashboard', title: 'Dashboard', groupId: 10, windowId: 1, active: false };
        },
        query: async () => [],
        onRemoved: {
          addListener: (fn) => tabRemovedListeners.add(fn),
          removeListener: (fn) => tabRemovedListeners.delete(fn),
        },
        onUpdated: { addListener: () => {}, removeListener: () => {} },
      },
      tabGroups: {
        query: async () => [{ id: 10, title: 'Browsen · agente', windowId: 1 }],
        onRemoved: { addListener: () => {}, removeListener: () => {} },
      },
      webNavigation: {
        onCommitted: { addListener: () => {}, removeListener: () => {} },
      },
      webRequest: {
        onBeforeRequest: { addListener: (fn) => webReqBefore.add(fn), removeListener: (fn) => webReqBefore.delete(fn) },
        onCompleted: { addListener: (fn) => webReqDone.add(fn), removeListener: (fn) => webReqDone.delete(fn) },
        onErrorOccurred: { addListener: (fn) => webReqErr.add(fn), removeListener: (fn) => webReqErr.delete(fn) },
      },
      debugger: {
        onEvent: {
          addListener: (fn) => debuggerListeners.add(fn),
          removeListener: (fn) => debuggerListeners.delete(fn),
        },
        onDetach: { addListener: () => {}, removeListener: () => {} },
        sendCommand: async (target, method, params) => {
          counters.cdpSend += 1;
          return cdpResponder(target, method, params);
        },
      },
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, ...rest) => {
      if (String(url).includes('permissions-rules.json')) {
        return { ok: true, json: async () => permRulesRaw };
      }
      return origFetch(url, ...rest);
    };

    try {
      mod = await import(pathToFileURL(outPath).href);
      await mod.ensurePermissionRules();

      // ---- 2A. CPU: redactSensitiveText (limpios vs secretos) ----
      const cleanSamples = Array.from({ length: 2000 }, (_, i) =>
        i % 3 === 0
          ? `Pedido numero ${1000 + i} enviado correctamente al almacen central`
          : i % 3 === 1
            ? `Guardar cambios de configuracion en panel principal (${i})`
            : `Menu de navegacion · Productos · Precios · Documentacion tecnica`,
      );
      const redact_clean_ms = measureMedianMs(() => {
        for (let i = 0; i < cleanSamples.length; i++) mod.redactSensitiveText(cleanSamples[i]);
      });

      const secretSamples = Array.from({ length: 1000 }, (_, i) =>
        i % 4 === 0
          ? `Contacto usuario${i}@empresa.es con token Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig${i}`
          : i % 4 === 1
            ? `IBAN ES91 2100 0418 4502 0005 1332 y DNI 12345678Z para factura #${i}`
            : i % 4 === 2
              ? `https://api.example.com/v1/items?access_token=ghp_1234567890abcdef1234567890abcdef1234&page=${i}`
              : `api_key="sk_live_abcdefghijklmnopqrstuvwx${i}" tarjeta 4532 0151 1283 0366`,
      );
      const redact_secrets_ms = measureMedianMs(() => {
        for (let i = 0; i < secretSamples.length; i++) mod.redactSensitiveText(secretSamples[i]);
      });

      // ---- 2B. CPU: normalizeName ----
      const labelSamples = Array.from({ length: 10000 }, (_, i) =>
        i % 2 === 0 ? `  Confirmar   envío rápido Nº ${i}  ` : `Löschen / Supprimer l'élément #${i}`,
      );
      const tree_normalize_ms = measureMedianMs(() => {
        for (let i = 0; i < labelSamples.length; i++) mod.normalizeName(labelSamples[i]);
      });

      // ---- 2C. CPU + I/O: readPageTree con arbol sintetico de 5,000 nodos y 3 frames ----
      function makeAxNodes(count, offset) {
        const nodes = [{
          nodeId: `r${offset}`,
          role: { value: 'RootWebArea' },
          name: { value: `Pagina de prueba ${offset}` },
          childIds: [],
          backendDOMNodeId: offset + 1,
        }];
        const roles = ['button', 'link', 'textbox', 'StaticText', 'heading', 'listitem', 'checkbox'];
        for (let i = 1; i < count; i++) {
          const role = roles[i % roles.length];
          const id = `n${offset}_${i}`;
          nodes[0].childIds.push(id);
          nodes.push({
            nodeId: id,
            parentId: `r${offset}`,
            role: { value: role },
            name: { value: role === 'StaticText' ? `Texto descriptivo del bloque ${i}` : `Acción rápida ${i}` },
            ...(role === 'textbox' ? { value: { value: `valor-${i}` } } : {}),
            ...(role === 'checkbox' ? { properties: [{ name: 'checked', value: { value: i % 2 === 0 } }] } : {}),
            backendDOMNodeId: offset + i + 10,
          });
        }
        return nodes;
      }

      const mainAx = makeAxNodes(4600, 10000);
      const sub1Ax = makeAxNodes(200, 30000);
      const sub2Ax = makeAxNodes(200, 40000);

      cdpResponder = async (_target, method, params) => {
        if (method === 'Page.getFrameTree') {
          return {
            frameTree: {
              frame: { id: 'F_MAIN', url: 'https://example.test/dashboard', loaderId: 'L1' },
              childFrames: [
                { frame: { id: 'F_SUB1', url: 'https://example.test/widget-a', loaderId: 'L2' } },
                { frame: { id: 'F_SUB2', url: 'https://example.test/widget-b', loaderId: 'L3' } },
              ],
            },
          };
        }
        if (method === 'Accessibility.getFullAXTree') {
          const fid = params?.frameId;
          if (fid === 'F_SUB1') return { nodes: sub1Ax };
          if (fid === 'F_SUB2') return { nodes: sub2Ax };
          return { nodes: mainAx };
        }
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 };
        if (method === 'Runtime.evaluate') return { result: { value: [] } };
        return {};
      };

      const makeSession = (tabId = 1) => ({
        tabId,
        root: { tabId },
        children: new Map(),
        inflight: new Map(),
        signal: new AbortController().signal,
        navSeq: 1,
        check: () => {},
        remaining: () => 15_000,
      });

      // Conteo exacto de comandos CDP para 1 readPageTree completo con 3 frames (sin truncado)
      const main3f = makeAxNodes(200, 1000);
      const sub1_3f = makeAxNodes(100, 2000);
      const sub2_3f = makeAxNodes(100, 3000);
      let useSmall3f = true;
      cdpResponder = async (_target, method, params) => {
        if (method === 'Page.getFrameTree') {
          return {
            frameTree: {
              frame: { id: 'F_MAIN', url: 'https://example.test/dashboard', loaderId: 'L1' },
              childFrames: [
                { frame: { id: 'F_SUB1', url: 'https://example.test/widget-a', loaderId: 'L2' } },
                { frame: { id: 'F_SUB2', url: 'https://example.test/widget-b', loaderId: 'L3' } },
              ],
            },
          };
        }
        if (method === 'Accessibility.getFullAXTree') {
          const fid = params?.frameId;
          if (useSmall3f) {
            if (fid === 'F_SUB1') return { nodes: sub1_3f };
            if (fid === 'F_SUB2') return { nodes: sub2_3f };
            return { nodes: main3f };
          }
          if (fid === 'F_SUB1') return { nodes: sub1Ax };
          if (fid === 'F_SUB2') return { nodes: sub2Ax };
          return { nodes: mainAx };
        }
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 };
        if (method === 'Runtime.evaluate') return { result: { value: [] } };
        return {};
      };

      mod.invalidateTreeCache(1);
      counters.cdpSend = 0;
      await mod.readPageTree(makeSession(1), { maxChars: 100_000 });
      const cdp_cmds_tree_3frames = counters.cdpSend;

      // Latencia mediana CPU de readPageTree 5k nodos (invalidando cache cada ronda)
      useSmall3f = false;
      const tree_read_5k_ms = await measureMedianAsyncMs(async () => {
        mod.invalidateTreeCache(1);
        await mod.readPageTree(makeSession(1), { maxChars: 100_000 });
      }, { warmup: 2, runs: 7 });

      // Pagina pesada realista con anuncios/trackers/iframes vacios cross-origin (CDP + tokens)
      const adAx = makeAxNodes(45, 9000);
      const emptyAx = [{ nodeId: 'e0', role: { value: 'RootWebArea' }, name: { value: '' }, childIds: [] }];
      cdpResponder = async (_target, method, params) => {
        if (method === 'Page.getFrameTree') {
          return {
            frameTree: {
              frame: { id: 'F_MAIN', url: 'https://shop.example.test/checkout', loaderId: 'L1' },
              childFrames: [
                { frame: { id: 'F_SUB1', url: 'https://shop.example.test/cart-widget', loaderId: 'L2' } },
                { frame: { id: 'F_AD1', url: 'https://googleads.g.doubleclick.net/pagead/ads?client=ca-pub-1', loaderId: 'L3' } },
                { frame: { id: 'F_AD2', url: 'https://tpc.googlesyndication.com/safeframe/1-0-40/html/container.html', loaderId: 'L4' } },
                { frame: { id: 'F_TRK1', url: 'https://www.googletagmanager.com/ns.html?id=GTM-XYZ', loaderId: 'L5' } },
                { frame: { id: 'F_TRK2', url: 'https://connect.facebook.net/en_US/sdk.html', loaderId: 'L6' } },
                { frame: { id: 'F_BLANK1', url: 'about:blank', loaderId: 'L7' } },
                { frame: { id: 'F_BLANK2', url: 'about:blank', loaderId: 'L8' } },
              ],
            },
          };
        }
        if (method === 'Accessibility.getFullAXTree') {
          const fid = params?.frameId;
          if (fid === 'F_MAIN') return { nodes: main3f };
          if (fid === 'F_SUB1') return { nodes: sub1_3f };
          if (fid === 'F_AD1' || fid === 'F_AD2') return { nodes: adAx };
          return { nodes: emptyAx };
        }
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 };
        if (method === 'Runtime.evaluate') return { result: { value: [] } };
        return {};
      };
      mod.invalidateTreeCache(1);
      counters.cdpSend = 0;
      const noisyTreeRes = await mod.readPageTree(makeSession(1), { maxChars: 100_000 });
      const cdp_cmds_tree_noisy_frames = counters.cdpSend;
      const noisyTreeText = typeof noisyTreeRes === 'string'
        ? noisyTreeRes
        : (typeof noisyTreeRes?.tree === 'string' ? noisyTreeRes.tree : JSON.stringify(noisyTreeRes));
      const tree_heavy_page_bpe = estimateTextTokens(noisyTreeText).bpeEst;

      // ---- 2D. CPU: permissions classify + isDelicate ----
      const permLabels = [
        ['button', 'Delete account permanently', 'https://app.example.com/settings'],
        ['button', 'Enviar transferencia bancaria', 'https://bank.example.com/pay'],
        ['button', 'Accept all cookies', 'https://news.example.com/'],
        ['button', 'Siguiente página', 'https://shop.example.com/search'],
        ['link', 'Authorize OAuth app', 'https://id.example.com/oauth/authorize?client_id=abc&response_type=code'],
        ['button', 'Eliminar definitivamente', 'https://app.example.com/billing'],
        ['button', 'Guardar borrador', 'https://docs.example.com/edit'],
        ['tool', 'delete_all_records', 'https://app.example.com/tools'],
      ];
      const permissions_classify_ms = measureMedianMs(() => {
        for (let r = 0; r < 250; r++) {
          for (let i = 0; i < permLabels.length; i++) {
            const [role, name, url] = permLabels[i];
            mod.isDelicate(role, name, false);
            mod.classifyAction(url, role, name);
          }
        }
      });

      // ---- 2E. CPU: screenshot contentBounds sobre 1920x1080 ----
      const W = 1920, H = 1080;
      const rgba = new Uint8Array(W * H * 4);
      rgba.fill(255); // fondo blanco
      // Caja de contenido central (40% del area)
      for (let y = 260; y < 820; y++) {
        for (let x = 420; x < 1500; x += 7) {
          const idx = (y * W + x) * 4;
          rgba[idx] = 20; rgba[idx + 1] = 40; rgba[idx + 2] = 90;
        }
      }
      const screenshot_bounds_ms = measureMedianMs(() => {
        const box = mod.contentBounds(rgba, W, H);
        if (!box) throw new Error('Expected contentBounds box');
      }, { warmup: 2, runs: 7 });

      // ---- 2F. CPU: page-network shapeBody + redactJson sobre 250 KB JSON ----
      const bigJson = JSON.stringify({
        items: Array.from({ length: 1200 }, (_, i) => ({
          id: i,
          title: `Articulo de catalogo numero ${i} con descripcion estandar`,
          email: i % 25 === 0 ? `user${i}@example.org` : `public-${i}`,
          api_token: i % 50 === 0 ? 'secret_value_123456' : undefined,
          price: 19.99 + (i % 100),
          tags: ['uno', 'dos', 'tres'],
        })),
      });
      const network_shape_ms = measureMedianMs(() => {
        for (let i = 0; i < 15; i++) mod.shapeBody(bigJson, 80_000);
      }, { warmup: 1, runs: 5 });

      // ---- 2G. CPU: screencast-mux dispatch 5,000 frames ----
      cdpResponder = async () => ({});
      let receivedFrames = 0;
      const releaseCast = await mod.acquireScreencast({ tabId: 77 }, {
        id: 'viewer',
        maxWidth: 1280,
        maxHeight: 720,
        quality: 75,
        autoAck: true,
        onFrame: () => { receivedFrames += 1; },
      });
      const fakeFrame = { data: 'AAAA', sessionId: 1, metadata: { deviceWidth: 1280, deviceHeight: 720 } };
      const screencast_dispatch_ms = measureMedianMs(() => {
        for (let i = 0; i < 5000; i++) {
          fakeFrame.sessionId = i;
          for (const fn of debuggerListeners) fn({ tabId: 77 }, 'Page.screencastFrame', fakeFrame);
        }
      }, { warmup: 1, runs: 5 });
      await releaseCast();
      mod.clearTabScreencast(77);

      // ---- 2H. I/O determinista: storage reads en readLevel() y isOwnedAgentTab() ----
      counters.storageLocalGet = 0;
      for (let i = 0; i < 10; i++) await mod.readLevel();
      const storage_reads_perm10 = counters.storageLocalGet;

      counters.storageSessionGet = 0;
      for (let i = 0; i < 10; i++) await mod.isOwnedAgentTab(1);
      const storage_reads_spaces10 = counters.storageSessionGet;

      // ---- 2I. I/O: wait({ load: true }) cuando document.readyState ya es 'complete' ----
      cdpResponder = async (_target, method) => {
        if (method === 'Runtime.evaluate') return { result: { value: 'complete' } };
        return {};
      };
      const wait_load_complete_ms = await measureMedianAsyncMs(async () => {
        await mod.runSteps(makeSession(1), { steps: [{ do: 'wait', load: true }] });
      }, { warmup: 0, runs: 3 });

      // ---- 2J. Memoria: fuga en watchRequests / tabRequestStarts ----
      mod.watchRequests();
      for (let tabId = 1000; tabId < 1050; tabId++) {
        for (let r = 0; r < 4; r++) {
          const req = { tabId, requestId: `req-${tabId}-${r}`, type: 'xmlhttprequest', url: 'https://example.test/api' };
          for (const fn of webReqBefore) fn(req);
          // La mitad termina normal; la otra mitad queda colgada en pestanas que nunca cierran (o se cierran)
          if (r < 2) {
            for (const fn of webReqDone) fn(req);
          }
        }
        // Solo cerramos 30 de las 50 pestanas; 20 siguen abiertas con peticiones colgadas viejas
        if (tabId < 1030) {
          for (const fn of tabRemovedListeners) fn(tabId);
        }
      }
      let leaked = 0;
      for (let tabId = 1000; tabId < 1050; tabId++) {
        leaked += [...mod.tabRequestStarts(tabId)].length;
      }

      const memMb = round(process.memoryUsage().heapUsed / (1024 * 1024), 2);

      return {
        cpu: {
          redact_clean_ms,
          redact_secrets_ms,
          tree_normalize_ms,
          tree_read_5k_ms,
          permissions_classify_ms,
          screenshot_bounds_ms,
          network_shape_ms,
          screencast_dispatch_ms,
        },
        io: {
          cdp_cmds_tree_3frames,
          cdp_cmds_tree_noisy_frames,
          storage_reads_perm10,
          storage_reads_spaces10,
          wait_load_complete_ms,
        },
        tokens: {
          tree_heavy_page_bpe,
        },
        memoria: {
          watch_requests_leak: leaked,
          micro_heap_mb: memMb,
        },
      };
    } finally {
      globalThis.fetch = origFetch;
      delete globalThis.chrome;
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Suite 2B: Monorepo completo (CLI/Bridge, MCP, Tokens, Native Host, ViewerHub)
// ---------------------------------------------------------------------------
function measureChildRssMb(importSpec) {
  const code = `import(${JSON.stringify(importSpec)}).then(() => {
    console.log(JSON.stringify({ rss: process.memoryUsage().rss / 1048576 }));
  });`;
  const res = runCmd(process.execPath, ['--input-type=module', '-e', code], REPO_ROOT, 30_000);
  if (!res.ok) return 0;
  const line = res.stdout.trim().split('\n').pop() || '';
  try {
    return round(JSON.parse(line).rss || 0, 1);
  } catch {
    return 0;
  }
}

async function measureMcpColdStartAndRss() {
  const binPath = path.join(REPO_ROOT, 'packages/cli-mcp/dist/bin.js');
  return new Promise((resolve) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, [binPath, 'mcp', '--mode', 'interactive'], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let buf = '';
    let gotInit = false;
    let done = false;
    const finish = (coldMs) => {
      if (done) return;
      done = true;
      try { child.stdin.end(); } catch {}
      try { child.kill(); } catch {}
      resolve({ mcp_cold_start_ms: round(coldMs, 1) });
    };
    const timer = setTimeout(() => finish(performance.now() - t0), 15_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 1 && !gotInit) {
            gotInit = true;
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
          } else if (msg.id === 2) {
            clearTimeout(timer);
            finish(performance.now() - t0);
          }
        } catch {}
      }
    });
    child.on('error', () => { clearTimeout(timer); finish(performance.now() - t0); });
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'bucle-eval', version: '1.0.0' } },
    }) + '\n');
  });
}

async function measureMonorepoAndBridge() {
  // 1) Arranque real de `browsen status` (mediana de 2 ejecuciones)
  const binPath = path.join(REPO_ROOT, 'packages/cli-mcp/dist/bin.js');
  const statusTimes = [];
  for (let i = 0; i < 2; i++) {
    const t0 = performance.now();
    runCmd(process.execPath, [binPath, 'status'], REPO_ROOT, 20_000);
    statusTimes.push(performance.now() - t0);
  }
  const cli_status_wall_ms = round(statusTimes.sort((a, b) => a - b)[0], 1);

  // 2) Cold start MCP real + RSS de procesos cli-mcp y native-host
  const { mcp_cold_start_ms } = await measureMcpColdStartAndRss();
  const mcpModUrl = pathToFileURL(path.join(REPO_ROOT, 'packages/cli-mcp/dist/mcp-server.js')).href;
  const nativeStdioUrl = pathToFileURL(path.join(REPO_ROOT, 'packages/native-host/dist/native-stdio.js')).href;
  const nativeTransportUrl = pathToFileURL(path.join(REPO_ROOT, 'packages/native-host/dist/transport.js')).href;
  const viewerHubUrl = pathToFileURL(path.join(REPO_ROOT, 'packages/relay-bridge/dist/viewer-hub.js')).href;

  const cli_mcp_rss_mb = measureChildRssMb(mcpModUrl);
  const native_host_rss_mb = measureChildRssMb(nativeTransportUrl);

  // 3) Catalogos MCP (tokens BPE) + overhead puro de despacho JSON-RPC (50 llamadas)
  const { createMcpServer } = await import(mcpModUrl);
  async function measureCatalog(mode) {
    const srv = createMcpServer(mode, { execute: async () => ({ ok: true, items: [1, 2, 3] }) });
    await srv.handleLine(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'bench', version: '1.0.0' } },
    }));
    await srv.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    const listReply = await srv.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }));
    const bpe = estimateTextTokens(JSON.stringify(listReply?.result || {})).bpeEst;
    return { srv, bpe };
  }
  const catInter = await measureCatalog('interactive');
  const catRead = await measureCatalog('strict_read');

  const dispatchTimes = [];
  for (let i = 0; i < 60; i++) {
    const line = JSON.stringify({
      jsonrpc: '2.0', id: 100 + i, method: 'tools/call',
      params: { name: 'browsen_tabs', arguments: {} },
    });
    const t0 = performance.now();
    await catInter.srv.handleLine(line);
    if (i >= 10) dispatchTimes.push(performance.now() - t0);
  }
  const mcp_dispatch_p50_ms = pct(dispatchTimes, 50);
  const mcp_dispatch_p95_ms = pct(dispatchTimes, 95);

  // 4) Framing nativo stdio (1 MB y 500 mensajes pequenos) + IPC loopback roundtrip
  const { readFrames, writeFrame } = await import(nativeStdioUrl);
  const bigMsg = { type: 'screenshot', data: 'A'.repeat(1_000_000), meta: { w: 1920, h: 1080 } };
  const native_framing_1mb_ms = await measureMedianAsyncMs(async () => {
    const pt = new PassThrough();
    const iter = readFrames(pt);
    const pRead = iter.next();
    await writeFrame(pt, bigMsg, 16 * 1024 * 1024);
    pt.end();
    await pRead;
  }, { warmup: 2, runs: 7 });

  const smallMsg = { type: 'cli:tool', id: 42, name: 'browsen_act', arguments: { ref: 'e12', action: 'click', text: 'Continuar' } };
  const native_framing_500_small_ms = await measureMedianAsyncMs(async () => {
    const pt = new PassThrough();
    const pReads = (async () => {
      let c = 0;
      for await (const _m of readFrames(pt)) c++;
      return c;
    })();
    for (let i = 0; i < 500; i++) await writeFrame(pt, smallMsg);
    pt.end();
    await pReads;
  }, { warmup: 1, runs: 5 });

  // IPC loopback real (TCP 127.0.0.1 con writeFrame/readFrames, 50 viajes de 4 KB)
  const ipcPayload = { type: 'tool:res', ok: true, data: 'x'.repeat(3800) };
  const ipcTimes = await new Promise((resolve, reject) => {
    const srv = netCreateServer((sock) => {
      sock.setNoDelay(true);
      (async () => {
        for await (const msg of readFrames(sock)) {
          await writeFrame(sock, msg);
        }
      })().catch(() => {});
    });
    srv.listen(0, '127.0.0.1', async () => {
      const addr = srv.address();
      const cli = netConnect({ host: '127.0.0.1', port: addr.port });
      cli.setNoDelay(true);
      const times = [];
      try {
        await new Promise((r) => cli.once('connect', r));
        const it = readFrames(cli);
        for (let i = 0; i < 60; i++) {
          const t0 = performance.now();
          await writeFrame(cli, ipcPayload);
          await it.next();
          if (i >= 10) times.push(performance.now() - t0);
        }
      } catch (err) {
        reject(err);
      } finally {
        cli.destroy();
        srv.close();
      }
      resolve(times);
    });
  });
  const ipc_roundtrip_p50_ms = pct(ipcTimes, 50);
  const ipc_roundtrip_p95_ms = pct(ipcTimes, 95);

  // 5) ViewerHub: 60 frames + backpressure bajo visor lento (sin acumular cola)
  const { ViewerHub } = await import(viewerHubUrl);
  const frameB64 = 'B'.repeat(20_000);
  const viewer_hub_60frames_ms = await measureMedianAsyncMs(async () => {
    const hub = new ViewerHub({ isPanicActive: () => false, activatePanic: () => {} });
    const extPeer = { role: 'extension', maxMode: 'interactive', messages: (async function* () {})(), send: async () => {}, close: () => {} };
    const cliPeer = { role: 'viewer', maxMode: 'interactive', messages: (async function* () {})(), send: async () => {}, close: () => {} };
    hub.registerExtension({
      peer: extPeer, browser: 'chrome', connectionId: 'c1', panicId: 'p1', viewerSupported: true,
      sendViewer: async () => {},
    });
    await hub.attachClient(cliPeer);
    hub.handleClientMessage(cliPeer, { type: 'viewer:watch', browser: 'chrome', tabId: 7, maxWidth: 1280, quality: 75 });
    for (let i = 0; i < 60; i++) {
      hub.handleExtensionPayload(extPeer, {
        kind: 'frame', tabId: 7, seq: i + 1, data: frameB64, w: 1280, h: 720, vw: 1280, vh: 720, ts: i,
      });
    }
    hub.detachClient(cliPeer);
  }, { warmup: 2, runs: 7 });

  // Backpressure con cliente bloqueado: 100 frames seguidos nunca deben acumular mas de 1 frame pendiente
  let viewer_backpressure_leak = 0;
  {
    const hub = new ViewerHub({ isPanicActive: () => false, activatePanic: () => {} });
    const extPeer = { role: 'extension', maxMode: 'interactive', messages: (async function* () {})(), send: async () => {}, close: () => {} };
    let sentFrames = 0;
    let releaseSend;
    const cliPeer = {
      role: 'viewer', maxMode: 'interactive', messages: (async function* () {})(),
      send: (msg) => {
        if (msg && msg.type === 'viewer:frame') {
          sentFrames += 1;
          return new Promise((r) => { releaseSend = r; });
        }
        return Promise.resolve();
      },
      close: () => {},
    };
    hub.registerExtension({
      peer: extPeer, browser: 'chrome', connectionId: 'c1', panicId: 'p1', viewerSupported: true,
      sendViewer: async () => {},
    });
    await hub.attachClient(cliPeer);
    hub.handleClientMessage(cliPeer, { type: 'viewer:watch', browser: 'chrome', tabId: 7, maxWidth: 1280, quality: 75 });
    for (let i = 0; i < 100; i++) {
      hub.handleExtensionPayload(extPeer, {
        kind: 'frame', tabId: 7, seq: i + 1, data: frameB64, w: 1280, h: 720, vw: 1280, vh: 720, ts: i,
      });
    }
    if (releaseSend) releaseSend();
    await new Promise((r) => setTimeout(r, 15));
    // Con drop-oldest correcto: solo debe haberse enviado 1 frame inicial + como maximo 1 ultimo frame (<= 2 total)
    viewer_backpressure_leak = Math.max(0, sentFrames - 2);
    hub.detachClient(cliPeer);
  }

  return {
    bridge: {
      cli_status_wall_ms,
      mcp_cold_start_ms,
      mcp_dispatch_p50_ms,
      mcp_dispatch_p95_ms,
      ipc_roundtrip_p50_ms,
      ipc_roundtrip_p95_ms,
    },
    tokens: {
      catalog_interactive_bpe: catInter.bpe,
      catalog_strict_read_bpe: catRead.bpe,
    },
    ioExtra: {
      native_framing_1mb_ms,
      native_framing_500_small_ms,
    },
    cpuExtra: {
      viewer_hub_60frames_ms,
    },
    memExtra: {
      viewer_backpressure_leak,
      cli_mcp_rss_mb,
      native_host_rss_mb,
    },
  };
}

// ---------------------------------------------------------------------------
// Suite 3: Integridad (build:chrome, audit:stores, typecheck, vitest extension / monorepo)
// ---------------------------------------------------------------------------
function runCmd(cmd, args, cwd = REPO_ROOT, timeoutMs = 180_000) {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 20 * 1024 * 1024,
  });
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

function parseVitestCounts(output) {
  // Ej: "Tests  2 failed | 1199 passed (1201)" o "Tests  1201 passed (1201)"
  const clean = output.replace(/\x1b\[[0-9;]*m/g, '');
  const line = clean.split('\n').reverse().find((l) => /^\s*Tests\s+/.test(l)) || '';
  const passM = line.match(/(\d+)\s+passed/);
  const failM = line.match(/(\d+)\s+failed/);
  return {
    passed: passM ? Number(passM[1]) : 0,
    failed: failM ? Number(failM[1]) : 0,
    resumen: line.trim(),
  };
}

function measureIntegrity({ fullRepo = false } = {}) {
  // 1) build:chrome real (incluye tsc -p tsconfig.build.json + rolldown + page/scripts.json + permissions-rules.json)
  const buildRes = runCmd(
    process.execPath,
    ['--import', '../../scripts/release/chrome-no-jit.mjs', 'scripts/build-chrome.mjs'],
    EXT_ROOT,
  );

  // 2) audit-stores.mjs
  const auditRes = runCmd(process.execPath, ['scripts/release/audit-stores.mjs'], REPO_ROOT);

  // 2b) typecheck completo del monorepo (errores TS y tiempo)
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const tcStart = performance.now();
  const tcRes = spawnSync(npmCmd, ['run', 'typecheck'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    shell: process.platform === 'win32',
    timeout: 180_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  const typecheck_ms = round(performance.now() - tcStart, 1);
  const tcOut = (tcRes.stdout || '') + '\n' + (tcRes.stderr || '');
  const tcMatches = tcOut.match(/error TS\d+:/g);
  const typecheck_errors = tcMatches ? tcMatches.length : (tcRes.status === 0 ? 0 : 1);

  // 3) Vitest extension
  const vitestBin = path.join(REPO_ROOT, 'node_modules/vitest/vitest.mjs');
  const extTestRes = runCmd(process.execPath, [vitestBin, 'run', 'packages/browser-extension/test'], REPO_ROOT);
  const extCounts = parseVitestCounts(extTestRes.stdout + '\n' + extTestRes.stderr);

  const out = {
    build_chrome_ok: buildRes.ok,
    audit_stores_ok: auditRes.ok,
    typecheck_ok: tcRes.status === 0 && typecheck_errors === 0,
    typecheck_errors,
    typecheck_ms,
    ext_tests_pass: extCounts.passed,
    ext_tests_fail: extCounts.failed,
    ext_tests_resumen: extCounts.resumen,
  };

  if (fullRepo) {
    const allRes = runCmd(process.execPath, [vitestBin, 'run'], REPO_ROOT, 300_000);
    const allCounts = parseVitestCounts(allRes.stdout + '\n' + allRes.stderr);
    out.all_tests_pass = allCounts.passed;
    out.all_tests_fail = allCounts.failed;
    out.all_tests_resumen = allCounts.resumen;
  }

  return out;
}

// ---------------------------------------------------------------------------
// Suite 4: Chrome real en segundo plano (solo perfil `completo`)
// Reutiliza scripts/bench/extension-kpi.mjs si Chrome esta conectado.
// ---------------------------------------------------------------------------
function measureRealChrome() {
  const kpiOut = path.join(BENCH_DIR, 'last-extension-kpi.json');
  mkdirSync(BENCH_DIR, { recursive: true });
  const res = runCmd(
    process.execPath,
    ['scripts/bench/extension-kpi.mjs', '--json', kpiOut],
    REPO_ROOT,
    300_000,
  );
  if (!existsSync(kpiOut)) {
    return {
      disponible: false,
      error: (res.stderr || res.stdout || `exit ${res.status}`).slice(0, 400),
    };
  }
  const kpi = JSON.parse(readFileSync(kpiOut, 'utf8'));
  const lat = kpi.latencies || kpi.chrome?.latencies || {};
  return {
    disponible: true,
    focus_theft_count: kpi.focusTheftCount ?? kpi.chrome?.focusTheftCount ?? 0,
    dialog_hangs: kpi.dialogHangs ?? kpi.chrome?.dialogHangs ?? 0,
    fixtures_passed: kpi.fixturesPassed ?? kpi.chrome?.fixturesPassed ?? 0,
    tree_simple_p50_ms: lat.treeSimpleP50Ms ?? null,
    tree_heavy_5k_ms: lat.treeHeavy5kMs ?? null,
    run_find_5steps_ms: lat.runFind5StepsMs ?? null,
    tables_extract_ms: lat.tablesExtractMs ?? null,
    timings_extract_ms: lat.timingsExtractMs ?? null,
  };
}

// ---------------------------------------------------------------------------
// Comparador de regresiones (identico a certeza)
// ---------------------------------------------------------------------------
function flatten(obj, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(obj || {})) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out);
    else out[key] = v;
  }
  return out;
}

function compareReports(baseReport, curReport) {
  const base = flatten(baseReport);
  const cur = flatten(curReport);
  const mejoras = [];
  const regresiones = [];
  const detalles = [];

  for (const [metrica, regla] of Object.entries(REGLAS)) {
    if (!(metrica in cur) || cur[metrica] === null || cur[metrica] === undefined) continue;
    const actual = cur[metrica];
    const anterior = base[metrica];

    if (regla.dir === 'bool_true') {
      const ok = actual === true;
      const estado = ok ? 'OK' : 'REGRESION';
      if (!ok) regresiones.push({ metrica, base: anterior, actual, estado });
      detalles.push({ metrica, base: anterior, actual, estado });
      continue;
    }

    if (regla.dir === 'eq_zero') {
      const ok = actual === 0;
      const estado = ok ? 'OK' : 'REGRESION';
      if (!ok) regresiones.push({ metrica, base: anterior, actual, estado });
      detalles.push({ metrica, base: anterior, actual, estado });
      continue;
    }

    if (typeof actual !== 'number') continue;
    if (regla.hardMax !== undefined && actual > regla.hardMax) {
      regresiones.push({ metrica, base: anterior, actual, delta: actual - (anterior ?? 0), estado: 'REGRESION_TOPE' });
      detalles.push({ metrica, base: anterior, actual, estado: 'REGRESION_TOPE' });
      continue;
    }

    if (typeof anterior !== 'number') {
      detalles.push({ metrica, base: null, actual, estado: 'NUEVA' });
      continue;
    }

    const tol = Math.max(Math.abs(anterior) * (regla.rel ?? 0), regla.abs ?? 0);
    const delta = round(actual - anterior, 3);
    let estado = 'OK';
    if (regla.dir === 'min') {
      if (actual > anterior + tol) estado = 'REGRESION';
      else if (actual < anterior - tol) estado = 'MEJORA';
    } else if (regla.dir === 'max') {
      if (actual < anterior - tol) estado = 'REGRESION';
      else if (actual > anterior + tol) estado = 'MEJORA';
    }

    if (estado === 'MEJORA') mejoras.push({ metrica, base: anterior, actual, delta, estado });
    if (estado === 'REGRESION') regresiones.push({ metrica, base: anterior, actual, delta, estado });
    detalles.push({ metrica, base: anterior, actual, delta, estado });
  }

  return {
    aceptado: regresiones.length === 0,
    n_mejoras: mejoras.length,
    n_regresiones: regresiones.length,
    mejoras,
    regresiones,
    detalles,
  };
}

function printHumanSummary(report) {
  console.log(`\n=== Browsen · Bucle Eval [${report.perfil}] (${report.duracion_s}s) · ${report.branch}@${report.commit}${report.sucio ? ` (sucio:${report.archivos_sucios})` : ''} ===`);
  const rows = [
    ['bundle.service_worker_bytes', `${report.bundle.service_worker_bytes.toLocaleString('en-US')} B (tope 220,000)`],
    ['bundle.service_worker_gzip_bytes', `${report.bundle.service_worker_gzip_bytes.toLocaleString('en-US')} B`],
    ['bundle.page_scripts_bytes', `${report.bundle.page_scripts_bytes.toLocaleString('en-US')} B`],
    ['bundle.permissions_rules_bytes', `${report.bundle.permissions_rules_bytes.toLocaleString('en-US')} B`],
    ['bundle.rolldown_ms / sw_compile_ms', `${report.bundle.rolldown_ms} ms / ${report.bundle.sw_compile_ms} ms`],
    ['cpu.redact_clean_ms / secrets_ms', `${report.cpu.redact_clean_ms} ms / ${report.cpu.redact_secrets_ms} ms`],
    ['cpu.tree_normalize_ms / tree_5k_ms', `${report.cpu.tree_normalize_ms} ms / ${report.cpu.tree_read_5k_ms} ms`],
    ['cpu.permissions_classify_ms', `${report.cpu.permissions_classify_ms} ms`],
    ['cpu.screenshot_bounds_ms', `${report.cpu.screenshot_bounds_ms} ms`],
    ['cpu.network_shape_ms', `${report.cpu.network_shape_ms} ms`],
    ['cpu.screencast_dispatch_ms', `${report.cpu.screencast_dispatch_ms} ms`],
    ['io.cdp_cmds_tree_3frames / noisy', `${report.io.cdp_cmds_tree_3frames} / ${report.io.cdp_cmds_tree_noisy_frames}`],
    ['io.storage_reads_perm10 / spaces10', `${report.io.storage_reads_perm10} / ${report.io.storage_reads_spaces10}`],
    ['io.wait_load_complete_ms', `${report.io.wait_load_complete_ms} ms`],
    ['io.native_framing_1mb / 500_small', `${report.io.native_framing_1mb_ms} ms / ${report.io.native_framing_500_small_ms} ms`],
    ['cpu.viewer_hub_60frames_ms', `${report.cpu.viewer_hub_60frames_ms} ms`],
    ['bridge.cli_status / mcp_cold_start', `${report.bridge.cli_status_wall_ms} ms / ${report.bridge.mcp_cold_start_ms} ms`],
    ['bridge.mcp_dispatch p50 / p95', `${report.bridge.mcp_dispatch_p50_ms} ms / ${report.bridge.mcp_dispatch_p95_ms} ms`],
    ['bridge.ipc_roundtrip p50 / p95', `${report.bridge.ipc_roundtrip_p50_ms} ms / ${report.bridge.ipc_roundtrip_p95_ms} ms`],
    ['tokens.interactive / strict_read / tree', `${report.tokens.catalog_interactive_bpe} / ${report.tokens.catalog_strict_read_bpe} / ${report.tokens.tree_heavy_page_bpe} BPE`],
    ['memoria.watch_leak / viewer_leak', `${report.memoria.watch_requests_leak} / ${report.memoria.viewer_backpressure_leak}`],
    ['memoria.cli_mcp_rss / native_host_rss', `${report.memoria.cli_mcp_rss_mb} MB / ${report.memoria.native_host_rss_mb} MB`],
  ];
  if (report.integridad) {
    rows.push(['integridad.build_chrome / audit_stores', `${report.integridad.build_chrome_ok} / ${report.integridad.audit_stores_ok}`]);
    rows.push(['integridad.typecheck', `${report.integridad.typecheck_errors} err (${report.integridad.typecheck_ms} ms)`]);
    rows.push(['integridad.ext_tests', `${report.integridad.ext_tests_pass} pass / ${report.integridad.ext_tests_fail} fail`]);
  }
  if (report.real?.disponible) {
    rows.push(['real.focus_theft / dialog_hangs', `${report.real.focus_theft_count} / ${report.real.dialog_hangs}`]);
    rows.push(['real.tree_p50 / heavy_5k / run5', `${report.real.tree_simple_p50_ms} / ${report.real.tree_heavy_5k_ms} / ${report.real.run_find_5steps_ms} ms`]);
  }
  for (const [k, v] of rows) console.log(`  ${k.padEnd(40)} ${v}`);

  if (report.comparacion) {
    const c = report.comparacion;
    console.log(`\nVeredicto: ${c.aceptado ? 'ACEPTADO' : 'RECHAZADO'} (mejoras=${c.n_mejoras}, regresiones=${c.n_regresiones})`);
    for (const m of c.mejoras) console.log(`  + MEJORA    ${m.metrica}: ${m.base} -> ${m.actual} (delta ${m.delta})`);
    for (const r of c.regresiones) console.log(`  ! REGRESION ${r.metrica}: ${r.base} -> ${r.actual} (${r.estado})`);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.snapshot) { doSnapshot(); return; }
  if (opts.restore) { doRestore(); return; }

  const tStart = performance.now();
  const git = gitInfo();
  const { bundle, bundle_top_modules, permRulesRaw } = await measureBundle();
  const micro = await measureMicroAndIO(permRulesRaw);
  const mono = await measureMonorepoAndBridge();

  const report = {
    fecha: new Date().toISOString(),
    perfil: opts.perfil,
    ...git,
    duracion_s: 0,
    bundle,
    bundle_top_modules,
    cpu: { ...micro.cpu, ...mono.cpuExtra },
    io: { ...micro.io, ...mono.ioExtra },
    bridge: mono.bridge,
    tokens: { ...mono.tokens, ...micro.tokens },
    memoria: { ...micro.memoria, ...mono.memExtra },
  };

  if (opts.perfil === 'rapido' || opts.perfil === 'completo') {
    report.integridad = measureIntegrity({ fullRepo: opts.perfil === 'completo' });
  }
  if (opts.perfil === 'completo') {
    report.real = measureRealChrome();
  }

  report.duracion_s = round((performance.now() - tStart) / 1000, 2);

  let ok = bundle.service_worker_bytes <= 220_000;
  if (report.integridad) {
    if (!report.integridad.build_chrome_ok || !report.integridad.audit_stores_ok) ok = false;
  }
  if (report.real?.disponible) {
    if (report.real.focus_theft_count !== 0 || report.real.dialog_hangs !== 0) ok = false;
  }

  if (opts.comparar) {
    const basePath = path.resolve(REPO_ROOT, opts.comparar);
    const baseReport = JSON.parse(readFileSync(basePath, 'utf8'));
    report.comparacion = compareReports(baseReport, report);
    if (!report.comparacion.aceptado) ok = false;
  }

  if (opts.guardarBase) {
    const outPath = path.resolve(REPO_ROOT, opts.guardarBase);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  if (opts.anotarHistorial) {
    mkdirSync(BENCH_DIR, { recursive: true });
    const entry = {
      fecha: report.fecha,
      commit: report.commit,
      perfil: report.perfil,
      nota: opts.anotarHistorial,
      aceptado: ok,
      mejoras: (report.comparacion?.mejoras || []).map((m) => `${m.metrica}:${m.base}->${m.actual}`),
      regresiones: (report.comparacion?.regresiones || []).map((r) => `${r.metrica}:${r.base}->${r.actual}`),
      duracion_s: report.duracion_s,
    };
    writeFileSync(HISTORIAL_PATH, JSON.stringify(entry) + '\n', { flag: 'a', encoding: 'utf8' });
  }

  if (opts.json) console.log(JSON.stringify(report, null, 2));
  else printHumanSummary(report);

  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
