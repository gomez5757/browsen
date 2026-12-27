import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { rolldown } from 'rolldown';
import { agentCodeFailures, audit, auditArchives, evalFailures, geckoDataCollection, serializedSmoke } from './audit-stores.mjs';
import { readZip, zip } from './zip.mjs';
import { writeReleaseFiles } from '../../packages/browser-extension/scripts/package-stores.mjs';
import { buildPageScripts } from '../../packages/browser-extension/scripts/page-scripts.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const fixtureWorker = Buffer.from(`
function idleSample() { return '42:1'; }
function frameText() { return 'fixture'; }
function hasLargeCanvas() { return true; }
function readStateScripts() { return [{ source: 'next', text: '{}' }]; }
function resourceSnapshot() { return { url: 'https://example.test/', resources: [{ name: 'asset.js', duration: 10 }] }; }
`);

function buildFiles(manifest = { background: { service_worker: 'custom/worker.js' } }, worker = fixtureWorker) {
  return new Map([
    ['manifest.json', Buffer.from(JSON.stringify(manifest))],
    ['custom/worker.js', worker],
    ['LICENSE', Buffer.from('License')],
    ['NOTICE-UPSTREAM-MIT.txt', Buffer.from('Notice')],
  ]);
}

const failed = results => results.filter(([, status]) => status === 'FAIL');
const resultFor = (results, name) => results.find(([, , check]) => check === name);

test('only free-js.ts can dispatch agent expressions, including via CDP aliases', () => {
  const authorized = ['free-js.ts', "send(tab, 'Runtime.evaluate', {expression: step.code})"];
  assert.deepEqual(agentCodeFailures(new Map([authorized, ['read.ts', "evaluate(tab, 'document.title')"]])), []);
  for (const code of [
    authorized[1], 'sendQ(tab, RT_EVAL, {expression: code})', 'evaluate(tab, step.js)',
    "client.send('Runtime.evaluate', {expression: request.code})",
    "import { evaluate as run } from './cdp-session.js'; run(tab, input)",
    "const method = 'Runtime.callFunctionOn'; send(tab, method, {functionDeclaration: input})",
    "dataEval(tab, {expression: '1', ...options})", 'callPage(tab, receiver, step.fn, [])',
    'evaluate(tab, pageCall(step.script))', 'eval(input)', '(0,eval)(input)', '(0, eval)(input)',
    '(void 0, globalThis.eval)(input)', 'globalThis.eval(input)', "globalThis['eval'](input)",
  ]) {
    const errors = agentCodeFailures(new Map([authorized, ['nested/free-js.ts', code]]));
    assert.match(errors.join(' '), /nested\/free-js\.ts:1: .*outside authorized/, code);
  }
  assert.ok(agentCodeFailures(new Map([['free-js.ts', 'eval(step.code)']])).length);
});

test('detects indirect eval aliases and allowlists only free-js.ts in the Chrome worker', async () => {
  const authorized = 'const expression = "Promise.resolve((0,eval)(" + code + "))";';
  assert.deepEqual(evalFailures('chrome', [['mv3/service-worker.js', Buffer.from(authorized)]]), []);
  assert.deepEqual(evalFailures('firefox', [['mv3/service-worker.js', Buffer.from(authorized)]]), ['mv3/service-worker.js']);
  assert.deepEqual(evalFailures('chrome', [['custom/worker.js', Buffer.from(authorized)]]), ['custom/worker.js']);
  assert.deepEqual(evalFailures('chrome', [['mv3/service-worker.js', Buffer.from(authorized + ' (0, eval)(x);')]]), ['mv3/service-worker.js']);
  for (const snippet of ['(0,eval)(x)', '(0, eval)(x)', '(void 0, globalThis.eval)(x)', 'globalThis.eval(x)', "globalThis['eval'](x)"]) {
    const files = buildFiles();
    files.set('custom/worker.js', Buffer.from(snippet));
    const rows = await audit('chrome', 'fixture', async () => files);
    assert.deepEqual(resultFor(rows, 'eval() or new Function()').slice(1), ['FAIL', 'eval() or new Function()', 'custom/worker.js'], snippet);
  }
});

test('Chrome requires explicit reviewer justification rows for host_permissions', async () => {
  const justified = buildFiles({ host_permissions: ['http://*/*', 'https://*/*'] });
  assert.equal(resultFor(await audit('chrome', 'fixture', async () => justified), 'Permission justifications')[1], 'PASS');
  const missing = buildFiles({ host_permissions: ['https://unlisted.example/*'] });
  const row = resultFor(await audit('chrome', 'fixture', async () => missing), 'Permission justifications');
  assert.equal(row[1], 'FAIL');
  assert.equal(row[3], 'https://unlisted.example/*');
});

test('extension worker, popup and archive code reject eval, Function and remote loaders', async () => {
  for (const [path, code, check] of [
    ['custom/worker.js', 'eval(input)', 'eval() or new Function()'],
    ['popup.js', 'new Function(input)', 'eval() or new Function()'],
    ['popup.html', '<script src="https://example.test/script"></script>', 'Remote executable URLs'],
    ['chunk.js', 'importScripts(url)', 'Remote executable URLs'],
    ['popup.js', 'import(remote)', 'Remote executable URLs'],
  ]) {
    const files = buildFiles();
    files.set(path, Buffer.from(code));
    const rows = await audit('chrome', 'fixture', async () => files);
    assert.deepEqual(resultFor(rows, check).slice(1), ['FAIL', check, path]);
    const archives = archiveFixture();
    archives.set('browsen-firefox-amo.xpi', zip(files));
    const archived = await auditArchives({ load: archiveLoader(archives) });
    assert.equal(resultFor(archived.filter(([target]) => target.endsWith('.xpi')), check)[1], 'FAIL');
  }
});

test('both browsers reject additional API and host grants, including optional permissions', async () => {
  for (const browser of ['chrome', 'firefox']) {
    for (const field of ['permissions', 'optional_permissions', 'host_permissions', 'optional_host_permissions']) {
      const grant = field.includes('host') ? '<all_urls>' : 'history';
      const rows = await audit(browser, 'fixture', async () => buildFiles({ [field]: [grant] }));
      const row = resultFor(rows, 'Manifest permission allowlist');
      assert.equal(row[1], 'FAIL');
      assert.equal(row[3], `${field}: ${grant}`);
    }
  }
});

async function temporaryRepository(t) {
  const directory = await mkdtemp(join(root, '.release-audit-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const repository = join(directory, 'repo');
  await mkdir(repository);
  return { directory, repository };
}

test('ZIP bytes are stable across line endings and preserve binary entries', () => {
  const binary = Buffer.from([255, 13, 10]);
  const files = ending => new Map([
    ['LICENSE', Buffer.from('License' + ending)],
    ['NOTICE-UPSTREAM-MIT.txt', Buffer.from('Notice' + ending)],
    ['nested/script.js', Buffer.from('Script' + ending)],
    ['invalid-utf8.js', binary],
    ['image.png', binary],
    ['empty.txt', Buffer.alloc(0)],
  ]);
  const archive = zip(files('\n'));
  assert.deepEqual(zip(files('\r\n')), archive);
  assert.deepEqual(readZip(archive), files('\n'));
  assert.throws(() => readZip(archive.subarray(0, -1)), /central directory/);
});

test('ZIP local CRC, sizes and flags must match the central directory', () => {
  const original = zip(new Map([['entry.txt', Buffer.from('fixture')]]));
  for (const [field, offset, width] of [['CRC', 14, 4], ['compressed size', 18, 4], ['size', 22, 4], ['flags', 6, 2]]) {
    const archive = Buffer.from(original);
    if (width === 4) archive.writeUInt32LE(archive.readUInt32LE(offset) ^ 1, offset);
    else archive.writeUInt16LE(archive.readUInt16LE(offset) ^ 8, offset);
    assert.throws(() => readZip(archive), /Invalid ZIP local entry/, field);
  }
});

test('Chrome audits the declared internal worker, including its smoke and 220000-byte limit', async () => {
  const files = buildFiles();
  files.set('mv3/service-worker.js', Buffer.alloc(220_001));
  assert.deepEqual(failed(await audit('chrome', 'fixture', async () => files)), []);
  const broken = buildFiles(undefined, Buffer.from(fixtureWorker.toString().replace('function readStateScripts() {', '$& missingReference();')));
  broken.set('mv3/service-worker.js', fixtureWorker);
  assert.equal(resultFor(await audit('chrome', 'fixture', async () => broken), 'Serialized worker smoke')[1], 'FAIL');
  for (const size of [220_000, 220_001]) {
    const padded = Buffer.concat([fixtureWorker, Buffer.alloc(size - fixtureWorker.length, ' ')]);
    const results = await audit('chrome', 'fixture', async () => buildFiles(undefined, padded));
    assert.equal(resultFor(results, 'Chrome worker size')[1], size === 220_000 ? 'PASS' : 'FAIL');
    assert.equal(resultFor(results, 'Serialized worker smoke')[1], 'PASS');
  }
});

test('Chrome audits the worker behind the build loader, and no other loader', async () => {
  const files = buildFiles();
  const manifest = JSON.parse(files.get('manifest.json'));
  manifest.background = { service_worker: 'mv3/service-worker-0a1b2c3d.js', type: 'module' };
  files.set('manifest.json', Buffer.from(JSON.stringify(manifest)));
  files.set('mv3/service-worker-0a1b2c3d.js', Buffer.from("import './service-worker.js';\n"));
  files.set('mv3/service-worker.js', Buffer.concat([fixtureWorker, Buffer.alloc(220_001 - fixtureWorker.length, ' ')]));
  assert.equal(resultFor(await audit('chrome', 'fixture', async () => files), 'Chrome worker size')[1], 'FAIL');
  files.set('mv3/service-worker-0a1b2c3d.js', Buffer.from("import './service-worker.js'; other();\n"));
  assert.match(resultFor(await audit('chrome', 'fixture', async () => files), 'Chrome declared worker')[3], /0a1b2c3d/);
});

test('reports transitive worker chunks and decoded page script bytes separately', async () => {
  const files = buildFiles(undefined, Buffer.concat([fixtureWorker, Buffer.from("import './chunk.js';")]));
  files.set('custom/chunk.js', Buffer.from("import '../other.js';"));
  files.set('other.js', Buffer.from('//é'));
  files.set('page/scripts.json', Buffer.from(JSON.stringify({ sample: '()=>"é"' })));
  const rows = await audit('chrome', 'fixture', async () => files);
  assert.match(resultFor(rows, 'Imported worker chunks')[3], /custom\/chunk.js: 21 bytes, other.js: 4 bytes/);
  assert.match(resultFor(rows, 'Page script bytes')[3], /8 JS bytes/);
});

test('budget exceptions are documented and never override the hard limit', async () => {
  for (const size of [195_001, 199_999, 220_001]) {
    const worker = Buffer.concat([fixtureWorker, Buffer.alloc(size - fixtureWorker.length, ' ')]);
    const load = async () => buildFiles(undefined, worker);
    const run = async reason => resultFor(await audit('chrome', 'fixture', load, false, reason), 'Chrome worker size');
    assert.equal((await run(' '))[1], 'FAIL');
    const result = await run('release note #42');
    assert.equal(result[1], size > 220_000 ? 'FAIL' : 'PASS');
    if (size < 200_000) assert.match(result[3], /budget_exceeded.*release note #42/);
  }
});

test('Chrome worker loads only packaged files and page scripts stay single functions', async () => {
  const worker = Buffer.from(fixtureWorker.toString().replace(/function readStateScripts\(\) \{.*\n/, '')
    + 'async function load() { return fetch(chrome.runtime.getURL(`page/scripts.json`)); }\n');
  const pageScripts = { readStateScripts: "function(){return [{ source: 'next', text: '{}' }]}", other: 'async (a) => a' };
  const files = buildFiles(undefined, worker);
  files.set('page/scripts.json', Buffer.from(JSON.stringify(pageScripts)));
  const results = await audit('chrome', 'fixture', async () => files);
  assert.deepEqual(failed(results), []);
  assert.equal(resultFor(results, 'Worker loads only packaged files')[3], 'page/scripts.json');
  for (const [script, check] of [
    ["function(){}),fetch('x'),(function(){}", 'Packaged page scripts'],
    ['function(){};function(){}', 'Packaged page scripts'],
    ['1', 'Packaged page scripts'],
    ['function(){ return eval("1") }', 'eval() or new Function()'],
  ]) {
    const broken = new Map(files).set('page/scripts.json', Buffer.from(JSON.stringify({ ...pageScripts, other: script })));
    assert.equal(resultFor(await audit('chrome', 'fixture', async () => broken), check)[1], 'FAIL', script);
  }
  for (const content of ['[]', '{"a":1}', 'not json']) {
    const broken = new Map(files).set('page/scripts.json', Buffer.from(content));
    assert.equal(resultFor(await audit('chrome', 'fixture', async () => broken), 'Packaged page scripts')[1], 'FAIL', content);
  }
  for (const call of ['fetch(url)', 'fetch(`https://example.test/a.json`)', 'fetch(chrome.runtime.getURL(`page/${name}.json`))',
    'fetch(chrome.runtime.getURL(`page/missing.json`))']) {
    const broken = new Map(files).set('custom/worker.js', Buffer.concat([worker, Buffer.from(call)]));
    assert.equal(resultFor(await audit('chrome', 'fixture', async () => broken), 'Worker loads only packaged files')[1], 'FAIL', call);
  }
  const missing = new Map(files);
  missing.delete('page/scripts.json');
  assert.equal(resultFor(await audit('chrome', 'fixture', async () => missing), 'Worker loads only packaged files')[1], 'FAIL');
  assert.equal(resultFor(await audit('chrome', 'fixture', async () => missing), 'Serialized worker smoke')[1], 'FAIL');
});

test('Chrome requires a declared worker that exists inside the extension', async () => {
  for (const path of [undefined, '', 1, 'https://example.test/worker.js', '//example.test/worker.js',
    '/worker.js', '../worker.js', 'nested/../worker.js', 'nested\\worker.js', 'worker.js?x', 'worker.js#x', 'missing.js']) {
    const files = buildFiles({ background: { service_worker: path } });
    files.set('mv3/service-worker.js', fixtureWorker);
    const results = await audit('chrome', 'fixture', async () => files);
    for (const name of ['Chrome declared worker', 'Chrome worker size', 'Serialized worker smoke']) {
      assert.equal(resultFor(results, name)[1], 'FAIL', `${String(path)}: ${name}`);
    }
  }
});

test('Gecko data declarations follow Mozilla required and optional types', () => {
  const personal = ['authenticationInfo', 'bookmarksInfo', 'browsingActivity', 'financialAndPaymentInfo',
    'healthInfo', 'locationInfo', 'personalCommunications', 'personallyIdentifyingInfo', 'searchTerms',
    'websiteActivity', 'websiteContent'];
  for (const declaration of [{ required: ['none'] }, { required: personal },
    { required: ['none'], optional: [...personal, 'technicalAndInteraction'] }, { required: ['none'], optional: [] }]) {
    assert.deepEqual(geckoDataCollection(declaration), []);
  }
  for (const declaration of [undefined, {}, { required: [] }, { required: 'none' },
    { required: ['none', 'websiteActivity'] }, { required: ['none', 'none'] },
    { required: ['technicalAndInteraction'] }, { required: ['unknown'] },
    { required: ['none'], optional: ['none'] }, { required: ['none'], optional: ['unknown'] },
    { required: ['none'], optional: 'websiteActivity' }]) {
    assert.notEqual(geckoDataCollection(declaration).length, 0, JSON.stringify(declaration));
  }
});

function archiveFixture() {
  const files = new Map([
    ['browsen-chrome-mv3.zip', zip(buildFiles())],
    ['browsen-firefox-amo.xpi', zip(buildFiles({ incognito: 'not_allowed',
      browser_specific_settings: { gecko: { data_collection_permissions: { required: ['none'] } } } }))],
    ['browsen-amo-source.zip', zip(new Map([['source.ts', Buffer.from('source')]]))],
  ]);
  files.set('SHA256SUMS.txt', Buffer.from([...files].map(([name, content]) =>
    `${createHash('sha256').update(content).digest('hex')}  ${name}`).join('\n') + '\n'));
  return files;
}

function archiveLoader(files) {
  return async name => {
    if (!files.has(name)) throw Object.assign(new Error(`Missing ${name}`), { code: 'ENOENT' });
    return files.get(name);
  };
}

test('bare audit permits missing archives while required mode needs all three and SHA256SUMS', async () => {
  assert.deepEqual(await auditArchives({ load: archiveLoader(new Map()) }), []);
  assert.deepEqual(failed(await auditArchives({ requireArchives: true, load: archiveLoader(archiveFixture()) })), []);
  for (const name of [...archiveFixture().keys()]) {
    const files = archiveFixture();
    files.delete(name);
    const results = await auditArchives({ requireArchives: true, load: archiveLoader(files) });
    assert.ok(failed(results).some(([target]) => target === name), name);
  }
});

test('required archive audit rejects checksum mismatches, missing entries, malformed and duplicate sums', async () => {
  const changed = archiveFixture();
  changed.set('browsen-amo-source.zip', zip(new Map([['source.ts', Buffer.from('changed')]])));
  const mismatch = await auditArchives({ requireArchives: true, load: archiveLoader(changed) });
  assert.equal(resultFor(mismatch.filter(([target]) => target === 'browsen-amo-source.zip'), 'Release SHA-256')[1], 'FAIL');
  for (const change of [text => text.split('\n').slice(1).join('\n'), text => text + text.split('\n')[0] + '\n',
    text => 'invalid\n' + text]) {
    const files = archiveFixture();
    files.set('SHA256SUMS.txt', Buffer.from(change(files.get('SHA256SUMS.txt').toString())));
    const results = await auditArchives({ requireArchives: true, load: archiveLoader(files) });
    assert.equal(resultFor(results, 'Release checksums readable')[1], 'FAIL');
  }
  const corrupt = archiveFixture();
  corrupt.set('browsen-amo-source.zip', Buffer.from('not a ZIP'));
  const results = await auditArchives({ requireArchives: true, load: archiveLoader(corrupt) });
  assert.equal(resultFor(results.filter(([target]) => target === 'browsen-amo-source.zip'), 'Release archive readable')[1], 'FAIL');
});

test('release output replaces files atomically and removes temporary files after rename failure', async t => {
  const { repository } = await temporaryRepository(t);
  const directory = join(repository, 'dist/releases');
  await writeReleaseFiles(new Map([['archive.zip', Buffer.from('old')]]), directory, repository);
  await writeReleaseFiles(new Map([['archive.zip', Buffer.from('new complete archive')]]), directory, repository);
  assert.equal(await readFile(join(directory, 'archive.zip'), 'utf8'), 'new complete archive');
  assert.deepEqual(await readdir(directory), ['archive.zip']);
  await assert.rejects(writeReleaseFiles(new Map([['archive.zip', null]]), directory, repository), { code: 'ERR_INVALID_ARG_TYPE' });
  assert.equal(await readFile(join(directory, 'archive.zip'), 'utf8'), 'new complete archive');
  assert.deepEqual(await readdir(directory), ['archive.zip']);
  await mkdir(join(directory, 'blocked.zip'));
  await writeFile(join(directory, 'blocked.zip', 'original.txt'), 'original');
  await assert.rejects(writeReleaseFiles(new Map([['blocked.zip', Buffer.from('replacement')]]), directory, repository));
  assert.equal(await readFile(join(directory, 'blocked.zip', 'original.txt'), 'utf8'), 'original');
  assert.deepEqual((await readdir(directory)).sort(), ['archive.zip', 'blocked.zip']);
  await assert.rejects(writeReleaseFiles(new Map([['../escape.zip', Buffer.from('escape')]]), directory, repository), /Invalid release filename/);
});

test('release output rejects lexical escapes and directory junctions outside the repository before writing', async t => {
  const { directory, repository } = await temporaryRepository(t);
  const outside = join(directory, 'outside');
  await mkdir(outside);
  await assert.rejects(writeReleaseFiles(new Map([['archive.zip', Buffer.from('escape')]]), outside, repository), /outside the repository/);
  const link = join(repository, 'releases');
  await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    for (const output of [link, join(link, 'missing-child')]) {
      await assert.rejects(writeReleaseFiles(new Map([['archive.zip', Buffer.from('escape')]]), output, repository), /resolves outside/);
    }
    assert.deepEqual(await readdir(outside), []);
  } finally {
    await unlink(link);
  }
});

test('serialized page code survives Rolldown compression and fails on a missing reference', async () => {
  const extension = resolve(root, 'packages/browser-extension');
  const bundle = await rolldown({
    cwd: extension,
    input: { 'mv3/service-worker': './src/mv3/service-worker.ts' },
    platform: 'browser',
    treeshake: { moduleSideEffects: false },
    tsconfig: resolve(extension, 'tsconfig.build.json'),
    resolve: { alias: { '@browsen/core-protocol/extension': resolve(root, 'packages/core-protocol/src/extension.ts') } },
  });
  try {
    const { output } = await bundle.generate({ format: 'esm', comments: false, minify: { compress: true, mangle: false } });
    const worker = output.find(part => part.fileName === 'mv3/service-worker.js').code;
    const pageScripts = await buildPageScripts(extension);
    assert.deepEqual(serializedSmoke(Buffer.from(worker), pageScripts), []);
    const brokenPage = { ...pageScripts, readStateScripts: pageScripts.readStateScripts.replace(/\{/, '$& missingReference();') };
    assert.match(serializedSmoke(Buffer.from(worker), brokenPage).join('\n'), /readStateScripts: missingReference/);
  } finally {
    await bundle.close();
  }
});

test('page scripts fail the build when a function leans on shared top-level code', async t => {
  const { directory } = await temporaryRepository(t);
  await mkdir(join(directory, 'src/page'), { recursive: true });
  await writeFile(join(directory, 'tsconfig.build.json'), '{}');
  const script = join(directory, 'src/page/scripts.ts');
  await writeFile(script, 'export function alone(a: number) { return a * 2; }\n');
  assert.deepEqual(Object.keys(await buildPageScripts(directory)), ['alone']);
  await writeFile(script, 'const shared = (a: number) => a * Math.random();\nexport function leans(a: number) { return shared(a) + shared(a + 1); }\n');
  await assert.rejects(buildPageScripts(directory), /must not share top-level code/);
});
