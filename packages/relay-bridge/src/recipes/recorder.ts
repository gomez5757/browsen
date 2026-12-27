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
  z.strictObject({ do: z.enum(['click', 'download']), find: findSchema }),
  z.strictObject({ do: z.literal('fill'), find: findSchema, secret: z.boolean() }),
  z.strictObject({ do: z.literal('select'), find: findSchema, secret: z.boolean() }),
  z.strictObject({ do: z.literal('check'), find: findSchema, secret: z.boolean(), checked: z.boolean().optional() })
    .refine(step => step.secret === (step.checked === undefined)),
  z.strictObject({ do: z.literal('press'), find: findSchema, key: z.literal('Enter') }),
  z.strictObject({ do: z.literal('goto'), url: z.string().max(4096) }),
  z.strictObject({ do: z.literal('wait'), load: z.literal(true).optional(), idle: z.literal(true).optional() }),
  z.strictObject({ do: z.literal('back') }),
]);
type RecordedAction = z.infer<typeof stepSchema>;
/** What the extension writes down as it happens. Up to 0.14.0 it sent the finished steps, without the time. */
const eventSchema = z.looseObject({ do: z.string(), at: z.number().optional() }).transform(({ at, ...event }, ctx) => {
  if (at !== undefined && event.do === 'nav') {
    const nav = z.strictObject({ do: z.literal('nav'), url: z.string().max(4096), how: z.string().max(200), same: z.boolean().optional() }).safeParse(event);
    if (nav.success) return { at, step: nav.data };
  } else if (at !== undefined && event.do === 'download' && !('find' in event)) return { at, step: { do: 'saved' as const } };
  else {
    const step = stepSchema.safeParse(event);
    if (step.success) return { at, step: step.data };
  }
  ctx.addIssue({ code: 'custom', message: 'Invalid recorded step' });
  return z.NEVER;
});

export const maxRecordedSteps = 50;
export function recordedSteps(events: z.infer<typeof eventSchema>[], url: string): RecordedAction[] {
  const steps: RecordedAction[] = [], trail = [url];
  let acted = 0, moved = true;
  for (const { at = 0, step } of events) {
    if (step.do === 'saved') {
      // Replayed as a click, the file would land loose in Downloads and nobody would say its name.
      const last = steps.filter(({ do: action }) => action !== 'wait').at(-1);
      if (last?.do === 'click' && at - acted < 5000) last.do = 'download';
    } else if (step.do === 'nav') {
      const { url: next, how, same } = step, last = steps.at(-1)?.do;
      // Going back or typing an address is a step of its own. What a click, a key or a changed field opened opens again when they are replayed, with the values given then.
      // Only the first move after a click can be its doing: a button of the page may go back too.
      const caused = at - acted < 5000 && !/bar|typed|mark/.test(how) && !(moved && /back/.test(how)) && last && last !== 'goto';
      const back = /back/.test(how) && trail.at(-2) === next;
      moved = true;
      if (back) trail.pop(); else if (trail.at(-1) !== next) trail.push(next);
      // A view of the same document loads nothing, and may keep the old fields until its data comes.
      if (caused) { if (last !== 'wait') steps.push(same ? { do: 'wait', idle: true } : { do: 'wait', load: true }); }
      else if (back) steps.push({ do: 'back' });
      // A page that changes its own address asks for nothing: it may carry what the user is typing.
      else if (!same || /bar|back|typed/.test(how)) steps.push({ do: 'goto', url: next });
    } else {
      acted = at; moved = false;
      if (step.do === 'fill' && at) {
        // One field, one step, even if the page reacted to each letter.
        const same = (other?: RecordedAction) => JSON.stringify(other) === JSON.stringify(step);
        if (same(steps.at(-2)) && steps.at(-1)?.do === 'wait') steps.pop();
        if (same(steps.at(-1))) continue;
      }
      steps.push(step);
    }
  }
  return steps.slice(0, maxRecordedSteps);
}

export const liveRecordingSchema = z.strictObject({
  recipeId: z.string().optional(), description: z.string().max(300).optional(), url: z.string().max(4096),
  steps: z.array(eventSchema).max(300), labels: z.tuple([z.unknown(), z.unknown()]).optional(),
});
type LiveRecording = z.infer<typeof liveRecordingSchema>;

function liveDraft(id: string, { url, description, steps: events, labels }: LiveRecording): LiveRecipe {
  const steps = recordedSteps(events, url);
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
  }).filter((step, index, kept) => {
    // Found by the tester on 2026-12-25: going back to correct a field asked for its value twice when repeated.
    if (step.do !== 'fill' && step.do !== 'select' && step.do !== 'check') return true;
    for (const later of kept.slice(index + 1)) {
      if (later.do === step.do && later.find.role === step.find.role && later.find.name === step.find.name) return false;
      if (later.do !== 'fill' && later.do !== 'select' && later.do !== 'check') return true;
    }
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
