import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { rolldown } from 'rolldown';
import { audit, auditArchives, geckoDataCollection, serializedSmoke } from './audit-stores.mjs';
import { readZip, zip } from './zip.mjs';
import { writeReleaseFiles } from '../../packages/browser-extension/scripts/package-stores.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const fixtureWorker = Buffer.from(`
function watchPageShow(binding) {
  addEventListener('pageshow', event => { if (event.isTrusted && event.persisted) globalThis[binding]('persisted'); });
}
function idleSample() {}
const IDLE_SAMPLE = '"42:1"';
function collectPageText() {}
const PAGE_TEXT = '"fixture"';
function hasLargeCanvas() {}
const LARGE_CANVAS_EXPRESSION = 'true';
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

test('Chrome audits the declared internal worker, including its smoke and 200000-byte limit', async () => {
  const files = buildFiles();
  files.set('mv3/service-worker.js', Buffer.alloc(200_001));
  assert.deepEqual(failed(await audit('chrome', 'fixture', async () => files)), []);
  const broken = buildFiles(undefined, Buffer.from(fixtureWorker.toString().replace("globalThis[binding]('persisted')", 'missingReference()')));
  broken.set('mv3/service-worker.js', fixtureWorker);
  assert.equal(resultFor(await audit('chrome', 'fixture', async () => broken), 'Serialized worker smoke')[1], 'FAIL');
  for (const size of [200_000, 200_001]) {
    const padded = Buffer.concat([fixtureWorker, Buffer.alloc(size - fixtureWorker.length, ' ')]);
    const results = await audit('chrome', 'fixture', async () => buildFiles(undefined, padded));
    assert.equal(resultFor(results, 'Chrome worker size')[1], size === 200_000 ? 'PASS' : 'FAIL');
    assert.equal(resultFor(results, 'Serialized worker smoke')[1], 'PASS');
  }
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
    assert.deepEqual(serializedSmoke(Buffer.from(worker)), []);
    const broken = worker.replace(/function watchPageShow\([^)]*\)\s*\{/, '$& missingReference();');
    assert.match(serializedSmoke(Buffer.from(broken)).join('\n'), /watchPageShow: missingReference/);
  } finally {
    await bundle.close();
  }
});
