import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { CallExtension } from '../agent-tools.js';
import { parseNumber, type TableStore } from '../data/table-store.js';
import { isSensitive, scrubCollectionText } from '../data/scrub.js';
import { asRecord } from './playback.js';
import { inlineRecipe, recipeOrigin, type Recipe, type RecipeStore } from './store.js';

const lifetimeMs = 2 * 60 * 60_000;
export const batchWait = z.int().min(0).max(3600);
const where = z.strictObject({
  field: z.string().min(1), equals: z.union([z.string(), z.number()]).optional(),
  contains: z.string().optional(), gt: z.number().optional(), lt: z.number().optional(),
  after: z.iso.date().or(z.iso.datetime({ offset: true })).optional(),
  before: z.iso.date().or(z.iso.datetime({ offset: true })).optional(),
});
const planRequest = z.strictObject({
  recipe: z.unknown().optional(), recipeId: z.string().optional(),
  from: z.strictObject({ snapshotId: z.string(), rows: z.array(z.int().positive()).min(1).max(20_000).optional(), where: where.optional() }).optional(),
  values: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  dryRun: z.literal(true), probe: z.int().min(0).max(3).optional(), paceMs: z.int().min(0).max(60_000).optional(),
  wait: batchWait.optional(), idempotent: z.boolean().optional(), onError: z.enum(['stop', 'skip']).optional(),
  space: z.string().optional(), snapshot: z.union([z.boolean(), z.literal('diff'), z.literal('full'), z.literal('none')]).optional(),
  browser: z.string().optional(),
}).refine(args => (args.recipe === undefined) !== (args.recipeId === undefined) && !(args.from && args.values));

export async function permissionLevel(call: CallExtension) {
  const permissions = await call('permissions.get', {});
  if (!permissions.ok) throw new Error(permissions.error);
  const level = asRecord(permissions.result).level;
  if (level !== 'ask_all' && level !== 'ask_sensitive' && level !== 'no_ask' && level !== 'read_only')
    throw new Error('INVALID_PERMISSION_LEVEL');
  return level;
}

export function recipeBatchFailure(error: unknown) {
  const code = error instanceof Error ? error.message : String(error);
  const extra = /^PLAN_EXTRA_ARGS:([\w,]{1,200})$/.exec(code)?.[1];
  if (extra) return { ok: false, error: 'PLAN_EXTRA_ARGS', next: `With planId pass only wait and browser. Put ${extra.replaceAll(',', ', ')} in the dryRun call and run it again.` };
  const errorCode = /^[A-Z][A-Z_0-9]*(?::https?:\/\/[^\s]+)?$/.test(code) ? code
    : code.startsWith('RECIPE_PARAM_MISSING:') ? 'RECIPE_PARAM_MISSING' : 'RECIPE_INVALID';
  const reason = /^RECIPE_INVALID: (.{1,300})/.exec(code)?.[1];
  const next = reason ? `The recipe is not valid. ${reason}. Every find needs role and name, and a {{parameter}} takes only letters, digits and _ and no spaces.` : {
    DRY_RUN_REQUIRED: 'Call browsen_recipe_run with recipe or recipeId, from and dryRun: true.',
    PLAN_UNKNOWN: 'Run dryRun again to obtain a new planId.',
    RECIPE_ORIGIN_MISMATCH: 'Use a recipe on the exact origin of the collection.',
    ITEM_VALUE_UNSAFE: 'Use URL parameters that match [A-Za-z0-9_.~-]{1,128}. A single dot or two dots are invalid.',
    RECIPE_JOB_LIMIT: 'Wait for one of the three active batch jobs to finish or stop.',
    RECIPE_ITEMS_NEED_RECIPE_ID: 'items replay a saved recipe: pass recipeId, or keep the inline recipe and take the rows of a collection with from.',
    ACTION_NOT_ALLOWED: 'Use dryRun without probe, or have the user change the browser permission level.',
    COLLECT_UNKNOWN: 'Run browsen_collect and use its collection ID.',
    PLAN_TOO_LARGE: 'Select at most 5,000 collection rows.',
    PLAN_EMPTY: 'Check the collection and select at least one row.',
    NUMBER_AMBIGUOUS: 'A number such as 12.345 can mean thousands or decimals. Declare that recipe parameter as text to write it exactly as collected, or leave those rows out.',
    ITEM_NOT_FOUND: 'Check the requested _row values with browsen_query.',
    RECIPE_PARAM_MISSING: 'Provide each recipe parameter in values or select rows with the corresponding fields.',
  }[errorCode] ?? 'Check the recipe, collection, browser and permission level.';
  return { ok: false, error: errorCode, next };
}

type Plan = Awaited<ReturnType<typeof buildPlan>>;
async function buildPlan(input: unknown, recipes: RecipeStore, tables: TableStore) {
  if (asRecord(input).recipe !== undefined && asRecord(input).items !== undefined) throw new Error('RECIPE_ITEMS_NEED_RECIPE_ID');
  const parsed = planRequest.safeParse(input);
  if (!parsed.success) throw new Error('RECIPE_INVALID');
  const args = parsed.data;
  const id = randomUUID();
  const planId = `p_${id}`;
  const recipe = args.recipeId ? await recipes.load(args.recipeId) : inlineRecipe(args.recipe, `inline-${id}`);
  const origin = recipeOrigin(recipe);
  const from = args.from;
  const skipped = { unparsed: 0 };
  let selected: ReturnType<TableStore['selectCollection']> = [];
  if (from) {
    if (!tables.hasCollection(from.snapshotId)) throw new Error('COLLECT_UNKNOWN');
    if (tables.collectionOrigin(from.snapshotId) !== origin) throw new Error('RECIPE_ORIGIN_MISMATCH');
    if (from.rows?.some(row => !tables.collectionRow(from.snapshotId, row))) throw new Error('ITEM_NOT_FOUND');
    selected = tables.selectCollection(from.snapshotId, { ...from.where, ...(from.rows && { rows: from.rows }) }, skipped);
    if (selected.length > 5000) throw new Error('PLAN_TOO_LARGE');
    if (!selected.length) throw new Error('PLAN_EMPTY');
  }
  const rows = from ? selected.map(row => Number(row._row)) : [1];
  const items = from ? rows.map(row => {
    const raw = tables.collectionRow(from.snapshotId, row)!;
    const values: Record<string, string | number> = Object.create(null);
    for (const [name, param] of Object.entries(recipe.params ?? {})) {
      if (isSensitive(name)) continue;
      const value = name === 'key' ? raw.key : name === '_row' ? row
        : Object.hasOwn(raw.values, name) ? raw.values[name] : undefined;
      // "12.345" is twelve thousand on a Spanish page and twelve in an API: never guess what gets written.
      if (param.type === 'number' && typeof value === 'string' && /^\D*[1-9]\d{0,2}[.,]\d{3}\D*$/.test(value)) throw new Error('NUMBER_AMBIGUOUS');
      const parsed = param.type === 'number' && typeof value === 'string' ? parseNumber(value) : value;
      if (parsed !== null && parsed !== undefined) values[name] = param.type === 'number' ? Number(parsed) : String(parsed);
    }
    return values;
  }) : [args.values ?? {}];
  for (const values of items) recipes.materialize(recipe, values, true);
  const steps = ['open', ...recipe.steps.map(step => {
    const name = asRecord(step.find).name;
    return typeof name === 'string' ? `${step.do} ${scrubCollectionText(name).slice(0, 60)}` : step.do;
  })];
  // The field the rows were chosen by is what tells whether the choice is right.
  const columns = [...new Set(['_row', 'date', 'text', ...(from?.where ? [from.where.field] : [])])].filter(field => field === '_row' || selected.some(row => Object.hasOwn(row, field)));
  return {
    args, recipe, planId, origin, rows, items, steps, unparsed: skipped.unparsed,
    sample: { columns, rows: selected.slice(0, 5).map(row => columns.map(field => row[field] ?? null)) },
    paceMs: args.paceMs ?? (from ? 1500 : 0), expiresAt: Date.now() + lifetimeMs,
  };
}

export class RecipePlans {
  readonly #plans = new Map<string, Plan>();

  async prepare(input: unknown, recipes: RecipeStore, tables: TableStore) {
    return buildPlan(input, recipes, tables);
  }

  save(plan: Plan) {
    this.#expire();
    if (this.#plans.size >= 5) throw new Error('PLAN_LIMIT');
    this.#plans.set(plan.planId, plan);
  }

  get(id: unknown) {
    this.#expire();
    const plan = typeof id === 'string' ? this.#plans.get(id) : undefined;
    if (!plan) throw new Error('PLAN_UNKNOWN');
    return plan;
  }

  consume(id: string) { this.#plans.delete(id); }

  #expire() {
    for (const [id, plan] of this.#plans) if (plan.expiresAt <= Date.now()) this.#plans.delete(id);
  }
}

export function delicateSteps(recipe: Recipe) {
  // The actual target is inspected by the extension. These are conservative previews for steps without a literal locator.
  return recipe.steps.flatMap((step, index) => {
    const find = asRecord(step.find);
    const critical = step.dialog !== undefined || step.fromEnv !== undefined || step.saveSecret !== undefined ||
      /^(press|download|pdf)$/.test(step.do) ||
      (step.do === 'click' &&
        (typeof find.name !== 'string' || /\{\{|\b(?:delete|remove|confirm|submit|send|pay|buy|publish|eliminar|borrar|confirmar|enviar|pagar)\b/i.test(find.name)));
    return critical ? [index] : [];
  });
}
