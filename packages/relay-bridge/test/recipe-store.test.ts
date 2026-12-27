import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordRecipe } from '../src/recipes/recorder.js';
import { RecipeStore, toStoredRecipe, type Recipe } from '../src/recipes/store.js';

const recipe: Recipe = { id: 'example', url: 'https://example.test/', steps: [{ do: 'tree' }] };

it.each([
  [['Search', 'Portal'], ['Results', 'Portal'], { text: 'Results' }],
  [['Search', 'Portal'], ['Search', 'Portal results'], { text: 'Portal results' }],
  [['Search', 'Portal'], ['Search', 'Portal'], undefined],
] as const)('proposes an expectation from a changed heading or title', (start, end, expectPage) => {
  const draft = recordRecipe('example', { url: recipe.url, steps: [], labels: [start, end] });
  expect(draft.expect).toEqual(expectPage);
});

describe('RecipeStore', () => {
  let temporary: string;
  let dir: string;
  let store: RecipeStore;

  beforeEach(async () => {
    temporary = await mkdtemp(join(tmpdir(), 'browsen-recipes-'));
    dir = join(temporary, 'recipes');
    store = new RecipeStore(dir);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(temporary, { recursive: true, force: true });
  });

  it('creates the directory and saves, lists, and loads a recipe', async () => {
    vi.stubEnv('BROWSEN_RECIPES_DIR', dir);
    const saved: Recipe = {
      ...recipe,
      description: 'Open a report',
      params: { report: { type: 'string', description: 'Report name' } },
      steps: [{ do: 'click', id: 'open', find: { role: 'button', name: '{{report}}', exact: true } }],
    };
    expect(await store.list()).toEqual([]);
    await store.save(saved);
    expect(await new RecipeStore().load(saved.id)).toEqual({
      ...saved, params: { report: { type: 'string', required: true, description: 'Report name' } },
    });
    expect(await store.list()).toEqual([{
      id: 'example', description: 'Open a report', origin: 'https://example.test',
      params: [{ name: 'report', type: 'string', required: true, secret: false, description: 'Report name' }],
    }]);
    await store.save({ ...saved, description: 'Updated' });
    expect((await store.load(saved.id)).description).toBe('Updated');
    expect(await readdir(dir)).toEqual(['example.json']);
    await expect(store.load('missing')).rejects.toThrow(/^RECIPE_NOT_FOUND$/);
  });

  it('reports invalid JSON, schema, and filename mismatches while listing valid recipes', async () => {
    await store.save(recipe);
    await Promise.all([
      writeFile(join(dir, 'bad-json.json'), '{'),
      writeFile(join(dir, 'bad-schema.json'), JSON.stringify({ ...recipe, id: 'bad-schema', extra: true })),
      writeFile(join(dir, 'mismatch.json'), JSON.stringify(recipe)),
      writeFile(join(dir, 'Bad-id.json'), JSON.stringify(recipe)),
      writeFile(join(dir, 'scratch.tmp'), 'ignored'),
    ]);
    expect(await store.list()).toEqual([
      { id: 'Bad-id', error: expect.stringMatching(/^RECIPE_INVALID:/) },
      { id: 'bad-json', error: expect.stringMatching(/^RECIPE_INVALID:/) },
      { id: 'bad-schema', error: expect.stringMatching(/^RECIPE_INVALID:/) },
      { id: 'example', description: undefined, origin: 'https://example.test', params: [] },
      { id: 'mismatch', error: expect.stringMatching(/^RECIPE_INVALID:/) },
    ]);
  });

  it('rejects traversal ids in load and save', async () => {
    await mkdir(dir);
    await writeFile(join(temporary, 'outside.json'), JSON.stringify(recipe));
    for (const id of ['../outside', '..\\outside', 'a/b', '%2e%2e', 'a\n', 'x'.repeat(65)]) {
      await expect(store.load(id)).rejects.toThrow(/^RECIPE_INVALID:/);
      await expect(store.save({ ...recipe, id })).rejects.toThrow(/^RECIPE_INVALID:/);
    }
    expect(await readdir(dir)).toEqual([]);
  });

  it('rejects recipes reached through a linked parent and caps the file size', async () => {
    await store.save(recipe);
    const alias = join(temporary, 'alias');
    await symlink(temporary, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(new RecipeStore(join(alias, 'recipes')).load(recipe.id)).rejects.toThrow('regular recipe file');
    await writeFile(join(dir, 'example.json'), Buffer.alloc(1024 * 1024 + 1));
    await expect(store.load(recipe.id)).rejects.toThrow('size limit');
    await expect(store.save({ ...recipe, steps: [{ do: 'fill', value: 'x'.repeat(1024 * 1024) }] }))
      .rejects.toThrow('size limit');
  });

  it('converts a recorded draft into validated runnable steps with reusable find targets', async () => {
    const origin = 'https://example.test';
    const draft = recordRecipe('recorded', [
      { origin, outcome: 'human', stepId: 'snapshot', action: { kind: 'snapshot' } },
      { origin, outcome: 'applied', stepId: 'fill', action: { kind: 'fill', selector: '#amount', text: '{{amount}}' } },
      { origin, outcome: 'human', stepId: 'click', action: { kind: 'click', selector: '#save' } },
      { origin, outcome: 'human', stepId: 'scroll', action: { kind: 'scroll', deltaX: 0, deltaY: 400 } },
    ], { amount: 'integer' });
    const options = {
      url: recipe.url,
      findForSelector: (selector: string) => selector === '#amount'
        ? { name: 'Amount', role: 'textbox', exact: true } : { name: 'Save', role: 'button', exact: true },
    };
    const converted = toStoredRecipe(draft, options);
    await store.save(converted);
    expect(store.materialize(await store.load(converted.id), { amount: '9007199254740993' })).toMatchObject({
      origin,
      steps: [
        { do: 'tree' },
        { do: 'fill', find: { name: 'Amount', role: 'textbox', exact: true }, value: '9007199254740993' },
        { do: 'click', find: { name: 'Save', role: 'button', exact: true } },
        { do: 'scroll', dx: 0, dy: 400 },
      ],
    });
    expect(() => toStoredRecipe(draft, { url: recipe.url })).toThrow('reusable find target');
    expect(() => toStoredRecipe(draft, { ...options, url: 'https://other.test' })).toThrow('share the recipe URL origin');
    expect(() => toStoredRecipe({ ...draft, sha256: '0'.repeat(64) }, options)).toThrow('invalid recorded recipe draft');
  });

  it('takes a parameter named with accents, as the columns of a Spanish table are', async () => {
    const accented = { ...recipe, id: 'accents', params: { 'Número': { type: 'string' as const } },
      steps: [{ do: 'click', find: { role: 'button', name: '{{Número}}', exact: true } }] };
    await store.save(accented as never);
    expect(store.materialize(await store.load('accents'), { 'Número': 'F-11' })).toMatchObject({ steps: [{ find: { name: 'F-11' } }] });
  });

  it('rejects a step ref and points to find', async () => {
    await expect(store.save({ ...recipe, steps: [{ do: 'click', ref: 'e3' }] }))
      .rejects.toThrow(/^RECIPE_INVALID:.*use find/);
  });

  it('checks goto origins before saving and after substitution', async () => {
    await expect(store.save({ ...recipe, steps: [{ do: 'goto', url: 'http://example.test/' }] }))
      .rejects.toThrow(/^RECIPE_INVALID:.*origin/);
    await expect(store.save({ ...recipe, url: 'file:///tmp/recipes' }))
      .rejects.toThrow(/^RECIPE_INVALID:/);
    const templated: Recipe = {
      ...recipe,
      steps: [{ do: 'goto', url: 'https://{{target}}@example.test/report' }],
      params: { target: { type: 'string' } },
    };
    await store.save(templated);
    expect(() => store.materialize(templated, { target: 'elsewhere.test/#' }))
      .toThrow(/^RECIPE_INVALID:.*origin/);
  });

  it('substitutes deep values and the URL, applies defaults, and returns secrets as strings', () => {
    const templated: Recipe = {
      ...recipe,
      url: 'https://example.test/{{report}}?page={{page}}',
      params: {
        report: { type: 'string' },
        page: { type: 'number', default: 3, secret: true },
        token: { type: 'string', secret: true },
        suffix: { type: 'string', required: false },
      },
      steps: [{
        do: 'fill',
        find: { name: '{{report}}-{{page}}' },
        value: '{{token}}{{suffix}}',
        metadata: [true, null, { label: 'page {{page}}' }],
      }, { do: 'goto', url: 'https://example.test:443/details/{{report}}' }],
    };
    expect(store.materialize(templated, { report: 'billing', token: '$&{{report}}' })).toEqual({
      url: 'https://example.test/billing?page=3',
      origin: 'https://example.test',
      steps: [{
        do: 'fill', find: { name: 'billing-3' }, value: '$&{{report}}',
        metadata: [true, null, { label: 'page 3' }],
      }, { do: 'goto', url: 'https://example.test:443/details/billing' }],
      secrets: ['3', '$&{{report}}'],
    });
  });

  it('rejects missing and mistyped values and undeclared placeholders', () => {
    const templated: Recipe = { ...recipe, params: { amount: { type: 'number' } } };
    expect(() => store.materialize(templated, {})).toThrow(/^RECIPE_PARAM_MISSING: amount$/);
    for (const amount of ['3', Infinity, null]) {
      expect(() => store.materialize(templated, { amount })).toThrow(/^RECIPE_PARAM_INVALID: amount$/);
    }
    expect(() => store.materialize({ ...recipe, url: 'https://example.test/{{absent}}' }, { absent: 'value' }))
      .toThrow(/^RECIPE_INVALID:/);
  });

  it('removes a saved recipe and returns false for missing or invalid ids', async () => {
    await store.save(recipe);
    expect(await store.has(recipe.id)).toBe(true);
    expect(await store.remove(recipe.id)).toBe(true);
    expect(await store.has(recipe.id)).toBe(false);
    expect(await store.remove(recipe.id)).toBe(false);
    expect(await store.remove('../outside')).toBe(false);
    expect(await store.remove('Bad-id')).toBe(false);
  });
});
