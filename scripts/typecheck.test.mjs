import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { typecheck } from './typecheck.mjs';

test('the solution covers every workspace with a typecheck command', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const workspace = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const packages = new Set(workspace.workspaces.flatMap(pattern => {
    if (!pattern.endsWith('/*')) return [pattern];
    const parent = pattern.slice(0, -2);
    return readdirSync(join(root, parent), { withFileTypes: true })
      .filter(entry => entry.isDirectory()).map(entry => `${parent}/${entry.name}`);
  }));
  const expected = [...packages].filter(path => JSON.parse(readFileSync(join(root, path, 'package.json'), 'utf8')).scripts?.typecheck)
    .map(path => resolve(root, path, 'tsconfig.json')).sort();
  const solution = JSON.parse(readFileSync(join(root, 'tsconfig.typecheck.json'), 'utf8'));
  assert.deepEqual(solution.references.map(reference => resolve(root, reference.path)).sort(), expected);
});

test('incremental checks invalidate imported packages and retain project-specific options', () => {
  const scratch = fileURLToPath(new URL('../.benchmarks/', import.meta.url));
  mkdirSync(scratch, { recursive: true });
  const fixture = mkdtempSync(join(scratch, 'typecheck-'));
  const write = (path, content) => writeFileSync(join(fixture, path), typeof content === 'string' ? content : JSON.stringify(content));
  try {
    mkdirSync(join(fixture, 'dependency'));
    mkdirSync(join(fixture, 'consumer'));
    const options = { strict: true, noEmit: true, declaration: true, target: 'ES2022', module: 'NodeNext', types: [], lib: ['ES2022'] };
    write('tsconfig.json', { files: [], references: [{ path: './dependency' }, { path: './consumer' }] });
    write('dependency/tsconfig.json', { compilerOptions: options, include: ['*.ts'] });
    write('consumer/tsconfig.json', { compilerOptions: { ...options, lib: ['ES2022', 'DOM'] }, include: ['*.ts'] });
    write('dependency/index.ts', 'export const value = 1;');
    write('dependency/contract.d.ts', 'export declare const amount: number;');
    write('consumer/index.ts', "import { value } from '../dependency/index.js'; import { amount } from '../dependency/contract.js'; const number: number = value; const total: number = amount; document.title = String(number + total);");
    const config = join(fixture, 'tsconfig.json');
    assert.deepEqual(typecheck(config), []);
    const checked = [];
    assert.deepEqual(typecheck(config, { onProjectCheck: path => checked.push(path) }), []);
    assert.deepEqual(checked, [], 'unchanged projects should use the native build cache');

    write('dependency/index.ts', "export const value = 'changed';");
    const changed = typecheck(config);
    assert(changed.some(diagnostic => diagnostic.code === 2322 && diagnostic.file?.fileName.endsWith('/consumer/index.ts')),
      'an imported package change must invalidate the consumer even without projectReferences');

    write('dependency/index.ts', 'export const value = 1;');
    write('dependency/contract.d.ts', 'export declare const amount: string;');
    assert(typecheck(config).some(diagnostic => diagnostic.code === 2322 && diagnostic.file?.fileName.endsWith('/consumer/index.ts')),
      'an imported declaration change must invalidate the consumer too');

    write('dependency/index.ts', 'export const value = document.title;');
    assert(typecheck(config).some(diagnostic => diagnostic.code === 2584 && diagnostic.file?.fileName.endsWith('/dependency/index.ts')),
      'DOM types from the consumer must not leak into a project without DOM');

    write('dependency/index.ts', 'export const value = 1;');
    write('dependency/contract.d.ts', 'export declare const amount: number;');
    write('external.d.ts', 'export declare const amount: number;');
    write('consumer/index.ts', "import { amount } from '../external.js'; const total: number = amount;");
    assert.deepEqual(typecheck(config), []);
    write('external.ts', "export const amount = 'new resolution';");
    assert(typecheck(config).some(diagnostic => diagnostic.code === 2322),
      'a newly created module candidate outside the roots must invalidate resolution');

    mkdirSync(join(fixture, 'node_modules', 'contract-types'), { recursive: true });
    write('node_modules/contract-types/package.json', { name: 'contract-types', version: '1.0.0', exports: { types: './number.d.ts' } });
    write('node_modules/contract-types/number.d.ts', 'export declare const amount: number;');
    write('node_modules/contract-types/string.d.ts', 'export declare const amount: string;');
    write('consumer/index.ts', "import { amount } from 'contract-types'; const total: number = amount;");
    assert.deepEqual(typecheck(config), []);
    write('node_modules/contract-types/package.json', { name: 'contract-types', version: '1.0.0', exports: { types: './string.d.ts' } });
    assert(typecheck(config).some(diagnostic => diagnostic.code === 2322),
      'changing only package exports must invalidate the consumer');
    assert(typecheck(config).some(diagnostic => diagnostic.code === 2322),
      'cached diagnostics must remain visible on an unchanged failing run');
  } finally {
    assert.equal(dirname(resolve(fixture)), resolve(scratch));
    rmSync(fixture, { recursive: true, force: true });
  }
});
