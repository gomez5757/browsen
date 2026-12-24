import { createHash } from 'node:crypto';
import { RecipeSchema } from '@browsen/core-protocol';
import type { Recipe } from '@browsen/core-protocol';
import { z } from 'zod';
import type { Recipe as LiveRecipe } from './store.js';
import { sanitizeOutput } from '../security/log-sanitizer.js';

export const parameterValueSchemas = {
  text: z.string(),
  date: z.iso.date(),
  integer: z.string().regex(/^-?(?:0|[1-9]\d*)$/),
  boolean: z.boolean(),
};

const parameterName = z.string().regex(/^[\p{L}_][\p{L}\d_]*$/u);
const parameterType = z.enum(['text', 'date', 'integer', 'boolean']);
const parametersSchema = z.record(parameterName, parameterType);
type Parameters = z.infer<typeof parametersSchema>;
type Step = Recipe['steps'][number];

const contentSchema = z.strictObject({ recipe: RecipeSchema, parameters: parametersSchema })
  .superRefine(({ recipe, parameters }, ctx) => {
    const used = new Set<string>();
    for (const step of recipe.steps) {
      if (step.action.kind !== 'fill') continue;
      const template = step.action.text;
      const remainder = template.replace(/\{\{([\p{L}_][\p{L}\d_]*)\}\}/gu, (_match, name: string) => {
        used.add(name);
        return '';
      });
      if (remainder.includes('{{') || remainder.includes('}}')) {
        ctx.addIssue({ code: 'custom', message: 'Invalid parameter placeholder' });
      }
    }
    if (used.size !== Object.keys(parameters).length ||
        [...used].some(name => !Object.hasOwn(parameters, name))) {
      ctx.addIssue({ code: 'custom', message: 'Parameter declarations must match the fill placeholders' });
    }
  });

type RecipeContent = z.infer<typeof contentSchema>;

function hashContent({ recipe, parameters }: RecipeContent): string {
  const ordered = Object.fromEntries(Object.entries(parameters).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1));
  return createHash('sha256').update(JSON.stringify({ recipe, parameters: ordered })).digest('hex');
}

export const RecordedRecipeSchema = z.strictObject({
  ...contentSchema.shape,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).refine(({ sha256, ...content }) => contentSchema.safeParse(content).success && sha256 === hashContent(content),
  'Invalid recipe parameters or content hash');
export type RecordedRecipeDraft = z.infer<typeof RecordedRecipeSchema>;
export type RecordedRecipe = RecordedRecipeDraft;

export type RecordedStep = Step & { outcome: 'human' | 'applied' | 'pending' | 'uncertain' | 'failed' };

const findSchema = z.strictObject({ role: z.string().min(1).max(64), name: z.string().min(1).max(300) });
const stepSchema = z.discriminatedUnion('do', [
  z.strictObject({ do: z.literal('click'), find: findSchema }),
  z.strictObject({ do: z.literal('fill'), find: findSchema, secret: z.boolean() }),
  z.strictObject({ do: z.literal('select'), find: findSchema, secret: z.boolean() }),
  z.strictObject({ do: z.literal('check'), find: findSchema, secret: z.boolean(), checked: z.boolean().optional() })
    .refine(step => step.secret === (step.checked === undefined)),
  z.strictObject({ do: z.literal('press'), find: findSchema, key: z.literal('Enter') }),
  z.strictObject({ do: z.literal('goto'), url: z.string().max(4096) }),
  z.strictObject({ do: z.literal('wait'), load: z.literal(true).optional(), idle: z.literal(true).optional() }),
  z.strictObject({ do: z.literal('back') }),
]);
export const liveRecordingSchema = z.strictObject({
  recipeId: z.string().optional(), description: z.string().max(300).optional(), url: z.string().max(4096),
  steps: z.array(stepSchema).max(50), labels: z.tuple([z.unknown(), z.unknown()]).optional(),
});
type LiveRecording = z.infer<typeof liveRecordingSchema>;

function liveDraft(id: string, { url, description, steps, labels }: LiveRecording): LiveRecipe {
  const params = new Map<string, NonNullable<LiveRecipe['params']>[string]>();
  const parameter = (name: string, secret: boolean) => {
    const slug = name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
      .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 36);
    const base = slug ? (/^\d/.test(slug) ? '_' + slug : slug) : 'campo';
    let parameterName = base;
    for (let suffix = 2; params.has(parameterName); suffix++) parameterName = `${base}_${suffix}`;
    params.set(parameterName, { type: 'string', ...(secret && { secret }) });
    return `{{${parameterName}}}`;
  };
  let destination = url;
  const actions = steps.filter(step => {
    if (step.do === 'wait' || step.do === 'back') destination = '';
    if (step.do !== 'goto') return true;
    if (step.url === destination) return false;
    destination = step.url;
    return true;
  }).map((step): LiveRecipe['steps'][number] => {
    if (step.do === 'fill' || step.do === 'select') {
      return { do: step.do, find: step.find, value: parameter(step.find.name, step.secret) };
    }
    if (step.do === 'check') {
      return { do: step.do, find: step.find, checked: step.secret ? parameter(step.find.name, true) : step.checked };
    }
    if (step.do === 'wait' && step.idle) return { do: 'wait', idle: true, timeoutMs: 3000 };
    return step;
  });
  const [before, after] = labels ?? [];
  const changed = Array.isArray(before) && Array.isArray(after) &&
    after.find((value, i): value is string => typeof value === 'string' && !!value.trim() && value.length <= 500 && value !== before[i]);
  const finalText = typeof changed === 'string' && changed.trim().replace(/\s+/g, ' ');
  return { id, url, ...(description !== undefined && { description }), steps: actions, params: Object.fromEntries(params),
    ...(finalText && sanitizeOutput(finalText) === finalText && !/\S+@\S+\.\S+/.test(finalText) && { expect: { text: finalText } }) };
}

export function recordRecipe(id: string, recording: readonly RecordedStep[], parameters?: Parameters): RecordedRecipeDraft;
export function recordRecipe(id: string, recording: LiveRecording): LiveRecipe;
export function recordRecipe(
  id: string, recording: readonly RecordedStep[] | LiveRecording, parameters: Parameters = {},
): RecordedRecipeDraft | LiveRecipe {
  // Live steps already have semantic targets and can go straight to the live recipe runner.
  if ('steps' in recording) return liveDraft(id, recording);
  const steps: Step[] = [];
  const grants = new Map<string, Set<Step['action']['kind']>>();
  for (const { outcome, ...step } of recording) {
    if (outcome !== 'human' && outcome !== 'applied') continue;
    steps.push(step);
    const actions = grants.get(step.origin) ?? new Set();
    actions.add(step.action.kind);
    grants.set(step.origin, actions);
  }
  const permissions = [...grants].map(([origin, actions]) => ({ origin, actions: [...actions].sort() }));
  const content = contentSchema.parse({ recipe: { id, version: 1, steps, permissions }, parameters });
  return { ...content, sha256: hashContent(content) };
}
