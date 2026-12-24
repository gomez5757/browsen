import { z } from 'zod';
import { toolCatalog } from './tool-catalog.js';
export { listTools } from './tool-catalog.js';
import { EmulateSchema, WaterfallViewSchema, EvalStepSchema, FlowSchema, BatchTreeInputSchema, CollectSchema, DocumentTargetSchema, ExtractFieldsSchema, OpenInputSchema, OriginSchema } from '@browsen/core-protocol';
import type { AuthorityMode } from '@browsen/core-protocol';

const ref = z.string().min(1).max(256);
// scope narrows to one element of the tree: only an [eN] ref names it, never a CSS selector.
const scope = z.string().regex(/^e\d{1,9}$/, 'scope takes a tree ref like e12 from browsen_tree, not a CSS selector.').optional();
const columns = z.array(ref).min(1).max(200).refine(values => new Set(values).size === values.length).optional();
const dateError = 'write the date as 2026-10-01, whatever the table shows';
const dateFilter = z.iso.date(dateError).or(z.iso.datetime({ offset: true, error: dateError })).optional();
const browser = z.enum(['chrome', 'brave', 'edge', 'opera', 'vivaldi', 'firefox']).optional();
const tabId = z.int().nonnegative();
// Wire schemas leave limits out to stay small, so a number out of range is brought into range instead of refused.
const clamped = (min: number, max: number) => z.number().transform(value => Math.min(max, Math.max(min, Math.round(value))));
const maxChars = clamped(500, 100_000).optional();
const space = z.string().min(1).max(40).optional();
const snapshotMode = z.union([z.boolean(), z.enum(['diff', 'full', 'none'])]).optional();
// A role alone finds the first control of that role; nameContains is read as a partial name; unknown keys are dropped.
const findTarget = z.object({
  role: z.string().min(1).optional(), name: z.string().min(1).optional(), nameContains: z.string().min(1).optional(),
  exact: z.boolean().optional(), nth: z.int().nonnegative().optional(),
  within: z.strictObject({ link: z.string().min(1).max(200).describe('part of a link path; search only its article, li or row') }).optional(),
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
    z.strictObject({
      action: z.enum(['accept', 'dismiss']),
      promptText: z.string().max(1000).optional(),
    }),
  ]).optional(),
};
const force = z.boolean().optional();
// Undone when the call ends.
const emulate = EmulateSchema.optional();
const waterfall = WaterfallViewSchema.safeExtend({ browser });
// Firefox only provides a user-initiated summary. Other browsers negotiate support at dispatch.
const supported = (v: { browser?: string | undefined; memory?: boolean | undefined; audit?: boolean | undefined;
  coverage?: boolean | undefined; profile?: { coverage?: boolean | undefined } | undefined }) =>
  v.browser !== 'firefox' || !(v.memory || v.audit || v.coverage || v.profile?.coverage);
// Viewport CSS pixels: a screenshot pixel divided by its scale, plus its offset.
const at = z.strictObject({ x: z.number().min(0), y: z.number().min(0) }).optional();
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
const envTarget = z.strictObject({ name: z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/), envFile: z.string().min(1).max(1024) });
const saveSecret = envTarget.optional();
const step = z.discriminatedUnion('do', [
  z.strictObject({ do: z.literal('tree'), ...stepOptions, scope, filter: z.string().optional(), interactiveOnly: z.boolean().optional() }),
  z.strictObject({ do: z.literal('click'), ...stepOptions, ...element, at, force, saveSecret, modifiers,
    button: z.enum(['left', 'right', 'middle']).optional(), double: z.boolean().optional(), clickCount: z.int().min(1).max(3).optional(),
  }).refine(hasPoint, 'Provide ref, find or at.').meta(pointKeys),
  z.strictObject({ do: z.literal('fill'), ...stepOptions, ...element, value: z.string().optional(), fromEnv: envTarget.optional(),
    newPassword: z.strictObject({ username: z.string().min(1).max(256), length: z.int().min(12).max(64).optional(),
      symbols: z.boolean().optional() }).optional(), samePassword: z.literal(true).optional(),
  }).refine(hasTarget, 'Provide ref or find.')
    .refine(step => [step.value, step.fromEnv, step.newPassword, step.samePassword].filter(field => field !== undefined).length === 1,
      'Provide one of value, fromEnv, newPassword or samePassword.').meta(targetKeys),
  z.strictObject({ do: z.literal('select'), ...stepOptions, ...element, value: z.string() })
    .refine(hasTarget, 'Provide ref or find.').meta(targetKeys),
  z.strictObject({ do: z.literal('choose'), ...stepOptions, ...element, option: z.string().trim().min(1) })
    .refine(hasTarget, 'Provide ref or find.').meta(targetKeys),
  z.strictObject({ do: z.literal('check'), ...stepOptions, ...element, checked: z.boolean().optional(), force })
    .refine(hasTarget, 'Provide ref or find.').meta(targetKeys),
  // Agents often pass modifiers as on click; press takes them in the key ("Shift+B"), so they are folded in.
  z.strictObject({ do: z.literal('press'), ...stepOptions, ...element, key: z.string().min(1), holdMs: clamped(0, 10_000).optional(), modifiers })
    .transform(({ modifiers: held, ...press }) => held?.length ? { ...press, key: [...held, press.key].join('+') } : press),
  z.strictObject({ do: z.literal('mouse'), ...stepOptions, ...element, at, action: z.enum(['down', 'up']),
    button: z.enum(['left', 'right', 'middle']).optional(), modifiers }).refine(hasPoint, 'Provide ref, find or at.').meta(pointKeys),
  z.strictObject({ do: z.literal('type'), ...stepOptions, text: z.string().min(1).max(2000), at }),
  z.strictObject({ do: z.literal('read'), ...stepOptions, ...element, saveSecret, maxChars: clamped(1, 50_000).optional() })
    .refine(hasTarget, 'Provide ref or find.').meta(targetKeys),
  z.strictObject({ do: z.literal('wait'), ...stepOptions, ...element, urlContains, timeoutMs,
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
  z.strictObject({ do: z.literal('goto'), ...stepOptions, url: z.url({ protocol: /^https?$/ }) }),
  z.strictObject({ do: z.literal('back'), ...stepOptions }),
  z.strictObject({ do: z.literal('forward'), ...stepOptions }),
  z.strictObject({ do: z.literal('reload'), ...stepOptions, ignoreCache: z.boolean().optional() }),
  z.strictObject({ do: z.literal('scroll'), ...stepOptions, ...element, at, dx: z.number().optional(), dy: z.number().optional() }),
  z.strictObject({ do: z.literal('hover'), ...stepOptions, ...element, at })
    .refine(hasPoint, 'Provide ref, find or at.').meta(pointKeys),
  z.strictObject({ do: z.literal('pdf'), ...stepOptions, name: fileName }),
  z.strictObject({ do: z.literal('download'), ...stepOptions, ...element, force, urlContains, timeoutMs,
    saveAs: fileName, nameContains: fileName })
    .refine(hasTarget, 'Provide ref or find.').meta(targetKeys),
  z.strictObject({ do: z.literal('drag'), ...stepOptions, ...element, at, force,
    toRef: ref.optional(), toFind: findTarget.optional(), toAt: at, steps: z.int().min(2).max(20).optional(),
  }).refine(value => hasPoint(value) && (value.toRef !== undefined || value.toFind !== undefined || value.toAt !== undefined), 'Provide a source and destination.')
    .meta({ allOf: [pointKeys, { anyOf: [{ required: ['toRef'] }, { required: ['toFind'] }, { required: ['toAt'] }] }] }),
]);
const simpleTree = z.strictObject({
  tabId, maxChars, interactiveOnly: z.boolean().optional(), filter: z.string().optional(), scope,
  diff: z.boolean().optional(), browser,
});
// Select before parsing so simple calls retain field-specific errors and maxChars clamping.
const treeInput = z.transform((value, ctx) => {
  const batch = value !== null && typeof value === 'object' &&
    (Object.hasOwn(value, 'items') || Object.hasOwn(value, 'jobId'));
  const result = (batch ? BatchTreeInputSchema : simpleTree).safeParse(value);
  if (result.success) return result.data;
  for (const issue of result.error.issues) ctx.issues.push({ ...issue, input: undefined });
  return z.NEVER;
});

const readOnly = {
  browsen_tabs: [toolCatalog.browsen_tabs.description, z.strictObject({ browser })],
  browsen_spaces: [toolCatalog.browsen_spaces.description, z.strictObject({ browser })],
  browsen_tree: [toolCatalog.browsen_tree.description, treeInput],
  browsen_read: [toolCatalog.browsen_read.description,
    z.strictObject({ tabId, maxChars: clamped(500, 50_000).optional(), scope, search: z.string().trim().min(1).max(200).optional(),
      includeLinks: z.boolean().optional(), browser })],
  browsen_timings: [toolCatalog.browsen_timings.description,
    z.strictObject({ tabId, limit: clamped(1, 50).optional(), vitals: z.boolean().optional(), metrics: z.boolean().optional(),
      memory: z.boolean().optional(), audit: z.boolean().optional(),
      traceMs: clamped(500, 10_000).optional(), listenMs: clamped(0, 10_000).optional(), browser }).refine(supported, 'UNSUPPORTED_CAPABILITY')],
  browsen_accessibility: [toolCatalog.browsen_accessibility.description,
    z.strictObject({ tabId, limit: clamped(100, 5000).optional(), browser })],
  browsen_screenshot: [toolCatalog.browsen_screenshot.description,
    z.strictObject({ tabId, format: z.enum(['webp', 'png', 'jpeg']).optional(), quality: clamped(10, 100).optional(),
      fullPage: z.boolean().optional(), ref: ref.optional(), find: findTarget.optional(), maskSensitive: z.boolean().default(true),
      region: z.strictObject({ x: z.number().min(0), y: z.number().min(0), width: z.number().min(1), height: z.number().min(1) }).optional(), emulate,
      annotate: z.boolean().optional(), maxWidth: clamped(0, 4096).optional(), browser })],
  browsen_diagnostics: [toolCatalog.browsen_diagnostics.description,
    z.strictObject({ tabId, listenMs: clamped(0, 5000).optional(), slowMs: clamped(100, 60_000).optional(),
      coverage: z.boolean().optional(),
      limit: clamped(1, 100).optional(), includeWarnings: z.boolean().optional(), requests: z.boolean().optional(),
      search: z.string().trim().min(1).max(200).optional(), sinceLastCall: z.boolean().optional(), allLevels: z.boolean().optional(), browser })
      .refine(supported, 'UNSUPPORTED_CAPABILITY')],
  browsen_snapshot: [toolCatalog.browsen_snapshot.description, z.strictObject({
    tabId: tabId.optional(), target: DocumentTargetSchema.optional(), browser,
    scope, tokenBudget: z.int().positive().optional(),
  }).refine(args => args.tabId !== undefined || args.target !== undefined, 'Provide tabId or target.document.tabId.')
    .refine(args => args.tabId === undefined || args.target === undefined || args.tabId === args.target.document.tabId,
      'tabId and target.document.tabId must match.')
    .meta({ anyOf: [{ required: ['tabId'] }, { required: ['target'] }] })],
  browsen_state_peek: [toolCatalog.browsen_state_peek.description,
    z.strictObject({ tabId, fields: z.array(z.string().min(1).max(200)).max(128).optional(),
      sources: z.array(z.enum(['next', 'nuxt', 'react_query', 'apollo', 'json_ld'])).optional(), browser })],
  browsen_extract_table: [toolCatalog.browsen_extract_table.description,
    z.strictObject({ tabId, ref: ref.optional(), index: z.int().nonnegative().optional(),
      maxRows: clamped(1, 5000).optional(), previewRows: clamped(0, 50).optional(),
      format: z.enum(['json', 'csv_safe']).optional(), browser })],
  browsen_extract_fields: [toolCatalog.browsen_extract_fields.description,
    ExtractFieldsSchema.extend({ browser })],
  browsen_query: [toolCatalog.browsen_query.description,
    z.strictObject({ snapshotId: ref, field: ref.optional(), equals: z.union([z.string(), z.number()]).optional(),
      contains: z.string().optional(), gt: z.number().optional(), lt: z.number().optional(), limit: clamped(1, 500).optional(),
      columns, after: dateFilter, before: dateFilter, rows: z.array(z.int().min(1).max(20000)).max(20000).optional(),
      export: z.enum(['jsonl', 'csv']).optional() })],
  browsen_page_cursor: [toolCatalog.browsen_page_cursor.description, z.strictObject({
    cursor: ref, limit: clamped(1, 500).optional(), columns,
  })],
  browsen_reconcile_preview: [toolCatalog.browsen_reconcile_preview.description,
    z.strictObject({ left: ref, right: ref, keyFields: z.array(ref).min(1), compareFields: z.array(ref).min(1) })],
  browsen_wait_settled: [toolCatalog.browsen_wait_settled.description,
    z.strictObject({ tabId, text: z.string().optional(), gone: z.string().optional(), find: findTarget.optional(),
      urlContains: z.string().min(1).optional(), idle: z.boolean().optional(),
      idleMs: clamped(100, 5000).optional(), timeoutMs: clamped(100, 110_000).optional(), snapshot: snapshotMode, browser })],
} as const;

const runOptions = {
  tabId, expectedOrigin: OriginSchema.optional(), continueOnError: z.boolean().optional(),
  snapshot: snapshotMode, maxChars, capture: z.union([z.boolean(), z.string().min(1).max(200),
    z.strictObject({ full: z.literal(true), urlContains: z.string().min(1).max(200).optional() })]).optional(),
  record: z.boolean().optional(), emulate, profile: z.strictObject({ coverage: z.boolean().optional() }).optional(), browser,
};
const runInput: z.ZodType<Record<string, unknown> & { browser?: string | undefined }> = z.union([
  z.strictObject({ ...runOptions, steps: z.array(z.union([step, EvalStepSchema])).min(1).max(50),
    capture: z.union([runOptions.capture, z.strictObject({ full: z.literal(true), diagnostic: z.literal(true),
      urlContains: z.string().min(1).max(200).optional() })]) }),
  z.strictObject({ ...runOptions, flow: FlowSchema }),
]).refine(supported, 'UNSUPPORTED_CAPABILITY');
const interactive = {
  browsen_webmcp: [toolCatalog.browsen_webmcp.description,
    z.strictObject({ tabId, action: z.enum(['list', 'call']), name: z.string().min(1).max(200).optional(),
      input: z.record(z.string(), z.unknown()).optional(), expectedOrigin: OriginSchema.optional(), browser })
      .refine(args => args.action === 'list' || args.name !== undefined, 'call needs name.')],
  browsen_storage: [toolCatalog.browsen_storage.description,
    z.strictObject({ tabId: tabId.optional(), action: z.enum(['read', 'save', 'list', 'restore', 'delete']), id: z.string().uuid().optional(), browser })
      .refine(args => ['list', 'delete'].includes(args.action) || args.tabId !== undefined, 'read, save and restore need tabId.')
      .refine(args => !['restore', 'delete'].includes(args.action) || args.id !== undefined, 'restore and delete need id.')],
  browsen_collect: [toolCatalog.browsen_collect.description, CollectSchema],
  browsen_open: [toolCatalog.browsen_open.description, OpenInputSchema],
  browsen_run: [toolCatalog.browsen_run.description, runInput],
  browsen_network: [toolCatalog.browsen_network.description,
    z.union([waterfall, z.strictObject({ networkId: z.string().regex(/^n_[0-9a-f-]{36}$/), id: z.string().regex(/^r\d{1,4}$/).optional(),
      urlContains: z.string().trim().min(1).max(200).optional(), offset: z.int().nonnegative().optional(),
      maxChars: clamped(500, 200_000).optional(), har: z.literal(true).optional(), browser })])],
  browsen_space_close: [toolCatalog.browsen_space_close.description, z.strictObject({ space, browser })],
  browsen_tab_close: [toolCatalog.browsen_tab_close.description, z.strictObject({ tabId, browser })],
  browsen_act: [toolCatalog.browsen_act.description,
    z.strictObject({ tabId, step, expectedOrigin: OriginSchema.optional(), snapshot: snapshotMode, maxChars, browser })],
  browsen_batch_act: [toolCatalog.browsen_batch_act.description,
    z.strictObject({ tabId, steps: z.array(step).min(1).max(50), expectedOrigin: OriginSchema.optional(), continueOnError: z.boolean().optional(),
      snapshot: snapshotMode, maxChars, browser })],
  browsen_fetch_in_session: [toolCatalog.browsen_fetch_in_session.description,
    z.strictObject({ tabId, url: z.url({ protocol: /^https?$/ }), maxChars: clamped(500, 200_000).optional(), browser })],
  browsen_handover: [toolCatalog.browsen_handover.description,
    z.strictObject({ tabId: tabId.optional(), reason: z.enum(['sign_in', 'confirmation', 'browser_prompt', 'manual_step']).optional(),
      message: z.string().max(200).optional(), ref: ref.optional(), handoverId: z.string().regex(/^[a-z]{16}$/).optional(),
      timeoutMs: clamped(0, 110_000).optional(), end: z.literal(true).optional(), browser })
      .refine(value => !value.end || value.handoverId, { message: 'end needs handoverId', path: ['end'] })],
  browsen_download_watch: [toolCatalog.browsen_download_watch.description,
    z.strictObject({ downloadId: z.int().nonnegative().optional(), urlContains: z.string().trim().min(1).max(200).optional(),
      timeoutMs: clamped(1000, 110_000).optional(), browser })
      .refine(args => args.downloadId !== undefined || args.urlContains !== undefined, 'Pass downloadId or urlContains.')],
  browsen_upload_local: [toolCatalog.browsen_upload_local.description,
    z.strictObject({ tabId, ref: ref.optional(), find: findTarget.optional(), at, files: z.array(z.string().min(1).max(260)).min(1).max(20), drop: z.boolean().optional(), browser })
      .refine(value => hasTarget(value) || (value.drop === true && value.at !== undefined), 'Provide ref or find; with drop:true, at also works.')
      .meta(pointKeys)],
  // One tool for replay, recording and schedules keeps a single schema and description in the catalogue.
  browsen_recipe_run: [toolCatalog.browsen_recipe_run.description,
    z.strictObject({ recipeId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).optional(),
      values: z.record(z.string(), z.union([z.string(), z.number()])).optional(), space, snapshot: snapshotMode, browser,
      record: z.enum(['start', 'stop']).optional(), tabId: tabId.optional(), description: z.string().max(300).optional(),
      action: z.enum(['add', 'list', 'remove']).optional(), scheduleId: z.uuid().optional(),
      every: z.enum(['once', 'hourly', 'daily', 'weekdays', 'weekly', 'monthly', 'cron']).optional(),
      at: z.string().optional(), weekday: z.int().min(1).max(7).optional(), date: z.iso.date().optional(),
      day: z.int().min(1).max(31).optional(), cron: z.string().max(100).optional(),
      missed: z.enum(['skip', 'run']).optional(), notify: z.enum(['always', 'errors', 'never']).optional(),
      items: z.array(z.record(z.string(), z.union([z.string(), z.number()]))).min(1).max(500).optional(),
      onError: z.enum(['stop', 'skip']).optional(), jobId: z.uuid().optional(), resume: z.boolean().optional(),
      recipe: z.strictObject({
        url: z.string().min(1), steps: z.array(z.looseObject({ do: z.string() })).min(1).max(50),
        expect: z.strictObject({ text: z.string().optional(), urlContains: z.string().optional() }).optional(),
      }).optional(),
      from: z.strictObject({
        snapshotId: z.string().min(1), rows: z.array(z.int().positive()).min(1).max(20_000).optional(),
        where: z.strictObject({ field: z.string().min(1), equals: z.union([z.string(), z.number()]).optional(),
          contains: z.string().optional(), gt: z.number().optional(), lt: z.number().optional(),
          after: dateFilter, before: dateFilter,
        }).optional(),
      }).optional(),
      dryRun: z.literal(true).optional(), probe: z.int().min(0).max(3).optional(),
      planId: z.string().regex(/^p_[a-f0-9-]{36}$/).optional(), paceMs: z.int().min(0).max(60_000).optional(),
      idempotent: z.boolean().optional(), wait: z.int().min(0).max(3600).optional(), report: z.literal(true).optional(),
      update: z.strictObject({
        steps: z.array(z.looseObject({ do: z.string() })).min(1).max(50).optional(),
        expect: z.strictObject({ text: z.string().optional(), urlContains: z.string().optional() }).nullable().optional(),
        description: z.string().max(300).optional(),
      }).optional(),
    }).refine(args => args.record
      ? args.tabId !== undefined && args.values === undefined && args.space === undefined && args.snapshot === undefined &&
        args.action === undefined && args.items === undefined && args.update === undefined && args.jobId === undefined &&
        args.resume === undefined && args.onError === undefined
      : args.tabId === undefined && args.description === undefined,
    'record needs tabId and no values, space, snapshot, action, items, update, jobId, resume or onError; tabId and description only go with record.')],
} as const;

export type ToolName = keyof typeof readOnly | keyof typeof interactive;

function hasTool<T extends object>(tools: T, name: string): name is keyof T & string {
  return Object.hasOwn(tools, name);
}

export function findTool(mode: AuthorityMode, name: string) {
  if (mode === 'strict_read' && name === 'browsen_network')
    return { name: 'browsen_network' as const, spec: [toolCatalog.browsen_network.description, waterfall] as const, readOnly: true };
  if (mode === 'strict_read' && name === 'browsen_screenshot')
    return { name: 'browsen_screenshot' as const, spec: [toolCatalog.browsen_screenshot.description, readOnly.browsen_screenshot[1].omit({ emulate: true })] as const, readOnly: true };
  if (hasTool(readOnly, name)) return { name, spec: readOnly[name], readOnly: true };
  if (mode === 'interactive' && hasTool(interactive, name)) {
    return { name, spec: interactive[name], readOnly: false };
  }
  return undefined;
}
