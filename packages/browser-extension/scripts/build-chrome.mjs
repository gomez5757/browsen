import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';
import { buildPageScripts } from './page-scripts.mjs';
import { buildPermissionRulesJson } from './permission-rules.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = resolve(root, 'dist/chrome');
const require = createRequire(import.meta.url);
execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.build.json'], {
  cwd: root, stdio: 'inherit',
});

const bundle = await rolldown({
  cwd: root,
  input: {
    'mv3/service-worker': './src/mv3/service-worker.ts',
    'popup/popup': './src/popup/popup.ts',
    'log/log': './src/log/log.ts',
  },
  platform: 'browser',
  treeshake: { moduleSideEffects: false, propertyReadSideEffects: false, unknownGlobalSideEffects: false },
  // Repeating every constant where it is used costs half a kilobyte of the worker budget.
  optimization: { inlineConst: false },
  tsconfig: resolve(root, 'tsconfig.build.json'),
});
try {
  await mkdir(output, { recursive: true });
  if (await realpath(output) !== resolve(await realpath(root), 'dist/chrome')) {
    throw new Error('Build output resolves outside its expected directory');
  }
  await rm(output, { recursive: true, force: true });
  await bundle.write({ dir: output, format: 'esm', comments: false, minify: { compress: true, mangle: { toplevel: true } } });
  await mkdir(resolve(output, 'popup'), { recursive: true });
  await copyFile(resolve(root, 'src/mv3/handover-card.css'), resolve(output, 'mv3/handover-card.css'));
  const firefoxOnlyKeys = new Set([
    'firefoxDescription', 'firefoxIntro', 'firefoxShare', 'firefoxPermissionDenied',
    'firefoxDelivered', 'firefoxDeliveryFailed', 'firefoxTabUnavailable',
  ]);
  for (const locale of await readdir(resolve(root, '_locales'))) {
    const data = JSON.parse(await readFile(resolve(root, '_locales', locale, 'messages.json'), 'utf8'));
    for (const key of firefoxOnlyKeys) delete data[key];
    await mkdir(resolve(output, '_locales', locale), { recursive: true });
    await writeFile(resolve(output, '_locales', locale, 'messages.json'), JSON.stringify(data));
  }
  for (const asset of ['popup.html', 'popup.css']) {
    await copyFile(resolve(root, 'src/popup', asset), resolve(output, 'popup', asset));
  }
  for (const asset of ['log.html', 'log.css']) {
    await copyFile(resolve(root, 'src/log', asset), resolve(output, 'log', asset));
  }
  await mkdir(resolve(output, 'icons'), { recursive: true });
  for (const size of [16, 32, 48, 128]) {
    await copyFile(resolve(root, `icons/icon-${size}.png`), resolve(output, `icons/icon-${size}.png`));
  }
  const repoRoot = resolve(root, '../..');
  for (const notice of ['LICENSE', 'NOTICE-UPSTREAM-MIT.txt']) {
    await copyFile(resolve(repoRoot, notice), resolve(output, notice));
  }
} finally {
  await bundle.close();
}
// Page scripts that only some tools use: minified like the worker and packaged as page/scripts.json, which the
// worker reads with chrome.runtime.getURL when a tool needs one (see src/mv3/page-scripts.ts).
await mkdir(resolve(output, 'page'), { recursive: true });
await writeFile(resolve(output, 'page/scripts.json'), JSON.stringify(await buildPageScripts(root)));
// The functions that run through chrome.scripting, in every frame, as one file it can inject (see src/mv3/foreign-frames.ts).
const frames = Object.entries(await buildPageScripts(root, './src/page/frames.ts')).map(([name, source]) => `${name}:${source}`);
await writeFile(resolve(output, 'page/frames.js'), `globalThis.__browsenFrames={${frames.join(',')}};\n`);
await writeFile(resolve(output, 'mv3/permissions-rules.json'), JSON.stringify(await buildPermissionRulesJson(root)));
// Chrome keeps running the stored worker of a loaded folder, even after a restart, until both the version and the worker's
// address change (tried in Chrome on 2026-12-23: either one alone is not enough). So both follow the content: a fourth
// version number and a one-line loader. version_name shows the plain version.
const hash = createHash('sha256');
for (const file of (await readdir(output, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
  .map(entry => resolve(entry.parentPath, entry.name)).sort()) {
  const data = await readFile(file);
  hash.update(file.endsWith('.png') ? data : data.toString('utf8').replaceAll('\r\n', '\n'));
}
hash.update(await readFile(resolve(root, 'manifest.chrome.json')));
const digest = hash.digest();
const loader = `mv3/service-worker-${digest.toString('hex', 0, 4)}.js`;
await writeFile(resolve(output, loader), "import './service-worker.js';\n");
const { manifest_version, name, version, ...manifest } = JSON.parse(await readFile(resolve(root, 'manifest.chrome.json'), 'utf8'));
await writeFile(resolve(output, 'manifest.json'), `${JSON.stringify({
  manifest_version, name, version: `${version}.${digest.readUInt16BE() || 1}`, version_name: version, ...manifest,
  background: { ...manifest.background, service_worker: loader },
}, null, 2)}\n`);
console.log(`Built ${output}`);
