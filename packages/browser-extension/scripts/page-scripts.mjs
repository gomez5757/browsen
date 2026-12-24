import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rolldown } from 'rolldown';
import { parseAst } from 'rolldown/parseAst';

function verifyOperationBoundaries(source) {
  const dispatch = parseAst(source).body[0].body.body.at(-1);
  const parts = source.slice(0, -2).split(/(?=case \d+:|default:)/);
  if (!source.endsWith('}}') || dispatch.type !== 'SwitchStatement' || dispatch.cases.at(-1)?.test !== null
      || parts.length !== dispatch.cases.length + 1 || dispatch.cases.some(({ start, end, test }, i) =>
        source.slice(start, end) !== parts[i + 1] || (test && (!Number.isInteger(test.value) || test.value === 25)))) {
    throw new Error('Cannot isolate packaged toolOp cases safely');
  }
}

/**
 * Bundles src/page/scripts.ts, or another entry, with the worker's minification and returns { name: function source }, the content of
 * page/scripts.json. Each export must stand alone: a shared top-level helper would be lost by toString, so any code
 * besides the exported functions fails the build.
 */
export async function buildPageScripts(root, entry = './src/page/scripts.ts') {
  const bundle = await rolldown({
    cwd: root, input: entry, platform: 'browser',
    treeshake: { moduleSideEffects: false }, tsconfig: resolve(root, 'tsconfig.build.json'),
  });
  const temp = await mkdtemp(resolve(tmpdir(), 'browsen-page-'));
  try {
    const { output: [chunk] } = await bundle.generate({ format: 'esm', comments: false, minify: { compress: true, mangle: { toplevel: true } } });
    const file = resolve(temp, 'scripts.mjs');
    await writeFile(file, chunk.code);
    const scripts = await import(pathToFileURL(file).href);
    const sources = Object.fromEntries(Object.entries(scripts).map(([name, fn]) => {
      if (typeof fn !== 'function') throw new Error(`Page script ${name} is not a function`);
      return [name, fn.toString()];
    }));
    const body = (await readFile(file, 'utf8')).replace(/export\s*\{[^}]*\};?\s*$/, '');
    if (body.length !== Object.values(sources).reduce((total, source) => total + source.length, 0)) {
      throw new Error('Page scripts must not share top-level code: each function has to work on its own');
    }
    if (Object.hasOwn(sources, 'toolOp')) verifyOperationBoundaries(sources.toolOp);
    return Object.fromEntries(Object.entries(sources).map(([name, src]) => [name, src.replace(/^((?:async\s+)?function)\s+[A-Za-z_$][\w$]*\s*\(/, '$1(')]));
  } finally {
    await bundle.close();
    await rm(temp, { recursive: true, force: true });
  }
}
