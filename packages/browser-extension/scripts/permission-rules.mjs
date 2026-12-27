import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rolldown } from 'rolldown';

/**
 * Evaluates src/mv3/permission-rules-data.ts and returns the pure JSON payload written to mv3/permissions-rules.json.
 */
export async function buildPermissionRulesJson(root) {
  const bundle = await rolldown({
    cwd: root,
    input: './src/mv3/permission-rules-data.ts',
    platform: 'browser',
    treeshake: { moduleSideEffects: false },
    tsconfig: resolve(root, 'tsconfig.build.json'),
  });
  const temp = await mkdtemp(resolve(tmpdir(), 'browsen-perm-rules-'));
  try {
    const { output: [chunk] } = await bundle.generate({ format: 'esm', comments: false });
    const file = resolve(temp, 'rules.mjs');
    await writeFile(file, chunk.code);
    const mod = await import(pathToFileURL(file).href);
    const rules = mod.buildPermissionRules();
    for (const key of ['delicate', 'sensitiveChange', 'permanentDelete', 'oauthTool', 'actionUrl', 'actionLink']) {
      if (typeof rules?.[key] !== 'string' || !rules[key]) {
        throw new Error(`Invalid permission rule pattern: ${key}`);
      }
      new RegExp(rules[key], key === 'oauthTool' ? '' : 'u');
    }
    return rules;
  } finally {
    await bundle.close();
    await rm(temp, { recursive: true, force: true });
  }
}
