import { z } from 'zod';
import { DocumentTargetSchema, ExtractFieldsSchema, OriginSchema } from '@browsen/core-protocol';
import type { AuthorityMode } from '@browsen/core-protocol';

const ref = z.string().min(1).max(256);
const browser = z.enum(['chrome', 'brave', 'edge', 'firefox']).optional();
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
  z.strictObject({ do: z.literal('tree'), ...stepOptions, scope: ref.optional(), filter: z.string().optional(), interactiveOnly: z.boolean().optional() }),
  z.strictObject({ do: z.literal('click'), ...stepOptions, ...element, force, saveSecret,
    button: z.enum(['left', 'right', 'middle']).optional(), double: z.boolean().optional(), clickCount: z.int().min(1).max(2).optional(),
  }).refine(hasTarget, 'Provide ref or find.').meta(targetKeys),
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
  z.strictObject({ do: z.literal('press'), ...stepOptions, ...element, key: z.string().min(1) }),
  z.strictObject({ do: z.literal('read'), ...stepOptions, ...element, saveSecret, maxChars: clamped(1, 50_000).optional() })
    .refine(hasTarget, 'Provide ref or find.').meta(targetKeys),
  z.strictObject({ do: z.literal('wait'), ...stepOptions, ...element, urlContains, timeoutMs,
    ms: z.number().optional(), text: z.string().optional(), gone: z.string().optional(),
    load: z.boolean().optional(), idle: z.boolean().optional(), idleMs: z.number().optional(),
    state: z.enum(waitStates).optional(), valueContains: z.string().optional(),
  }).refine(step => step.state === undefined
    ? step.ref === undefined && step.valueContains === undefined
    : hasTarget(step), 'Element waits require a state and ref or find.'),
  z.strictObject({ do: z.literal('goto'), ...stepOptions, url: z.url({ protocol: /^https?$/ }) }),
  z.strictObject({ do: z.literal('back'), ...stepOptions }),
  z.strictObject({ do: z.literal('forward'), ...stepOptions }),
  z.strictObject({ do: z.literal('reload'), ...stepOptions, ignoreCache: z.boolean().optional() }),
  z.strictObject({ do: z.literal('scroll'), ...stepOptions, ...element, dx: z.number().optional(), dy: z.number().optional() }),
  z.strictObject({ do: z.literal('hover'), ...stepOptions, ...element })
    .refine(hasTarget, 'Provide ref or find.').meta(targetKeys),
  z.strictObject({ do: z.literal('pdf'), ...stepOptions, name: fileName }),
  z.strictObject({ do: z.literal('download'), ...stepOptions, ...element, force, urlContains, timeoutMs,
    saveAs: fileName, nameContains: fileName })
    .refine(hasTarget, 'Provide ref or find.').meta(targetKeys),
  z.strictObject({ do: z.literal('drag'), ...stepOptions, ...element, force,
    toRef: ref.optional(), toFind: findTarget.optional(), steps: z.int().min(2).max(20).optional(),
  }).refine(value => hasTarget(value) && (value.toRef !== undefined || value.toFind !== undefined), 'Provide a source and destination.')
    .meta({ allOf: [targetKeys, { anyOf: [{ required: ['toRef'] }, { required: ['toFind'] }] }] }),
]);
const readOnly = {
  browsen_tabs: ['List open tabs (id, title, url, active) in background.', z.strictObject({ browser })],
  browsen_spaces: ['List agent tab groups ("Browsen · <name>") and their tabs.', z.strictObject({ browser })],
  browsen_tree: ['Read compact multi-frame accessibility tree with [eN] refs; redacts secrets. Supports interactiveOnly, filter, scope, diff.',
    z.strictObject({ tabId, maxChars, interactiveOnly: z.boolean().optional(), filter: z.string().optional(), scope: ref.optional(),
      diff: z.boolean().optional(), browser })],
  browsen_read: ['Read main article text in background; optionally scope by ref or omit links. search:"text" instead returns only the lines of the whole page (menus and sidebars too) that contain it.',
    z.strictObject({ tabId, maxChars: clamped(500, 50_000).optional(), scope: ref.optional(), search: z.string().trim().min(1).max(200).optional(),
      includeLinks: z.boolean().optional(), browser })],
  browsen_timings: ['Read per-frame load timings and slowest requests (query strings stripped).',
    z.strictObject({ tabId, limit: clamped(1, 50).optional(), browser })],
  browsen_screenshot: ['Capture background screenshot with secrets masked by default; annotate adds [eN] labels, maxWidth caps width (default 800, 0=native).',
    z.strictObject({ tabId, format: z.enum(['webp', 'png', 'jpeg']).optional(), quality: clamped(10, 100).optional(),
      fullPage: z.boolean().optional(), ref: ref.optional(), find: findTarget.optional(), maskSensitive: z.boolean().default(true),
      annotate: z.boolean().optional(), maxWidth: clamped(0, 4096).optional(), browser })],
  browsen_diagnostics: ['Read console errors/warnings and redacted failed or slow network requests; requests:true also lists fetch/XHR calls made.',
    z.strictObject({ tabId, listenMs: clamped(0, 5000).optional(), slowMs: clamped(100, 60_000).optional(),
      limit: clamped(1, 100).optional(), includeWarnings: z.boolean().optional(), requests: z.boolean().optional(), browser })],
  browsen_snapshot: ['Read sanitized snapshot for tabId or origin-guarded target.', z.strictObject({
    tabId: tabId.optional(), target: DocumentTargetSchema.optional(), browser,
    scope: ref.optional(), tokenBudget: z.int().positive().optional(),
  }).refine(args => args.tabId !== undefined || args.target !== undefined, 'Provide tabId or target.document.tabId.')
    .refine(args => args.tabId === undefined || args.target === undefined || args.tabId === args.target.document.tabId,
      'tabId and target.document.tabId must match.')
    .meta({ anyOf: [{ required: ['tabId'] }, { required: ['target'] }] })],
  browsen_state_peek: ['List embedded app state sources/paths (Next, Nuxt, Apollo, React Query, JSON-LD) or read scalar dot-paths.',
    z.strictObject({ tabId, fields: z.array(z.string().min(1).max(200)).max(128).optional(),
      sources: z.array(z.enum(['next', 'nuxt', 'react_query', 'apollo', 'json_ld'])).optional(), browser })],
  browsen_extract_table: ['List tables/grids across frames or extract one (ref/index) to snapshotId with previewRows (default 1) or csv_safe.',
    z.strictObject({ tabId, ref: ref.optional(), index: z.int().nonnegative().optional(),
      maxRows: clamped(1, 5000).optional(), previewRows: clamped(0, 50).optional(),
      format: z.enum(['json', 'csv_safe']).optional(), browser })],
  browsen_extract_fields: ['Validate up to 30 fields by visible label or tree ref. Sensitive values are masked.',
    ExtractFieldsSchema.extend({ browser })],
  browsen_query: ['Filter stored table rows (equals, contains, ES number gt/lt); returns columns + row value arrays, cursor if paged.',
    z.strictObject({ snapshotId: ref, field: ref.optional(), equals: z.union([z.string(), z.number()]).optional(),
      contains: z.string().optional(), gt: z.number().optional(), lt: z.number().optional(), limit: clamped(1, 500).optional() })],
  browsen_page_cursor: ['Fetch next rows from a browsen_query or browsen_extract_table cursor.', z.strictObject({
    cursor: ref, limit: clamped(1, 500).optional(),
  })],
  browsen_reconcile_preview: ['Diff two table snapshots by keyFields and compareFields.',
    z.strictObject({ left: ref, right: ref, keyFields: z.array(ref).min(1), compareFields: z.array(ref).min(1) })],
  browsen_wait_settled: ['Wait read-only for load/idle, text/gone, find, or redacted urlContains; optional snapshot.',
    z.strictObject({ tabId, text: z.string().optional(), gone: z.string().optional(), find: findTarget.optional(),
      urlContains: z.string().min(1).optional(), idle: z.boolean().optional(),
      idleMs: clamped(100, 5000).optional(), timeoutMs: clamped(100, 110_000).optional(), snapshot: snapshotMode, browser })],
} as const;

const interactive = {
  browsen_open: ['Open URL in background tab in its own agent space per session (reuses same-site tab in space; same URL reloads it); never touches user tabs.',
    z.strictObject({ url: z.url({ protocol: /^https?$/ }), space, browser })],
  browsen_run: ['Run up to 50 steps; defaults to diff tree at end (snapshot:"full"|"none"|bool). Steps use ref or find{role?,name?,exact?,nth?}; expectedOrigin locks origin; dialog handles alerts; force uses DOM events. capture:true|urlSubstring returns page fetch/XHR calls with redacted bodies. record:true saves a video of the run for the user and returns its file. Secrets stay hidden: saveSecret{name,envFile} on read or copy-button click writes a .env; fill takes fromEnv{name,envFile}, newPassword{username} or samePassword:true.',
    z.strictObject({
      tabId, steps: z.array(step).min(1).max(50), expectedOrigin: OriginSchema.optional(), continueOnError: z.boolean().optional(),
      snapshot: snapshotMode, maxChars, capture: z.union([z.boolean(), z.string().min(1).max(200)]).optional(), record: z.boolean().optional(), browser,
    })],
  browsen_space_close: ['Close all tabs in one agent space (default: this session space).', z.strictObject({ space, browser })],
  browsen_tab_close: ['Close one tab inside an agent space.', z.strictObject({ tabId, browser })],
  browsen_act: ['Run one step (same step format as browsen_run); returns snapshot only when truthy.',
    z.strictObject({ tabId, step, expectedOrigin: OriginSchema.optional(), snapshot: snapshotMode, maxChars, browser })],
  browsen_batch_act: ['Run multiple steps (same step format as browsen_run); returns per-step results and snapshot only when truthy.',
    z.strictObject({ tabId, steps: z.array(step).min(1).max(50), expectedOrigin: OriginSchema.optional(), continueOnError: z.boolean().optional(),
      snapshot: snapshotMode, maxChars, browser })],
  browsen_fetch_in_session: ['Same-origin GET with session cookies (no redirects, text/HTML->text only).',
    z.strictObject({ tabId, url: z.url({ protocol: /^https?$/ }), maxChars: clamped(500, 200_000).optional(), browser })],
  browsen_handover: ['Ask user for a manual step (sign-in, 2FA, captcha): notification + page card beside ref; tab is read-only for agents meanwhile. status "waiting" gives handoverId + link: send link to user, call again with handoverId (max 15 min). sign_in ends itself on leaving login pages. Already done? handoverId+end:true frees tab.',
    z.strictObject({ tabId: tabId.optional(), reason: z.enum(['sign_in', 'confirmation', 'browser_prompt', 'manual_step']).optional(),
      message: z.string().max(200).optional(), ref: ref.optional(), handoverId: z.string().regex(/^[a-z]{16}$/).optional(),
      timeoutMs: clamped(0, 110_000).optional(), end: z.literal(true).optional(), browser })
      .refine(value => !value.end || value.handoverId, { message: 'end needs handoverId', path: ['end'] })],
  browsen_download_watch: ['Wait for download completion (by downloadId or urlContains).',
    z.strictObject({ downloadId: z.int().nonnegative().optional(), urlContains: z.string().max(200).optional(),
      timeoutMs: clamped(1000, 110_000).optional(), browser })],
  browsen_upload_local: ['Attach files relative to BROWSEN_UPLOAD_DIR (%USERPROFILE%\\Browsen\\subidas) to file input ref.',
    z.strictObject({ tabId, ref, files: z.array(z.string().min(1).max(260)).min(1).max(20), browser })],
  // One tool for replay, recording and schedules keeps a single schema and description in the catalogue.
  browsen_recipe_run: ['List, run or update recipes. items run in a job; poll/resume by jobId. record start/stop needs tabId. Schedule with every, at HH:MM, date if once, weekday Mon=1.',
    z.strictObject({ recipeId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).optional(),
      values: z.record(z.string(), z.union([z.string(), z.number()])).optional(), space, snapshot: snapshotMode, browser,
      record: z.enum(['start', 'stop']).optional(), tabId: tabId.optional(), description: z.string().max(300).optional(),
      action: z.enum(['add', 'list', 'remove']).optional(), scheduleId: z.uuid().optional(),
      every: z.enum(['once', 'hourly', 'daily', 'weekdays', 'weekly']).optional(),
      at: z.string().optional(), weekday: z.int().min(1).max(7).optional(), date: z.iso.date().optional(),
      missed: z.enum(['skip', 'run']).optional(),
      items: z.array(z.record(z.string(), z.union([z.string(), z.number()]))).min(1).max(500).optional(),
      onError: z.enum(['stop', 'skip']).optional(), jobId: z.uuid().optional(), resume: z.boolean().optional(),
      update: z.strictObject({
        steps: z.array(z.looseObject({ do: z.string() })).min(1).max(50).optional(),
        expect: z.strictObject({ text: z.string().optional(), urlContains: z.string().optional() }).nullable().optional(),
        description: z.string().max(300).optional(),
      }).optional(),
    }).refine(args => args.record
      ? args.tabId !== undefined && args.values === undefined && args.space === undefined && args.snapshot === undefined &&
        args.action === undefined && args.items === undefined && args.update === undefined && args.jobId === undefined &&
        args.resume === undefined && args.onError === undefined
      : args.tabId === undefined && args.description === undefined)],
} as const;

export type ToolName = keyof typeof readOnly | keyof typeof interactive;

const BROWSER_ENUM_TOOLS = new Set<ToolName>(['browsen_tabs', 'browsen_open', 'browsen_snapshot']);
const STEP_ACTIONS = [
  'tree', 'click', 'fill', 'select', 'choose', 'check', 'press', 'read', 'wait',
  'goto', 'back', 'forward', 'reload', 'scroll', 'hover', 'download', 'drag', 'pdf',
];
const STEP_WIRE_SCHEMA = {
  type: 'object',
  required: ['do'],
  properties: {
    do: { type: 'string', enum: STEP_ACTIONS },
    ref: { type: 'string' },
    find: { type: 'object' },
    value: { type: 'string' },
    option: { type: 'string' },
    state: { type: 'string', enum: waitStates },
    valueContains: { type: 'string' },
    key: { type: 'string' },
    url: { type: 'string' },
    checked: { type: 'boolean' },
    force: { type: 'boolean' },
    button: { type: 'string', enum: ['left', 'right', 'middle'] },
    double: { type: 'boolean' },
    toRef: { type: 'string' },
    toFind: { type: 'object' },
    text: { type: 'string' },
    gone: { type: 'string' },
    ms: { type: 'number' },
    load: { type: 'boolean' },
    idle: { type: 'boolean' },
    urlContains: { type: 'string' },
    name: { type: 'string' },
    saveAs: { type: 'string' },
    nameContains: { type: 'string' },
    timeoutMs: { type: 'number' },
    dialog: {},
    id: { type: 'string' },
    saveSecret: { type: 'object' },
    fromEnv: { type: 'object' },
    newPassword: { type: 'object' },
    samePassword: { type: 'boolean' },
  },
};
const MINIMAL_STEP_WIRE_SCHEMA = { type: 'object', required: ['do'], properties: { do: { type: 'string' } } };
const SNAPSHOT_WIRE_SCHEMA = { anyOf: [{ type: 'boolean' }, { type: 'string' }] };
const STRIPPED_KEYS = new Set([
  '$schema', 'description', 'minLength', 'maxLength', 'pattern', 'format',
  'exclusiveMinimum', 'default', 'minItems', 'maxItems', 'propertyNames',
]);

function compactWireNode(node: unknown, toolName: ToolName, path: string): unknown {
  if (Array.isArray(node)) return node.map(item => compactWireNode(item, toolName, path));
  if (!node || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (STRIPPED_KEYS.has(k)) continue;
    if (k === 'additionalProperties' && !(toolName === 'browsen_snapshot' && path === '') &&
        !(toolName === 'browsen_extract_fields' && path === 'properties.fields')) continue;
    if ((k === 'minimum' || k === 'maximum') && !(toolName === 'browsen_snapshot' && path === 'properties.tabId' && k === 'minimum')) {
      continue;
    }
    const nextPath = path ? `${path}.${k}` : k;
    out[k] = k === 'properties' && v && typeof v === 'object'
      ? Object.fromEntries(Object.entries(v).map(([pk, pv]) => {
        if (pk === 'browser' && !BROWSER_ENUM_TOOLS.has(toolName)) return [pk, { type: 'string' }];
        if (pk === 'snapshot') return [pk, SNAPSHOT_WIRE_SCHEMA];
        if (pk === 'find' && toolName !== 'browsen_run') return [pk, { type: 'object' }];
        return [pk, compactWireNode(pv, toolName, `${nextPath}.${pk}`)];
      }))
      : compactWireNode(v, toolName, nextPath);
  }
  return out;
}

function wireInputSchema(toolName: ToolName, schema: z.ZodType): Record<string, unknown> {
  const wire = compactWireNode(z.toJSONSchema(schema, { io: 'input' }), toolName, '') as Record<string, unknown>;
  const props = wire.properties as Record<string, Record<string, unknown>> | undefined;
  if (!props) return wire;
  if (toolName === 'browsen_run' && props.steps) props.steps.items = STEP_WIRE_SCHEMA;
  else if (toolName === 'browsen_act') props.step = MINIMAL_STEP_WIRE_SCHEMA;
  else if (toolName === 'browsen_batch_act' && props.steps) props.steps.items = MINIMAL_STEP_WIRE_SCHEMA;
  else if (toolName === 'browsen_recipe_run') {
    props.items = { type: 'array', items: { type: 'object' } };
    props.update = { type: 'object' };
  }
  return wire;
}

function hasTool<T extends object>(tools: T, name: string): name is keyof T & string {
  return Object.hasOwn(tools, name);
}

export function findTool(mode: AuthorityMode, name: string) {
  if (hasTool(readOnly, name)) return { name, spec: readOnly[name], readOnly: true };
  if (mode === 'interactive' && hasTool(interactive, name)) {
    return { name, spec: interactive[name], readOnly: false };
  }
  return undefined;
}

export function listTools(mode: AuthorityMode) {
  const names = mode === 'interactive'
    ? [...Object.keys(readOnly), ...Object.keys(interactive)]
    : Object.keys(readOnly);
  return names.map(name => {
    const tool = findTool(mode, name)!;
    const [description, schema] = tool.spec;
    return {
      name,
      description,
      inputSchema: wireInputSchema(tool.name, schema),
      ...(tool.readOnly ? { annotations: { readOnlyHint: true } } : {}),
    };
  });
}
