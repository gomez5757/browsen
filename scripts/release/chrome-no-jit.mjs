import { registerHooks } from 'node:module';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

// Scope the release-only bundler adapter to the existing Chrome build entry.
const entry = pathToFileURL(process.argv[1]).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (specifier !== 'rolldown' || context.parentURL !== entry) return result;
    const adapter = `
      import { rolldown as build } from ${JSON.stringify(result.url)};
      import { noZodJit } from ${JSON.stringify(import.meta.url)};
      export function rolldown(options) {
        return build({ ...options, plugins: [...(options.plugins ?? []), noZodJit()] });
      }
    `;
    return { url: 'data:text/javascript,' + encodeURIComponent(adapter), shortCircuit: true };
  },
});

export function noZodJit() {
  let sawZod = false;
  let replaced = 0;
  return {
    name: 'browsen-release-zod-no-jit',
    transform(code, id) {
      if (basename(id) !== 'schemas.js' || !/[/\\]zod[/\\]v4[/\\]core[/\\]schemas\.js$/.test(id)) return;
      sawZod = true;
      const source = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
      const declarations = source.statements.flatMap(statement =>
        ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : []);
      const regular = declarations.find(declaration => declaration.name.getText(source) === '$ZodObject');
      const jit = declarations.find(declaration => declaration.name.getText(source) === '$ZodObjectJIT');
      if (!regular || !jit?.initializer ||
          !jit.initializer.getText(source).includes('$ZodObject.init(inst, def)')) {
        throw new Error('Zod object implementation changed; review the Chrome release adapter');
      }
      replaced++;
      // Rollup-compatible tree shaking drops the unused JIT compiler and its CSP probe.
      return code.slice(0, jit.initializer.getFullStart()) + ' $ZodObject' + code.slice(jit.initializer.end);
    },
    generateBundle() {
      if (sawZod && replaced !== 1) throw new Error(`Expected one Zod object implementation, found ${replaced}`);
    },
  };
}
