import { z } from 'zod';
import { IdSchema, OriginSchema, ownObject, withOwnFields } from './common.js';
import { BrowserSchema, EvalStepSchema } from './live-actions.js';
import { EmulateSchema } from './pro.js';

const strict = <T extends z.ZodRawShape>(shape: T) => ownObject(z.strictObject(shape));

// Mirror the CLI action vocabulary without importing the transport into core.
const ref = z.string().min(1).max(256);
// scope narrows to one element of the tree: only an [eN] ref names it, never a CSS selector.
const scope = z.string().regex(/^e\d{1,9}$/, 'scope takes a tree ref like e12 from browsen_tree, not a CSS selector.').optional();
const tabId = z.int().nonnegative();
const bounded = (min: number, max: number) => z.int().min(min).max(max);
const maxChars = bounded(500, 100_000).optional();
const snapshotMode = z.union([z.boolean(), z.enum(['diff', 'full', 'none'])]).optional();
const findTarget = strict({
  role: z.string().min(1).optional(), name: z.string().min(1).optional(), nameContains: z.string().min(1).optional(),
  exact: z.boolean().optional(), nth: z.int().nonnegative().optional(),
  within: strict({ link: z.string().min(1).max(200).describe('part of a link path; search only its article, li or row') }).optional(),
}).refine(find => find.role !== undefined || find.name !== undefined || find.nameContains !== undefined, 'find needs role or name.')
  .transform(({ nameContains, ...find }) => find.name === undefined && nameContains !== undefined
    ? { ...find, name: nameContains, exact: false } : find);
const element = {
  ref: ref.optional(),
  find: findTarget.optional(),
};
const stepOptions = {
  id: z.string().max(40).optional(),
  dialog: z.union([
    z.enum(['accept', 'dismiss']),
    strict({
      action: z.enum(['accept', 'dismiss']),
      promptText: z.string().max(1000).optional(),
    }),
  ]).optional(),
};
const force = z.boolean().optional();
// Viewport CSS pixels: a screenshot pixel divided by its scale, plus its offset.
const at = strict({ x: z.number().min(0), y: z.number().min(0) }).optional();
const modifiers = z.array(z.enum(['Shift', 'Control', 'Alt', 'Meta'])).max(4).optional();
const hasPoint = (value: { ref?: string | undefined; find?: unknown; at?: unknown }) => hasTarget(value) || value.at !== undefined;
const pointKeys = { anyOf: [{ required: ['ref'] }, { required: ['find'] }, { required: ['at'] }] };
const timeoutMs = z.number().optional();
const urlContains = z.string().min(1).optional();
const fileName = z.string().min(1).max(120).optional();
const waitStates = ['visible', 'hidden', 'enabled', 'disabled', 'checked', 'unchecked'] as const;
const hasTarget = (value: { ref?: string | undefined; find?: unknown }) => value.ref !== undefined || value.find !== undefined;
const targetKeys = { anyOf: [{ required: ['ref'] }, { required: ['find'] }] };
// The daemon checks these again; values never come back to the agent.
const envTarget = strict({ name: z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/), envFile: z.string().min(1).max(1024) });
const saveSecret = envTarget.optional();
export const RunStepSchema = withOwnFields(z.discriminatedUnion('do', [
  strict({ do: z.literal('tree'), ...stepOptions, scope, filter: z.string().optional(), interactiveOnly: z.boolean().optional() }),
  strict({ do: z.literal('click'), ...stepOptions, ...element, at, force, saveSecret, modifiers,
    button: z.enum(['left', 'right', 'middle']).optional(), double: z.boolean().optional(), clickCount: z.int().min(1).max(3).optional(),
  }).refine(hasPoint, 'Provide ref, find or at.').meta(pointKeys),
  strict({ do: z.literal('fill'), ...stepOptions, ...element, value: z.string().optional(), fromEnv: envTarget.optional(),
    newPassword: strict({ username: z.string().min(1).max(256), length: z.int().min(12).max(64).optional(),
      symbols: z.boolean().optional() }).optional(), samePassword: z.literal(true).optional(),
  }).refine(hasTarget, 'Provide ref or find.')
    .refine(step => [step.value, step.fromEnv, step.newPassword, step.samePassword].filter(field => field !== undefined).length === 1,
      'Provide one of value, fromEnv, newPassword or samePassword.').meta(targetKeys),
  strict({ do: z.literal('select'), ...stepOptions, ...element, value: z.string() })
    .refine(hasTarget, 'Provide ref or find.').meta(targetKeys),
  strict({ do: z.literal('choose'), ...stepOptions, ...element, option: z.string().trim().min(1) })
    .refine(hasTarget, 'Provide ref or find.').meta(targetKeys),
  strict({ do: z.literal('check'), ...stepOptions, ...element, checked: z.boolean().optional(), force })
    .refine(hasTarget, 'Provide ref or find.').meta(targetKeys),
  // Agents often pass modifiers as on click; press takes them in the key ("Shift+B"), so they are folded in.
  strict({ do: z.literal('press'), ...stepOptions, ...element, key: z.string().min(1), holdMs: bounded(0, 10_000).optional(), modifiers })
    .transform(({ modifiers: held, ...press }) => held?.length ? { ...press, key: [...held, press.key].join('+') } : press),
  strict({ do: z.literal('mouse'), ...stepOptions, ...element, at, action: z.enum(['down', 'up']),
    button: z.enum(['left', 'right', 'middle']).optional(), modifiers }).refine(hasPoint, 'Provide ref, find or at.').meta(pointKeys),
  strict({ do: z.literal('type'), ...stepOptions, text: z.string().min(1).max(2000), at }),
  strict({ do: z.literal('read'), ...stepOptions, ...element, saveSecret, maxChars: bounded(1, 50_000).optional() })
    .refine(hasTarget, 'Provide ref or find.').meta(targetKeys),
  strict({ do: z.literal('wait'), ...stepOptions, ...element, urlContains, timeoutMs,
    ms: z.number().optional(), text: z.string().optional(), gone: z.string().optional(),
    load: z.boolean().optional(), idle: z.boolean().optional(), idleMs: z.number().optional(),
    state: z.enum(waitStates).optional(), valueContains: z.string().optional(),
  }).refine(step => step.state === undefined
    ? step.ref === undefined && step.valueContains === undefined
    : hasTarget(step), 'Element waits take state (visible, hidden, enabled, disabled, checked or unchecked) with ref or find; valueContains also needs a state, usually "visible".')
    // A wait step honours one condition; the others would be skipped without a word.
    .refine(step => [step.ms !== undefined, step.idle === true, step.load === true, hasTarget(step), step.urlContains !== undefined,
      step.text !== undefined, step.gone !== undefined].filter(Boolean).length <= 1,
    'A wait step takes one condition (ms, idle, load, ref/find, urlContains, text or gone): use one wait step per condition, or browsen_wait_settled for several.'),
  strict({ do: z.literal('goto'), ...stepOptions, url: z.url({ protocol: /^https?$/ }) }),
  strict({ do: z.literal('back'), ...stepOptions }),
  strict({ do: z.literal('forward'), ...stepOptions }),
  strict({ do: z.literal('reload'), ...stepOptions, ignoreCache: z.boolean().optional() }),
  strict({ do: z.literal('scroll'), ...stepOptions, ...element, at, dx: z.number().optional(), dy: z.number().optional() }),
  strict({ do: z.literal('hover'), ...stepOptions, ...element, at })
    .refine(hasPoint, 'Provide ref, find or at.').meta(pointKeys),
  strict({ do: z.literal('pdf'), ...stepOptions, name: fileName }),
  strict({ do: z.literal('download'), ...stepOptions, ...element, force, urlContains, timeoutMs,
    saveAs: fileName, nameContains: fileName })
    .refine(hasTarget, 'Provide ref or find.').meta(targetKeys),
  strict({ do: z.literal('drag'), ...stepOptions, ...element, at, force,
    toRef: ref.optional(), toFind: findTarget.optional(), toAt: at, steps: z.int().min(2).max(20).optional(),
  }).refine(value => hasPoint(value) && (value.toRef !== undefined || value.toFind !== undefined || value.toAt !== undefined), 'Provide a source and destination.')
    .meta({ allOf: [pointKeys, { anyOf: [{ required: ['toRef'] }, { required: ['toFind'] }, { required: ['toAt'] }] }] }),
  EvalStepSchema,
]), ['do']);
export type RunStep = z.infer<typeof RunStepSchema>;

export const FLOW_LIMITS = Object.freeze({ operations: 50, depth: 3, iterations: 5, attempts: 3 });
const local = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/)
  .refine(name => !['__proto__', 'constructor', 'prototype'].includes(name), 'Reserved variable');
const extract = strict({ do: z.literal('extract'), name: local, ...element }).refine(hasTarget);
const condition = z.union([
  z.boolean(),
  strict({ exists: z.union([IdSchema, findTarget]) }),
  strict({ variable: local, equals: z.union([z.string(), z.boolean(), z.number(), z.null()]) }),
]);
type NodeFor<S, C> = S | z.infer<typeof extract>
  | { do: 'if'; condition: C; then: NodeFor<S, C>[]; else?: NodeFor<S, C>[] | undefined }
  | { do: 'loop'; times: number; steps: NodeFor<S, C>[] }
  | { do: 'repeat'; maxIterations: number; steps: NodeFor<S, C>[] }
  | { do: 'while'; condition: C; maxIterations: number; steps: NodeFor<S, C>[] }
  | { do: 'retry'; attempts: number; steps: NodeFor<S, C>[] }
  | { do: 'retry'; maxAttempts: number; steps: NodeFor<S, C>[] };
export type FlowNode = NodeFor<RunStep, z.output<typeof condition>>;
type InputNode = NodeFor<z.input<typeof RunStepSchema>, z.input<typeof condition>>;

function pureRead(node: FlowNode): boolean {
  switch (node.do) {
    case 'tree': return node.dialog === undefined;
    case 'read': return node.dialog === undefined && node.saveSecret === undefined;
    case 'extract': return true;
    case 'if': return node.then.every(pureRead) && (node.else ?? []).every(pureRead);
    case 'loop': case 'repeat': case 'while': case 'retry': return node.steps.every(pureRead);
    default: return false;
  }
}

function sequence(depth: number): z.ZodType<FlowNode[], InputNode[]> {
  const leaf = z.union([RunStepSchema.refine(step => step.do !== 'wait' || step.ms === undefined ||
    (Number.isSafeInteger(step.ms) && step.ms >= 0)), extract]);
  if (!depth) return withOwnFields(z.array(leaf).min(1).max(FLOW_LIMITS.operations));
  const steps = sequence(depth - 1);
  const reads = steps.refine(nodes => nodes.every(pureRead), 'Retry requires pure reads');
  const maxIterations = bounded(1, FLOW_LIMITS.iterations);
  return withOwnFields(z.array(z.union([
    leaf,
    strict({ do: z.literal('if'), condition, then: steps,
      // An empty else says there is nothing to do.
      else: z.preprocess(value => Array.isArray(value) && !value.length ? undefined : value, steps.optional()).optional() as unknown as z.ZodOptional<typeof steps> }),
    strict({ do: z.literal('loop'), times: bounded(1, FLOW_LIMITS.iterations), steps }),
    strict({ do: z.literal('repeat'), maxIterations, steps }),
    strict({ do: z.literal('while'), condition, maxIterations, steps }),
    strict({ do: z.literal('retry'), attempts: bounded(1, FLOW_LIMITS.attempts), steps: reads }),
    strict({ do: z.literal('retry'), maxAttempts: bounded(1, FLOW_LIMITS.attempts), steps: reads }),
  ])).min(1).max(FLOW_LIMITS.operations));
}

export function expandedOperations(nodes: FlowNode[]): number {
  return nodes.reduce((total, node) => {
    switch (node.do) {
      case 'if': return total + Math.max(expandedOperations(node.then), expandedOperations(node.else ?? []));
      case 'loop': return total + node.times * expandedOperations(node.steps);
      case 'repeat': case 'while': return total + node.maxIterations * expandedOperations(node.steps);
      case 'retry': return total + ('attempts' in node ? node.attempts : node.maxAttempts) * expandedOperations(node.steps);
      default: return total + 1;
    }
  }, 0);
}

export const FlowSchema = sequence(FLOW_LIMITS.depth)
  .refine(nodes => expandedOperations(nodes) <= FLOW_LIMITS.operations, 'Flow exceeds 50 operations');
export type Flow = z.infer<typeof FlowSchema>;
const options = {
  tabId, expectedOrigin: OriginSchema.optional(), continueOnError: z.boolean().optional(),
  snapshot: snapshotMode, maxChars, capture: z.union([z.boolean(), z.string().min(1).max(200),
    strict({ full: z.literal(true), urlContains: z.string().min(1).max(200).optional() })]).optional(),
  record: z.boolean().optional(), emulate: EmulateSchema.optional(), browser: BrowserSchema.optional(),
};
export const RunInputSchema = z.union([
  strict({ ...options, steps: withOwnFields(z.array(RunStepSchema).min(1).max(FLOW_LIMITS.operations)) }),
  strict({ ...options, flow: FlowSchema }),
]);
export type RunInput = z.infer<typeof RunInputSchema>;
