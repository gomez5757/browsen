import { execFileSync } from 'node:child_process';
import { copyFile, cp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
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
  treeshake: { moduleSideEffects: false },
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
  await copyFile(resolve(root, 'manifest.chrome.json'), resolve(output, 'manifest.json'));
  await copyFile(resolve(root, 'src/mv3/handover-card.css'), resolve(output, 'mv3/handover-card.css'));
  await cp(resolve(root, '_locales'), resolve(output, '_locales'), { recursive: true });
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
await writeFile(resolve(output, 'mv3/permissions-rules.json'), JSON.stringify(await buildPermissionRulesJson(root)));
console.log(`Built ${output}`);
