import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { readTree, readZip } from './zip.mjs';

function check(results, target, name, failures, evidence = '') {
  results.push([target, failures.length ? 'FAIL' : 'PASS', name, failures.join(', ') || evidence]);
}

// Mozilla: https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/browser_specific_settings
const geckoRequiredTypes = new Set([
  'locationInfo', 'browsingActivity', 'bookmarksInfo', 'healthInfo',
  'financialAndPaymentInfo', 'authenticationInfo', 'personalCommunications',
  'personallyIdentifyingInfo', 'searchTerms', 'websiteActivity', 'websiteContent',
]);
const geckoOptionalTypes = new Set([...geckoRequiredTypes, 'technicalAndInteraction']);

export function geckoDataCollection(declaration) {
  const failures = [];
  for (const field of ['required', 'optional']) {
    const values = declaration?.[field];
    if (field === 'optional' && values === undefined) continue;
    if (!Array.isArray(values) || (field === 'required' && !values.length)) {
      failures.push(`${field}: expected ${field === 'required' ? 'non-empty ' : ''}array`);
      continue;
    }
    if (field === 'required' && values.length === 1 && values[0] === 'none') continue;
    const types = field === 'required' ? geckoRequiredTypes : geckoOptionalTypes;
    for (const value of values) if (!types.has(value)) failures.push(`${field}: ${JSON.stringify(value)}`);
  }
  return failures;
}

function declaredWorker(manifest, files) {
  const path = manifest.background?.service_worker;
  if (typeof path !== 'string' || !path || path.includes('\\') || /[?#\0]/.test(path) ||
      path.startsWith('/') || /^[a-z][a-z\d+.-]*:/i.test(path) ||
      path.split('/').includes('..') || posix.normalize(path) !== path) {
    return { failures: ['expected an internal background.service_worker path'] };
  }
  const worker = files.get(path);
  return { path, worker, failures: worker ? [] : [`missing ${path}`] };
}

export function serializedSmoke(worker, pageScripts = {}) {
  const source = ts.createSourceFile('service-worker.js', worker.toString('utf8'), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  if (source.parseDiagnostics.length) return ['invalid worker syntax'];
  const declarations = new Map();
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name) {
      declarations.set(statement.name.text, statement.getText(source));
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.initializer) {
          declarations.set(declaration.name.text, `const ${declaration.getText(source)};`);
        }
      }
    }
  }
  // The worker mangles top-level names; serialized page scripts stay reachable through their export names.
  for (const statement of source.statements) {
    if (!ts.isExportDeclaration(statement) || !statement.exportClause || !ts.isNamedExports(statement.exportClause)) continue;
    for (const element of statement.exportClause.elements) {
      const exported = element.name.text;
      const local = element.propertyName?.text ?? exported;
      if (local !== exported && !declarations.has(exported) && declarations.has(local)) {
        declarations.set(exported, `${declarations.get(local)}
const ${exported} = ${local};`);
      }
    }
  }
  // Page scripts loaded from page/scripts.json run the same way as the ones still in the worker.
  for (const [name, script] of Object.entries(pageScripts)) {
    if (!declarations.has(name)) declarations.set(name, `const ${name} = ${script};`);
  }
  const probes = [
    { names: ['IDLE_SAMPLE', 'idleSample'], expression: 'IDLE_SAMPLE',
      page: `const document = { readyState: 'complete' };
        const window = { length: 0, performance: { timeOrigin: 42, getEntriesByType: () => [{}] } };`,
      expected: '42:1' },
    { names: ['PAGE_TEXT', 'collectPageText'], expression: 'PAGE_TEXT',
      page: `const window = { frames: [], document: { body: { innerText: 'fixture' } } };`,
      expected: 'fixture' },
    { names: ['LARGE_CANVAS_EXPRESSION', 'hasLargeCanvas'], expression: 'LARGE_CANVAS_EXPRESSION',
      page: `const innerWidth = 500, innerHeight = 500;
        const document = { querySelectorAll: () => [{ getBoundingClientRect: () => ({ width: 400, height: 300 }) }] };`,
      expected: true },
    { names: ['readStateScripts'], expression: '`(${readStateScripts.toString()})(100)`',
      page: `const document = { querySelector: selector => selector.includes('NEXT') ? { textContent: '{}' } : null,
        querySelectorAll: () => [] };`,
      expected: [{ source: 'next', text: '{}' }] },
    { names: ['resourceSnapshot'], expression: '`(${resourceSnapshot.toString()})()`',
      page: `const location = { href: 'https://example.test/' };
        const performance = { getEntriesByType: () => [{ name: 'asset.js', duration: 10 }] };`,
      expected: { url: 'https://example.test/', resources: [{ name: 'asset.js', duration: 10 }] } },
  ];
  const failures = [];
  for (const { names, expression, page, expected } of probes) {
    try {
      for (const name of names) if (!declarations.has(name)) throw new Error(`Missing ${name}`);
      const options = { timeout: 500, contextCodeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate' };
      const serialized = runInNewContext([...names.map(name => declarations.get(name)), expression].join('\n'), {}, options);
      if (typeof serialized !== 'string') throw new Error('Expected serialized JavaScript');
      // Page globals live in a fresh context so worker-scope references fail here.
      const output = runInNewContext(`${page}\nconst result = ${serialized};\nJSON.stringify(result);`, {}, options);
      if (output !== JSON.stringify(expected)) throw new Error(`Unexpected result: ${output}`);
    } catch (error) {
      failures.push(`${names[0]}: ${error.message}`);
    }
  }
  return failures;
}

/** Values of a packaged page/*.json file, or undefined when it is not an object of strings. */
function pageScriptsOf(content) {
  try {
    const scripts = JSON.parse(content.toString('utf8'));
    if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return undefined;
    return Object.values(scripts).every(value => typeof value === 'string') ? scripts : undefined;
  } catch {
    return undefined;
  }
}

/** Each value must be exactly one function, parsed without running it, so nothing else rides along. */
export function pageScriptFailures(path, content) {
  const scripts = pageScriptsOf(content);
  if (!scripts) return [`${path}: expected a JSON object of function sources`];
  const failures = [];
  for (const [name, script] of Object.entries(scripts)) {
    const file = ts.createSourceFile('page.js', `(${script})`, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
    const [statement] = file.statements;
    const fn = file.statements.length === 1 && ts.isExpressionStatement(statement) &&
      ts.isParenthesizedExpression(statement.expression) ? statement.expression.expression : undefined;
    if (file.parseDiagnostics.length || !fn || !(ts.isFunctionExpression(fn) || ts.isArrowFunction(fn)) ||
        fn.getStart(file) !== 1 || fn.end !== script.length + 1) {
      failures.push(`${path}#${name}: expected one function`);
    }
  }
  return failures;
}

/** The worker may only fetch files of its own package, named by a literal path that exists. */
export function workerLoadFailures(worker, files) {
  const text = worker.toString('utf8');
  const failures = [];
  const loaded = new Set();
  for (const match of text.matchAll(/\bfetch\s*\(/g)) {
    const call = /^fetch\s*\(\s*chrome\.runtime\.getURL\(\s*(["'`])([^"'`$\\]+)\1\s*\)\s*\)/.exec(text.slice(match.index));
    if (call) loaded.add(call[2]);
    else failures.push(`fetch at ${match.index} does not load a packaged file`);
  }
  for (const [, , path] of text.matchAll(/getURL\(\s*(["'`])([^"'`$\\]*)\1\s*\)/g)) if (path) loaded.add(path);
  for (const path of loaded) if (!files.has(path)) failures.push(`missing ${path}`);
  return { failures, loaded: [...loaded] };
}

const url = String.raw`(?:https?:)?//[^\s"'\x60<>]+`;
const remoteExecutable = [
  new RegExp(String.raw`<script\b[^>]*\s+src\s*=\s*['"]?` + url, 'i'),
  new RegExp(String.raw`\b(?:from\s*|import\s*\(?\s*|importScripts\s*\([^)]*|(?:Shared)?Worker\s*\(\s*)['"\x60]` + url, 'i'),
  new RegExp(String.raw`\b(?:src\s*=|setAttribute\(\s*['"]src['"]\s*,)\s*['"\x60]` + url, 'i'),
  new RegExp(String.raw`["'\x60]` + url + String.raw`\.(?:[cm]?js|wasm)(?:[?#][^\s"'\x60<>]*)?["'\x60]`, 'i'),
];

export async function audit(browser, target, load, optional = false) {
  const results = [];
  const record = (name, failures, evidence) => check(results, target, name, failures, evidence);
  let files;
  let manifest;
  try {
    files = await load();
    manifest = JSON.parse(files.get('manifest.json'));
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('Invalid manifest object');
    record('Build and manifest readable', []);
  } catch (error) {
    if (!optional || error.code !== 'ENOENT') record('Build and manifest readable', [error.message]);
    return results;
  }

  // Packaged page scripts are runtime code too, checked as their decoded sources.
  const pageFiles = [...files].filter(([path]) => /^page\/[^/]+\.json$/.test(path));
  const runtime = [...files].filter(([path]) => /\.(?:[cm]?js|x?html?|svg)$/i.test(path))
    .concat(pageFiles.map(([path, content]) => [path, Buffer.from(Object.values(pageScriptsOf(content) ?? {}).join('\n'))]));
  const matching = (pattern, candidates = runtime) => candidates
    .filter(([, content]) => pattern.test(content.toString('utf8')))
    .map(([path]) => path);
  const remote = new Set(remoteExecutable.flatMap(pattern => matching(pattern)));
  const executableEntries = [
    manifest.background?.service_worker,
    ...(manifest.background?.scripts ?? []),
    ...(manifest.content_scripts ?? []).flatMap(script => script.js ?? []),
  ];
  const csp = manifest.content_security_policy?.extension_pages ?? manifest.content_security_policy ?? '';
  if (executableEntries.some(entry => /^(?:https?:)?\/\//i.test(entry ?? '')) ||
      /(?:^|;)\s*(?:script-src(?:-elem)?|worker-src|default-src)\s+[^;]*(?:https?:|\/\/)/i.test(csp) ||
      remoteExecutable[3].test(files.get('manifest.json').toString('utf8'))) {
    remote.add('manifest.json');
  }
  record('Remote executable URLs', [...remote]);
  record('eval() or new Function()', matching(/\b(?:eval\s*\(|new\s+Function\s*\()/));
  record('Ctrl+Shift+Esc shortcut', matching(/\b(?:Ctrl|Control)\s*\+\s*Shift\s*\+\s*Esc(?:ape)?\b/i,
    [...runtime, ['manifest.json', files.get('manifest.json')]]));

  if (browser === 'chrome') {
    const { path, worker, failures } = declaredWorker(manifest, files);
    record('Chrome declared worker', failures, path);
    const size = worker ? `${worker.length} bytes (${path})` : failures.join(', ');
    record('Chrome worker size', !worker || worker.length > 220_000 ? [size] : [], size);
    const pageScripts = files.has('page/scripts.json') ? pageScriptsOf(files.get('page/scripts.json')) ?? {} : {};
    record('Serialized worker smoke', worker ? serializedSmoke(worker, pageScripts) : failures);
    const loads = worker ? workerLoadFailures(worker, files) : { failures, loaded: [] };
    record('Worker loads only packaged files', loads.failures, loads.loaded.join(', '));
    record('Packaged page scripts', pageFiles.flatMap(([path, content]) => pageScriptFailures(path, content)),
      pageFiles.map(([path]) => path).join(', '));
    const permissions = [...(manifest.permissions ?? []), ...(manifest.optional_permissions ?? [])];
    record('Forbidden permissions', permissions.filter(name => ['offscreen', 'identity.email'].includes(name)));
    // Every permission needs its own reviewer justification row in the store notes.
    const notes = readFileSync(new URL('../../docs/store-submission/chrome-web-store.md', import.meta.url), 'utf8');
    record('Permission justifications', permissions.filter(name => !notes.includes(`| \`${name}\` |`)));
  } else {
    record('Firefox incognito', manifest.incognito === 'not_allowed' ? [] : ['expected not_allowed']);
    const declaration = manifest.browser_specific_settings?.gecko?.data_collection_permissions;
    record('Gecko data collection declaration', geckoDataCollection(declaration));
  }
  for (const name of ['LICENSE', 'NOTICE-UPSTREAM-MIT.txt']) {
    record(name, files.get(name)?.toString('utf8').trim() ? [] : ['missing or empty']);
  }
  return results;
}

const releaseArchives = [
  ['chrome', 'browsen-chrome-mv3.zip'],
  ['firefox', 'browsen-firefox-amo.xpi'],
  [null, 'browsen-amo-source.zip'],
];

export async function auditArchives({ requireArchives = false,
  load = name => readFile(new URL(`../../dist/releases/${name}`, import.meta.url)) } = {}) {
  const results = [];
  const sums = new Map();
  if (requireArchives) {
    const failures = [];
    try {
      const text = (await load('SHA256SUMS.txt')).toString('utf8');
      for (const line of text.trimEnd().split(/\r?\n/)) {
        const match = /^([a-f\d]{64})  ([^/\\]+)$/i.exec(line);
        if (!match || sums.has(match[2])) failures.push(`invalid or duplicate checksum: ${line}`);
        else sums.set(match[2], match[1].toLowerCase());
      }
      for (const [, name] of releaseArchives) if (!sums.has(name)) failures.push(`missing checksum: ${name}`);
    } catch (error) {
      failures.push(error.message);
    }
    check(results, 'SHA256SUMS.txt', 'Release checksums readable', failures);
  }
  for (const [browser, name] of releaseArchives) {
    let content;
    try {
      content = await load(name);
    } catch (error) {
      if (requireArchives || error.code !== 'ENOENT') check(results, name, 'Release archive readable', [error.message]);
      continue;
    }
    if (requireArchives) {
      const hash = createHash('sha256').update(content).digest('hex');
      check(results, name, 'Release SHA-256', sums.get(name) === hash ? [] : ['checksum missing or mismatched'], hash);
    }
    if (browser) results.push(...await audit(browser, name, async () => readZip(content)));
    else {
      try {
        readZip(content);
        check(results, name, 'Release archive readable', []);
      } catch (error) {
        check(results, name, 'Release archive readable', [error.message]);
      }
    }
  }
  return results;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const results = [];
  for (const browser of ['chrome', 'firefox']) {
    const dir = new URL(`../../packages/browser-extension/dist/${browser}/`, import.meta.url);
    results.push(...await audit(browser, browser, () => readTree(fileURLToPath(dir))));
  }
  results.push(...await auditArchives({ requireArchives: process.argv.includes('--require-archives') }));

  console.log('Target                       Result  Check                             Evidence');
  for (const [browser, status, name, evidence] of results) {
    console.log(`${browser.padEnd(29)}${status.padEnd(8)}${name.padEnd(34)}${evidence}`.trimEnd());
  }
  process.exitCode = results.some(([, status]) => status === 'FAIL') ? 1 : 0;
}
