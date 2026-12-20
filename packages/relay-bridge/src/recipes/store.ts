import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { readVerifiedFile, VerifiedFileError } from '../io/verified-file.js';
import { RecordedRecipeSchema, type RecordedRecipeDraft } from './recorder.js';

const maxRecipeBytes = 1024 * 1024;

const recipeId = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const windowsDevice = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
const idSchema = z.string().regex(recipeId).refine(id => platform() !== 'win32' || !windowsDevice.test(id));
export const isRecipeId = (id: unknown): id is string => idSchema.safeParse(id).success;
const paramSchema = z.strictObject({
  type: z.enum(['string', 'number']),
  required: z.boolean().default(true),
  secret: z.boolean().optional(),
  default: z.union([z.string(), z.number()]).optional(),
  description: z.string().optional(),
}).refine(param => param.default === undefined || typeof param.default === param.type, { path: ['default'] });

// Validate entries individually so every allowed name, including "__proto__", is retained.
const paramsSchema = z.preprocess(
  (params: Record<string, z.input<typeof paramSchema>>) =>
    params && typeof params === 'object' && !Array.isArray(params) ? Object.entries(params) : null,
  z.array(z.tuple([z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,39}$/), paramSchema])),
).transform(entries => Object.fromEntries(entries));

const stepSchema = z.looseObject({
  do: z.enum(['tree', 'click', 'fill', 'select', 'choose', 'check', 'press', 'read', 'wait', 'goto',
    'back', 'forward', 'reload', 'scroll', 'hover', 'download', 'drag', 'pdf']),
});
export const expectSchema = z.strictObject({
  text: z.string().trim().min(1).max(500).optional(),
  urlContains: z.string().trim().min(1).max(4096).optional(),
}).refine(expect => expect.text !== undefined || expect.urlContains !== undefined);
const recipeSchema = z.strictObject({
  id: idSchema,
  description: z.string().max(300).optional(),
  url: z.string(),
  params: paramsSchema.optional(),
  steps: z.array(stepSchema).min(1).max(50),
  expect: expectSchema.optional(),
});
export const persistedRecipeSchema = recipeSchema;
export const recipeUpdateSchema = recipeSchema.pick({ steps: true, expect: true, description: true }).partial()
  .extend({ expect: expectSchema.nullable().optional() })
  .refine(fields => Object.keys(fields).length > 0 && (fields.steps?.every(validUpdatedStep) ?? true));

function validUpdatedStep(step: z.output<typeof stepSchema>): boolean {
  const { do: action, find } = step;
  const needsFind = ['click', 'fill', 'select', 'choose', 'check', 'read', 'hover', 'download', 'drag'].includes(action);
  if (needsFind && !recordedFindSchema.safeParse(find).success) return false;
  switch (action) {
    case 'fill':
    case 'select': return typeof step.value === 'string';
    case 'choose': return typeof step.option === 'string' && !!step.option.trim();
    case 'press': return typeof step.key === 'string' && !!step.key.trim();
    case 'drag': return recordedFindSchema.safeParse(step.toFind).success;
    case 'check': return step.checked === undefined || typeof step.checked === 'boolean' ||
      typeof step.checked === 'string' && /^\{\{\w+\}\}$/.test(step.checked);
    case 'wait': return typeof step.ms === 'number' || step.idle === true || step.load === true ||
      [step.text, step.gone, step.urlContains].some(field => typeof field === 'string' && field.trim()) || find !== undefined;
    default: return true;
  }
}

export type Recipe = z.input<typeof recipeSchema>;
export type StoredRecipe = z.output<typeof recipeSchema>;

type RecipeListEntry = {
  id: string;
  description: string | undefined;
  params: {
    name: string;
    type: 'string' | 'number';
    required: boolean;
    secret: boolean;
    description: string | undefined;
  }[];
} | { id: string; error: string };

function invalid(reason: string): Error {
  return new Error(`RECIPE_INVALID: ${reason}`);
}

function httpOrigin(value: unknown, field: string): string {
  if (typeof value === 'string') {
    try {
      const parsed = new URL(value);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.origin;
    } catch {
      // Avoid exposing URL contents in validation errors.
    }
  }
  throw invalid(`${field} must be an HTTP or HTTPS URL`);
}

function checkGotoOrigins(steps: z.output<typeof stepSchema>[], origin: string): void {
  for (const [index, step] of steps.entries()) {
    if (step.do === 'goto' && httpOrigin(step.url, `steps.${index}.url`) !== origin) {
      throw invalid(`steps.${index}.url must share the recipe URL origin`);
    }
  }
}

function validate(recipe: unknown): StoredRecipe {
  const parsed = recipeSchema.safeParse(recipe);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw invalid(`invalid schema at ${issue.path.join('.') || 'recipe'} (${issue.code})`);
  }
  const { url, steps } = parsed.data;
  for (const [index, step] of steps.entries()) {
    if (Object.hasOwn(step, 'ref') || Object.hasOwn(step, 'toRef')) {
      throw invalid(`steps.${index} must use find instead of a document ref`);
    }
    if (Object.hasOwn(step, '__daemon')) throw invalid(`invalid field at steps.${index}`);
    for (const find of [step.find, step.toFind]) {
      if (find !== undefined && !recordedFindSchema.safeParse(find).success) throw invalid(`invalid find at steps.${index}`);
    }
  }
  checkGotoOrigins(steps, httpOrigin(url, 'url'));
  return parsed.data;
}

const recordedFindSchema = z.strictObject({
  name: z.string().min(1),
  role: z.string().optional(),
  exact: z.boolean().optional(),
  nth: z.int().nonnegative().optional(),
  within: z.strictObject({ link: z.string().min(1).max(200) }).optional(),
});

const inlineSchema = recipeSchema.pick({ url: true, steps: true, expect: true });
export const parameterPattern = /\{\{([^{}]*)\}\}/g;
export const safeUrlValue = /^(?!\.{1,2}$)[A-Za-z0-9_.~-]{1,128}$/;

export function inlineRecipe(input: unknown, id: string): Recipe {
  const parsed = inlineSchema.safeParse(input);
  if (!parsed.success) throw new Error('RECIPE_INVALID');
  const params = new Set<string>();
  substitute(parsed.data, value => {
    for (const match of value.matchAll(parameterPattern)) params.add(match[1]!);
    return value;
  });
  return validate({ ...parsed.data, id, params: Object.fromEntries([...params].map(name => [name, { type: 'string' }])) });
}

export function recipeOrigin(recipe: Recipe): string {
  return httpOrigin(recipe.url, 'url');
}

export function toStoredRecipe(
  draft: RecordedRecipeDraft,
  options: { url: string; findForSelector?: (selector: string) => z.input<typeof recordedFindSchema> },
): StoredRecipe {
  const parsed = RecordedRecipeSchema.safeParse(draft);
  if (!parsed.success) throw invalid('invalid recorded recipe draft');
  const { recipe, parameters } = parsed.data;
  const origin = httpOrigin(options.url, 'url');
  const resolveFind = (selector: string) => {
    const find = recordedFindSchema.safeParse(options.findForSelector?.(selector));
    if (!find.success) throw invalid('recorded selector requires a reusable find target');
    return find.data;
  };
  const steps = recipe.steps.map(({ origin: stepOrigin, action }): z.output<typeof stepSchema> => {
    if (stepOrigin !== origin) throw invalid('recorded step must share the recipe URL origin');
    switch (action.kind) {
      case 'snapshot': return { do: 'tree' };
      case 'click': return { do: 'click', find: resolveFind(action.selector) };
      case 'fill': return { do: 'fill', find: resolveFind(action.selector), value: action.text };
      case 'scroll': return { do: 'scroll', dx: action.deltaX, dy: action.deltaY };
    }
  });
  // The runner substitutes strings. Keep the textual representation of recorded parameters intact.
  const params = Object.fromEntries(Object.keys(parameters).map(name => [name, { type: 'string' }]));
  return validate({ id: recipe.id, url: options.url, params, steps });
}

function substitute(value: unknown, replace: (value: string) => string): unknown {
  if (typeof value === 'string') return replace(value);
  if (Array.isArray(value)) return value.map(item => substitute(item, replace));
  if (value && typeof value === 'object') {
    return substituteFields(value, replace);
  }
  return value;
}

function substituteFields(value: object, replace: (value: string) => string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item, replace)]));
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export class RecipeStore {
  readonly dir: string;

  constructor(dir?: string) {
    this.dir = resolve(dir ?? process.env.BROWSEN_RECIPES_DIR ?? join(homedir(), '.browsen', 'recipes'));
  }

  async list(): Promise<RecipeListEntry[]> {
    const entries = await readdir(this.dir, { withFileTypes: true }).catch((error: unknown) => {
      if (isMissing(error)) return [];
      throw error;
    });
    const ids = entries.filter(entry => !entry.isDirectory() && !entry.name.startsWith('.') && entry.name.endsWith('.json'))
      .map(entry => entry.name.slice(0, -5)).sort();
    return Promise.all(ids.map(async id => {
      try {
        const recipe = await this.load(id);
        const params = Object.entries(recipe.params ?? {}).map(([name, param]) => ({
          name,
          type: param.type,
          required: param.required ?? true,
          secret: param.secret ?? false,
          description: param.description,
        }));
        return { id, description: recipe.description, params };
      } catch (error) {
        return { id, error: error instanceof Error ? error.message : 'RECIPE_INVALID: cannot read recipe' };
      }
    }));
  }

  async load(id: string): Promise<Recipe> {
    if (!idSchema.safeParse(id).success) throw invalid('invalid recipe id');
    const path = join(this.dir, `${id}.json`);
    let data: string;
    try {
      data = (await readVerifiedFile(path, maxRecipeBytes)).toString('utf8');
    } catch (error) {
      if (isMissing(error)) throw new Error('RECIPE_NOT_FOUND');
      if (error instanceof VerifiedFileError) {
        if (error.code === 'TOO_LARGE') throw invalid('recipe file exceeds the size limit');
        if (error.code === 'INVALID_PATH') throw invalid('expected a regular recipe file');
      }
      throw invalid('cannot read recipe file');
    }
    let json: unknown;
    try {
      json = JSON.parse(data);
    } catch {
      throw invalid('malformed JSON');
    }
    const recipe = validate(json);
    if (recipe.id !== id) throw invalid('recipe id must match its filename');
    return recipe;
  }

  materialize(recipe: Recipe, values: Record<string, unknown>, safeUrls = false): {
    url: string; origin: string; steps: StoredRecipe['steps']; secrets: string[]; expect: Recipe['expect'];
    substitutions?: Set<string>; privateUrl?: boolean;
  } {
    const valid = validate(recipe);
    const params = new Map<string, string>();
    const secrets: string[] = [];
    for (const [name, param] of Object.entries(valid.params ?? {})) {
      const supplied = Object.hasOwn(values, name) ? values[name] : undefined;
      const value = supplied === undefined ? param.default : supplied;
      if (value === undefined) {
        if (param.required) throw new Error(`RECIPE_PARAM_MISSING: ${name}`);
        params.set(name, '');
        continue;
      }
      if (typeof value !== param.type || (typeof value === 'number' && !Number.isFinite(value))) {
        throw new Error(`RECIPE_PARAM_INVALID: ${name}`);
      }
      const text = String(value);
      params.set(name, text);
      if (param.secret) secrets.push(text);
    }
    const substitutions = new Set<string>();
    let privateUrl = false;
    const replace = (value: string, urlField = false) => value.replace(parameterPattern, (_match, name: string) => {
      const text = params.get(name);
      if (text === undefined) throw invalid('unknown parameter placeholder');
      if (safeUrls && urlField && !safeUrlValue.test(text)) throw new Error('ITEM_VALUE_UNSAFE');
      if (safeUrls && text) {
        substitutions.add(text);
        privateUrl ||= urlField;
      }
      return text;
    });
    const url = replace(valid.url, true);
    const origin = httpOrigin(url, 'url');
    if (safeUrls && origin !== recipeOrigin(valid)) throw new Error('RECIPE_ORIGIN_MISMATCH');
    const steps = valid.steps.map(({ do: action, ...fields }) => {
      const step = substituteFields(fields, replace);
      if (safeUrls && action === 'goto' && typeof fields.url === 'string') {
        step.url = replace(fields.url, true);
        if (httpOrigin(step.url, 'url') !== origin) throw new Error('RECIPE_ORIGIN_MISMATCH');
      }
      if (action === 'check' && typeof fields.checked === 'string' && fields.checked.startsWith('{{')) {
        if (step.checked !== 'true' && step.checked !== 'false') {
          throw new Error(`RECIPE_PARAM_INVALID: ${fields.checked.slice(2, -2)}`);
        }
        step.checked = step.checked === 'true';
      }
      return { ...step, do: action };
    });
    checkGotoOrigins(steps, origin);
    const expect = valid.expect && expectSchema.parse(Object.fromEntries(
      Object.entries(valid.expect).flatMap(([key, value]) => value === undefined ? [] : [[key, replace(value)]])));
    return { url, origin, steps, secrets, expect, ...(safeUrls && { substitutions, privateUrl }) };
  }

  readonly #edits = new Map<string, Promise<unknown>>();

  async edit(id: string, change: (recipe: Recipe) => Recipe | undefined): Promise<boolean> {
    const previous = this.#edits.get(id);
    const edit = (async () => {
      await previous?.catch(() => undefined);
      const recipe = change(await this.load(id));
      if (!recipe) return false;
      await this.save(recipe);
      return true;
    })();
    this.#edits.set(id, edit);
    try { return await edit; } finally {
      if (this.#edits.get(id) === edit) this.#edits.delete(id);
    }
  }

  async save(recipe: Recipe, createOnly = false): Promise<void> {
    const valid = validate(recipe);
    const data = JSON.stringify(valid, null, 2);
    if (Buffer.byteLength(data) > maxRecipeBytes) throw invalid('recipe file exceeds the size limit');
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const temporary = join(this.dir, `.${valid.id}.${randomUUID()}.tmp`);
    const file = await open(temporary, 'wx', 0o600);
    try {
      try {
        await file.writeFile(data, 'utf8');
      } finally {
        await file.close();
      }
      const destination = join(this.dir, `${valid.id}.json`);
      if (createOnly) {
        // Publish a complete file atomically without replacing an existing recipe.
        await link(temporary, destination).catch((error: unknown) => {
          if (error instanceof Error && 'code' in error && error.code === 'EEXIST') throw new Error('RECIPE_EXISTS');
          throw error;
        });
      } else {
        await rename(temporary, destination);
      }
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }
}
