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

const workerPath = 'mv3/service-worker.js';
// The build declares a loader named after the content. It may only import the worker, which is what gets audited.
const isLoader = (files, declared) => /^mv3\/service-worker-[0-9a-f]{8}\.js$/.test(declared) &&
  files.get(declared)?.toString('utf8') === "import './service-worker.js';\n";

function declaredWorker(manifest, files) {
  const declared = manifest.background?.service_worker;
  const path = isLoader(files, declared) ? workerPath : declared;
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
    { names: ['idleSample'], expression: '`(${idleSample.toString()})()`',
      page: `const document = { readyState: 'complete' };
        const window = { length: 0, performance: { timeOrigin: 42, getEntriesByType: () => [{}] } };`,
      expected: '42:1' },
    { names: ['frameText'], expression: '`(${frameText.toString()})(false)`',
      page: `const window = {}; window.top = window; const document = { body: { innerText: 'fixture' }, querySelectorAll: () => [] };`,
      expected: 'fixture' },
    { names: ['hasLargeCanvas'], expression: '`(${hasLargeCanvas.toString()})()`',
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

const allowedPermissions = {
  chrome: {
    permissions: ['debugger', 'nativeMessaging', 'tabs', 'tabGroups', 'downloads', 'webNavigation',
      'storage', 'notifications', 'alarms', 'scripting', 'webRequest'],
    host_permissions: ['http://*/*', 'https://*/*'],
  },
  firefox: { permissions: ['activeTab', 'scripting', 'nativeMessaging'] },
};

// Reviewed nonliteral inputs to page-code sinks. pageCall serializes its remaining arguments as data.
const reviewedInputs = new Map([
  ['cdp-session.ts', ['expression', 'functionDeclaration', 'source']],
  ['handover-card.ts', ['script', 'MARK']],
  ['live-exec.ts', ['expr', 'labelExpr', 'actScript']],
  ['page-collect.ts', ['readListScript', "args.source !== 'api'", 'jStr(last)']],
  ['page-data.ts', ['await tableReader()', 'stateScript', 'jStr(key)']],
  ['page-fields.ts', ['readerFn']],
  ['page-performance.ts', ['src']],
  ['page-read.ts', ['await articleFn()', 'expr']],
  ['page-screenshot.ts', ['decorate', 'jStr(attribute)']],
  ['page-timings.ts', ['script']],
  ['page-tree.ts', ['expression']],
  ['page-webmcp.ts', ['expr', 'script']],
  ['recipe-recording.ts', ['binding', 'source']],
  ['run-steps.ts', ['fn', 'sp', 'S_HREF']],
]);
const codeArgument = new Map([
  ['evaluate', 1], ['evaluateIsolated', 1], ['probe', 1], ['callPage', 2], ['bindWorld', 3],
  ['pageCall', 0], ['pageFunction', 0],
]);
const cdpFields = new Map([
  ['RT_EVAL', 'expression'], ['Runtime.evaluate', 'expression'], ['RT_CALL', 'functionDeclaration'],
  ['Runtime.callFunctionOn', 'functionDeclaration'], ['PG_ADD_DOC', 'source'], ['Page.addScriptToEvaluateOnNewDocument', 'source'],
]);

const evalPattern = new RegExp([
  /\b(?:eval|Function)\s*(?:\/\*[^]*?\*\/\s*)?(?:\?\.)?\s*\(/.source,
  /\(\s*(?:[^(),;\n]{1,64}\s*,\s*)+(?:(?:globalThis|window|self)\s*\.\s*)?(?:eval|Function)\s*\)\s*(?:\/\*[^]*?\*\/\s*)?(?:\?\.)?\s*\(/.source,
  /\b(?:globalThis|window|self)\s*\[\s*['"`](?:eval|Function)['"`]\s*\]\s*(?:\?\.)?\s*\(/.source,
].join('|'), 'g');
// Audited exception: free-js.ts builds a CDP expression evaluated only in an owned tab under no_ask.
const authorizedIndirectEval = new Map([
  ['mv3/service-worker.js', ['Promise.resolve((0,eval)(']],
]);
const unwrapCallee = expr => {
  while (expr && (ts.isParenthesizedExpression(expr) || (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.CommaToken))) {
    expr = ts.isParenthesizedExpression(expr) ? expr.expression : expr.right;
  }
  return expr;
};

export function evalFailures(browser, candidates) {
  const hits = [];
  for (const [path, content] of candidates) {
    const text = content.toString('utf8');
    const allowed = browser === 'chrome' ? authorizedIndirectEval.get(path) ?? [] : [];
    for (const match of text.matchAll(evalPattern)) {
      const idx = match.index;
      const isAllowed = allowed.some(snippet => {
        const offset = snippet.indexOf('(0,eval)(');
        return offset >= 0 && text.slice(idx - offset, idx - offset + snippet.length) === snippet;
      });
      if (!isAllowed) { hits.push(path); break; }
    }
  }
  return hits;
}

export function agentCodeFailures(files) {
  const failures = [];
  for (const [path, content] of files) {
    if (!/\.[cm]?[jt]sx?$/.test(path)) continue;
    const file = ts.createSourceFile(path, content.toString('utf8'), ts.ScriptTarget.Latest, true);
    if (file.parseDiagnostics.length) failures.push(`${path}: invalid syntax`);
    const aliases = new Map();
    const name = node => {
      const key = node?.name?.text ?? node?.argumentExpression?.text ?? node?.text;
      return aliases.get(key) ?? key;
    };
    function reviewed(node) {
      if (!node) return false;
      if (ts.isAwaitExpression(node) && ts.isCallExpression(node.expression) &&
          name(node.expression.expression) === 'pageScript') return true;
      if (ts.isStringLiteralLike(node) || reviewedInputs.get(path)?.includes(node.getText())) return true;
      if (ts.isCallExpression(node)) return ['pageCall', 'pageFunction', 'pageScript'].includes(name(node.expression));
      if (ts.isTemplateExpression(node)) return node.templateSpans.every(span => reviewed(span.expression));
      return ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
        reviewed(node.left) && reviewed(node.right);
    }
    function visit(node) {
      if (ts.isImportSpecifier(node) && node.propertyName) aliases.set(node.name.text, node.propertyName.text);
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const key = name(node.initializer);
        if (codeArgument.has(key) || cdpFields.has(key)) aliases.set(node.name.text, key);
      }
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const fn = name(unwrapCallee(node.expression)), args = node.arguments ?? [];
        const methodIndex = cdpFields.has(name(args[0])) ? 0 : 1;
        const method = name(args[methodIndex]);
        const field = fn === 'dataEval' ? 'expression' : cdpFields.get(method);
        const fail = () => {
          const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          const sink = cdpFields.has(method) ? method : fn;
          failures.push(`${path}:${line}: ${sink} outside authorized page-code route free-js.ts`);
        };
        if (fn === 'eval' || fn === 'Function' || (fn === 'executeScript' && path !== 'foreign-frames.ts')) fail();
        else if (field && !(path === 'free-js.ts' && field === 'expression')) {
          const params = args[fn === 'dataEval' ? 1 : methodIndex + 1];
          const props = params && ts.isObjectLiteralExpression(params) ? params.properties : [];
          const inputs = props.filter(p => p.name?.text === field);
          const forwarded = path === 'cdp-session.ts' && params?.getText() === '{ ...params, returnByValue: true }';
          const unknownSpread = props.some(p => ts.isSpreadAssignment(p) && path !== 'cdp-session.ts' &&
            !(path === 'run-steps.ts' && p.getText() === '...(a && { arguments: a })'));
          if (!forwarded && (inputs.length !== 1 || !reviewed(inputs[0].initializer ?? inputs[0].name) || unknownSpread)) fail();
        } else if (codeArgument.has(fn) && !(path === 'free-js.ts' && fn === 'evaluate') &&
            !reviewed(args[codeArgument.get(fn)])) fail();
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  return failures;
}

// Dynamic loaders must resolve to literal files shipped alongside the extension.
function unsafeLoader(path, content, files) {
  const text = content.toString('utf8');
  if (!/\b(?:import|importScripts|Worker|SharedWorker|createElement)\b/.test(text)) return false;
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  function local(arg) {
    if (!arg || !ts.isStringLiteralLike(arg) || /^(?:[a-z]+:|\/\/)|\\/i.test(arg.text)) return false;
    return files.has(posix.resolve('/', posix.dirname(path), arg.text).slice(1));
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && !local(node.moduleSpecifier)) return true;
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const fn = node.expression.name?.text ?? node.expression.text;
      const args = node.arguments ?? [];
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword || fn === 'Worker' || fn === 'SharedWorker') return !local(args[0]);
      if (fn === 'importScripts') return !args.every(local);
      if (fn === 'createElement' && args[0]?.text?.toLowerCase() === 'script') return true;
    }
    return ts.forEachChild(node, visit);
  }
  return visit(file);
}

function importedChunks(entry, files) {
  const pending = new Set([entry]);
  for (const path of pending) {
    const source = files.get(path).toString('utf8');
    for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
      const name = posix.resolve('/', posix.dirname(path), fileName).slice(1);
      if (files.has(name)) pending.add(name);
    }
  }
  pending.delete(entry);
  return pending;
}

function workerBudget(bytes) {
  if (bytes <= 195_000) return 'ok';
  if (bytes < 200_000) return 'budget_exceeded';
  return bytes <= 220_000 ? 'warning' : 'blocked';
}

export async function audit(browser, target, load, optional = false, exception = '') {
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
  for (const [path, content] of runtime) {
    if (/\.[cm]?js$/i.test(path) && unsafeLoader(path, content, files)) remote.add(path);
  }
  const executableEntries = [
    manifest.background?.service_worker,
    manifest.background?.page,
    manifest.action?.default_popup,
    manifest.options_ui?.page,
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
  const allowed = allowedPermissions[browser];
  const fields = ['permissions', 'optional_permissions', 'host_permissions', 'optional_host_permissions'];
  record('Manifest permission allowlist', fields.flatMap(field => {
    const values = manifest[field] ?? [];
    if (!Array.isArray(values)) return [`${field}: expected array`];
    return values.filter(value => !allowed[field]?.includes(value)).map(value => `${field}: ${value}`);
  }));
  record('eval() or new Function()', evalFailures(browser, runtime));
  record('Ctrl+Shift+Esc shortcut', matching(/\b(?:Ctrl|Control)\s*\+\s*Shift\s*\+\s*Esc(?:ape)?\b/i,
    [...runtime, ['manifest.json', files.get('manifest.json')]]));

  if (browser === 'chrome') {
    const { path, worker, failures } = declaredWorker(manifest, files);
    record('Chrome declared worker', failures, path);
    if (worker) {
      const state = workerBudget(worker.length);
      const needsException = state === 'budget_exceeded';
      const note = needsException ? ` (${exception.trim() || 'documented --budget-exception=<reason> required'})` : '';
      const size = `${worker.length} bytes (${path}) ${state}${note}`;
      record('Chrome worker size', state === 'blocked' || (needsException && !exception.trim()) ? [size] : [], size);
    } else record('Chrome worker size', failures);
    const chunks = worker ? importedChunks(path, files) : [];
    record('Imported worker chunks', [], [...chunks].map(name => `${name}: ${files.get(name).length} bytes`).join(', ') || 'none');
    for (const [name, content] of pageFiles) {
      const sources = Object.values(pageScriptsOf(content) ?? {});
      const bytes = sources.reduce((sum, source) => sum + Buffer.byteLength(source), 0);
      record('Page script bytes', [], `${name}: ${content.length} bytes, ${sources.length} scripts, ${bytes} JS bytes`);
    }
    const pageScripts = files.has('page/scripts.json') ? pageScriptsOf(files.get('page/scripts.json')) ?? {} : {};
    record('Serialized worker smoke', worker ? serializedSmoke(worker, pageScripts) : failures);
    const loads = worker ? workerLoadFailures(worker, files) : { failures, loaded: [] };
    record('Worker loads only packaged files', loads.failures, loads.loaded.join(', '));
    record('Packaged page scripts', pageFiles.flatMap(([path, content]) => pageScriptFailures(path, content)),
      pageFiles.map(([path]) => path).join(', '));
    const permissions = [...(manifest.permissions ?? []), ...(manifest.optional_permissions ?? [])];
    const hostPermissions = [...(manifest.host_permissions ?? []), ...(manifest.optional_host_permissions ?? [])];
    record('Forbidden permissions', permissions.filter(name => ['offscreen', 'identity.email'].includes(name)));
    // Every API and host permission needs its own reviewer justification row in the store notes.
    const notes = readFileSync(new URL('../../docs/store-submission/chrome-web-store.md', import.meta.url), 'utf8');
    record('Permission justifications', [...permissions, ...hostPermissions].filter(name => !notes.includes(`| \`${name}\` |`)));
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

const chromeDist = new URL('../../packages/browser-extension/dist/chrome/', import.meta.url);
const loadRelease = name => readFile(new URL(`../../dist/releases/${name}`, import.meta.url));

export async function auditArchives({ requireArchives = false, exception = '',
  load = loadRelease, loadWorker = () => readFile(new URL(workerPath, chromeDist)) } = {}) {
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
    if (browser) results.push(...await audit(browser, name, async () => {
      const files = readZip(content);
      if (browser === 'chrome') {
        const declared = JSON.parse(files.get('manifest.json')).background?.service_worker;
        // In-memory audits can target other extensions with a different entry point.
        if (load !== loadRelease && declared !== workerPath && !files.has(workerPath)) return files;
        try {
          const bytes = await loadWorker();
          const same = (declared === workerPath || isLoader(files, declared)) && files.get(workerPath)?.equals(bytes);
          check(results, name, 'Chrome worker matches dist', same ? [] : [`${workerPath} differs from dist`], `${bytes.length} bytes`);
        } catch (error) {
          check(results, name, 'Chrome worker matches dist', [error.message]);
        }
      }
      return files;
    }, false, exception));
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
  const exception = process.argv.find(arg => arg.startsWith('--budget-exception='))?.slice('--budget-exception='.length);
  const results = [];
  const mv3 = new URL('../../packages/browser-extension/src/mv3/', import.meta.url);
  check(results, 'mv3', 'Agent JavaScript origin', agentCodeFailures(await readTree(fileURLToPath(mv3))));
  for (const browser of ['chrome', 'firefox']) {
    const dir = new URL(`../../packages/browser-extension/dist/${browser}/`, import.meta.url);
    results.push(...await audit(browser, browser, () => readTree(fileURLToPath(dir)), false, exception));
  }
  results.push(...await auditArchives({ requireArchives: process.argv.includes('--require-archives'), exception }));

  console.log('Target                       Result  Check                             Evidence');
  for (const [browser, status, name, evidence] of results) {
    console.log(`${browser.padEnd(29)}${status.padEnd(8)}${name.padEnd(34)}${evidence}`.trimEnd());
  }
  process.exitCode = results.some(([, status]) => status === 'FAIL') ? 1 : 0;
}
