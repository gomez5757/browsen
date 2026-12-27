import type { AuthorityMode } from '@browsen/core-protocol';

// Discovery must stay independent of the runtime validators and browser bridge.
const str = { type: 'string' };
const num = { type: 'number' };
const int = { type: 'integer' };
const bool = { type: 'boolean' };
const object = { type: 'object' };
const choices = (...values: string[]) => ({ enum: values });
const array = (items: unknown) => ({ type: 'array', items });
const objectSchema = (
  properties: Record<string, unknown>, required: string[] = [], extra: Record<string, unknown> = {},
) => ({ type: 'object', properties, ...(required.length ? { required } : {}), ...extra });

// Enum/const already constrain the type; type arrays replace unions of plain types.
// Argument validation remains in tools.ts; this is the same public wire contract.
export const toolCatalog = {
  browsen_tabs: {
    description: "Session/shared tabs.",
    inputSchema: objectSchema({ browser: str }),
    readOnly: true,
  },
  browsen_spaces: {
    description: "Agent groups.",
    inputSchema: objectSchema({ browser: str }),
    readOnly: true,
  },
  browsen_tree: {
    description: "Redacted [eN] tree. Batch 1–10/jobId/cancel disabled. Highlighted code: interactiveOnly, then browsen_read.",
    inputSchema: objectSchema({ tabId: int, maxChars: num, interactiveOnly: bool, filter: str, scope: str, diff: bool, browser: str }, ["tabId"]),
    readOnly: true,
  },
  browsen_read: {
    description: "Article/search.",
    inputSchema: objectSchema({ tabId: int, maxChars: num, scope: str, search: str, includeLinks: bool, browser: str }, ["tabId"]),
    readOnly: true,
  },
  browsen_timings: {
    description: "Performance",
    inputSchema: objectSchema({ tabId: int, limit: num, vitals: bool, metrics: bool, memory: bool, audit: bool, traceMs: num, listenMs: num, browser: str }, ["tabId"]),
    readOnly: true,
  },
  browsen_accessibility: {
    description: "Accessibility.",
    inputSchema: objectSchema({ tabId: int, limit: num, browser: str }, ["tabId"]),
    readOnly: true,
  },
  browsen_screenshot: {
    description: "Masked CSS region{x,y,width,height}.",
    inputSchema: objectSchema({
      tabId: int,
      format: choices("webp", "png", "jpeg"),
      quality: num,
      fullPage: bool,
      ref: str,
      find: object,
      maskSensitive: bool,
      region: object,
      emulate: object,
      annotate: bool,
      maxWidth: num,
      browser: str
    }, ["tabId"]),
    readOnly: true,
  },
  browsen_diagnostics: {
    description: "Console/network/CSS",
    inputSchema: objectSchema({
      tabId: int,
      listenMs: num,
      slowMs: num,
      limit: num,
      includeWarnings: bool,
      requests: bool,
      search: str,
      sinceLastCall: bool,
      allLevels: bool,
      coverage: bool,
      browser: str
    }, ["tabId"]),
    readOnly: true,
  },
  browsen_snapshot: {
    description: "Origin-checked.",
    inputSchema: objectSchema({
      tabId: { type: "integer", minimum: 0 },
      target: objectSchema({
        document: object,
        origin: str
      }, ["document", "origin"]),
      browser: choices("chrome", "brave", "edge", "opera", "vivaldi", "firefox"),
      scope: str,
      tokenBudget: int
    }, [], { additionalProperties: false, anyOf: [{ required: ["tabId"] }, { required: ["target"] }] }),
    readOnly: true,
  },
  browsen_state_peek: {
    description: "Embedded JSON.",
    inputSchema: objectSchema({ tabId: int, fields: array(str), sources: array(choices("next", "nuxt", "react_query", "apollo", "json_ld")), browser: str }, ["tabId"]),
    readOnly: true,
  },
  browsen_extract_table: {
    description: "Table snapshotId.",
    inputSchema: objectSchema({ tabId: int, ref: str, index: int, maxRows: num, previewRows: num, format: choices("json", "csv_safe"), browser: str }, ["tabId"]),
    readOnly: true,
  },
  browsen_extract_fields: {
    description: "No secrets.",
    inputSchema: objectSchema({
      tabId: int,
      fields: {
        type: "object",
        additionalProperties: objectSchema({
          label: str,
          ref: str,
          type: choices("text", "date", "amount", "integer", "nif", "cif", "nie", "iban", "email", "phone", "postal_code"),
          required: bool
        }, ["type"]),
        maxProperties: 30
      },
      browser: str
    }, ["tabId", "fields"]),
    readOnly: true,
  },
  browsen_query: {
    description: "Filter rows; dates inclusive.",
    inputSchema: objectSchema({
      snapshotId: str,
      field: str,
      equals: { type: ["string", "number"] },
      contains: str,
      gt: num,
      lt: num,
      limit: num,
      columns: array(str),
      after: str,
      before: str,
      rows: array(int),
      export: choices("jsonl", "csv")
    }, ["snapshotId"]),
    readOnly: true,
  },
  browsen_page_cursor: {
    description: "Next rows.",
    inputSchema: objectSchema({ cursor: str, limit: num, columns: array(str) }, ["cursor"]),
    readOnly: true,
  },
  browsen_reconcile_preview: {
    description: "Diff snapshots.",
    inputSchema: objectSchema({ left: str, right: str, keyFields: array(str), compareFields: array(str) }, ["left", "right", "keyFields", "compareFields"]),
    readOnly: true,
  },
  browsen_wait_settled: {
    description: "Wait for all, 30 s max.",
    inputSchema: objectSchema({
      tabId: int,
      text: str,
      gone: str,
      find: object,
      urlContains: str,
      idle: bool,
      idleMs: num,
      timeoutMs: num,
      snapshot: { type: ["boolean", "string"] },
      browser: str
    }, ["tabId"]),
    readOnly: true,
  },
  browsen_webmcp: {
    description: "Untrusted page tools. Permissions apply without readOnlyHint.",
    inputSchema: objectSchema({ tabId: int, action: choices("list", "call"), name: str, input: object, expectedOrigin: str, browser: str }, ["tabId", "action"]),
    readOnly: false,
  },
  browsen_storage: {
    description: "No cookie values. Redacted storage. Encrypted site sessions expire in 7 days. Restore always asks.",
    inputSchema: objectSchema({ tabId: int, action: choices("read", "save", "list", "restore", "delete"), id: str, browser: str }, ["action"]),
    readOnly: false,
  },
  browsen_collect: {
    description: "Collect rows. jobId: wait/stop/resume. items{path,key,fields},until{count,before,idle,minutes},more{name,role}.",
    inputSchema: objectSchema({
      url: str,
      tabId: int,
      jobId: str,
      into: str,
      stop: { const: true },
      resume: { const: true },
      source: choices("auto", "api", "dom"),
      preset: choices("auto", "none", "x_posts"),
      match: str,
      items: object,
      until: object,
      more: object,
      fresh: bool,
      wait: num,
      previewRows: int,
      space: str,
      browser: str
    }),
    readOnly: false,
  },
  browsen_open: {
    description: "Reuses own tab by origin unless reuseExisting:false. A query or a 32+ character path segment asks the user once per new site.",
    inputSchema: objectSchema({ url: str, reuseExisting: bool, space: str, browser: choices("chrome", "brave", "edge", "opera", "vivaldi", "firefox") }, ["url"]),
    readOnly: false,
  },
  browsen_run: {
    description: "≤50 steps/flow; loop≤5, retry≤3, depth≤3. eval: no_ask. Set expectedOrigin. Default diff (full unless an earlier browsen_tree had no filter, interactiveOnly or scope); last step {do:\"tree\",interactiveOnly:true} replaces it. CSS at{x,y}; capture{full:true}:network; saveSecret{name,envFile}: .env.",
    inputSchema: objectSchema({
      tabId: int,
      steps: array(objectSchema({
        do: choices("tree", "click", "fill", "select", "choose", "check", "press", "type", "mouse", "read", "wait", "goto", "back", "forward", "reload", "scroll", "hover", "download", "drag", "pdf", "eval"), code: str, world: choices("ISOLATED", "MAIN"),
        ref: str,
        find: object,
        value: str,
        option: str,
        state: choices("visible", "hidden", "enabled", "disabled", "checked", "unchecked"),
        valueContains: str,
        key: str,
        url: str,
        checked: bool,
        force: bool,
        button: choices("left", "right", "middle"),
        double: bool,
        clickCount: num,
        toRef: str,
        toFind: object,
        at: object,
        action: choices("down", "up"),
        modifiers: array(choices("Shift", "Control", "Alt", "Meta")),
        holdMs: num,
        toAt: object,
        steps: num,
        dx: num,
        dy: num,
        ignoreCache: bool,
        text: str,
        gone: str,
        ms: num,
        load: bool,
        idle: bool,
        urlContains: str,
        name: str,
        saveAs: str,
        nameContains: str,
        timeoutMs: num,
        dialog: { type: ["string", "object"] },
        id: str,
        saveSecret: object,
        saveResult: bool,
        fromEnv: object,
        newPassword: object,
        samePassword: bool
      }, ["do"])), flow: array(object),
      expectedOrigin: str,
      continueOnError: bool,
      snapshot: { type: ["boolean", "string"] },
      maxChars: num,
      capture: { type: ["boolean", "string", "object"] },
      record: bool,
      profile: objectSchema({ coverage: bool }),
      emulate: objectSchema({ cpuRate: { enum: [1, 2, 4, 6] }, network: objectSchema({ latencyMs: num, downBps: num, upBps: num }, [], { type: ['object', 'string'] }) }),
      browser: str
    }, ["tabId"]),
    readOnly: false,
  },
  browsen_network: {
    description: "capture{full:true,diagnostic:true}",
    inputSchema: objectSchema({ networkId: str, captureId: str, view: { const: 'waterfall' }, cursor: str, id: str, urlContains: str, offset: int, maxChars: num, har: { const: true }, browser: str }),
    readOnly: false,
  },
  browsen_space_close: {
    description: "Close space.",
    inputSchema: objectSchema({ space: str, browser: str }),
    readOnly: false,
  },
  browsen_tab_close: {
    description: "Close agent tab.",
    inputSchema: objectSchema({ tabId: int, browser: str }, ["tabId"]),
    readOnly: false,
  },
  browsen_act: {
    description: "One run step.",
    inputSchema: objectSchema({ tabId: int, step: object, expectedOrigin: str, snapshot: { type: ["boolean", "string"] }, maxChars: num, browser: str }, ["tabId", "step"]),
    readOnly: false,
  },
  browsen_batch_act: {
    description: "1–50 steps with results.",
    inputSchema: objectSchema({
      tabId: int,
      steps: array(object),
      expectedOrigin: str,
      continueOnError: bool,
      snapshot: { type: ["boolean", "string"] },
      maxChars: num,
      browser: str
    }, ["tabId", "steps"]),
    readOnly: false,
  },
  browsen_fetch_in_session: {
    description: "Same-origin cookie GET. No redirects. Text only.",
    inputSchema: objectSchema({ tabId: int, url: str, maxChars: num, browser: str }, ["tabId", "url"]),
    readOnly: false,
  },
  browsen_handover: {
    description: "Blocks writes. Send link to user, wait with handoverId (15 min max) or end.",
    inputSchema: objectSchema({
      tabId: int,
      reason: choices("sign_in", "confirmation", "browser_prompt", "manual_step"),
      message: str,
      ref: str,
      handoverId: str,
      timeoutMs: num,
      end: { const: true },
      browser: str
    }),
    readOnly: false,
  },
  browsen_download_watch: {
    description: "Wait for download.",
    inputSchema: objectSchema({ downloadId: int, urlContains: str, timeoutMs: num, browser: str }),
    readOnly: false,
  },
  browsen_upload_local: {
    description: "Attach BROWSEN_UPLOAD_DIR files. Drop by ref/find/at.",
    inputSchema: objectSchema({ tabId: int, ref: str, find: object, at: objectSchema({ x: num, y: num }, ["x", "y"]), files: array(str), drop: bool, browser: str }, ["tabId", "files"], { anyOf: [{ required: ["ref"] }, { required: ["find"] }, { required: ["at"] }] }),
    readOnly: false,
  },
  browsen_recipe_run: {
    description: "Record user demos; {{name}} params. dryRun then planId. Resume/report by jobId.",
    inputSchema: objectSchema({
      recipeId: str,
      values: object,
      space: str,
      snapshot: { type: ["boolean", "string"] },
      browser: str,
      record: choices("start", "stop"),
      tabId: int,
      description: str,
      action: choices("add", "list", "remove"),
      scheduleId: str,
      every: choices("once", "hourly", "daily", "weekdays", "weekly", "monthly", "cron"),
      at: str,
      weekday: int,
      date: str,
      day: int,
      cron: str,
      missed: choices("skip", "run"),
      notify: choices("always", "errors", "never"),
      items: array(object),
      onError: choices("stop", "skip"),
      jobId: str,
      resume: bool,
      recipe: objectSchema({ url: str, steps: array(objectSchema({ do: str }, ["do"])), expect: objectSchema({ text: str, urlContains: str }) }, ["url", "steps"]),
      from: objectSchema({
        snapshotId: str,
        rows: array(int),
        where: object
      }, ["snapshotId"]),
      dryRun: { const: true },
      probe: int,
      planId: str,
      paceMs: int,
      idempotent: bool,
      wait: int,
      report: { const: true },
      update: object
    }),
    readOnly: false,
  },
} satisfies Record<string, { description: string; inputSchema: Record<string, unknown>; readOnly: boolean }>;

export type ToolName = keyof typeof toolCatalog;

const COMPACT_DESCRIPTIONS: Partial<Record<ToolName, string>> = {
  browsen_tree: 'Redacted [eN].',
  browsen_screenshot: 'Masked.',
  browsen_webmcp: 'Untrusted.',
  browsen_storage: 'No cookies; restore asks.',
  browsen_collect: 'Rows/jobId.',
  browsen_open: 'Reuse tab.',
  browsen_run: '≤50 steps/flow; eval:no_ask; expectedOrigin.',
  browsen_network: 'Waterfall/cap.',
  browsen_fetch_in_session: 'Same-origin GET.',
  browsen_handover: 'User ≤15m.',
  browsen_upload_local: 'Files/drop.',
  browsen_recipe_run: 'Demo/plan/job.',
};

function compactSchema(name: string, schema: ReturnType<typeof objectSchema>, readOnly: boolean) {
  const required = 'required' in schema ? schema.required as string[] : [];
  if (name === 'browsen_network') {
    const props = { networkId: str, view: { const: 'waterfall' }, cursor: str };
    return objectSchema(props, required);
  }
  if (name === 'browsen_run') {
    return objectSchema({
      expectedOrigin: str,
      steps: array(object),
      flow: array(object),
      emulate: object,
      profile: objectSchema({ coverage: bool }),
    }, required);
  }
  const options = readOnly ? ['memory', 'audit', 'coverage'] : ['expectedOrigin', 'flow', 'steps'];
  const keys = options.filter(key => key in schema.properties && !required.includes(key));
  if (!keys.length) return { type: 'object', ...(required.length && { required }) };
  return objectSchema(Object.fromEntries(keys.map(key => [key, key === 'steps' || key === 'flow'
    ? array(object) : schema.properties[key]])), required);
}

export function listTools(mode: AuthorityMode, catalogMode: 'normal' | 'compact' = 'normal') {
  const isCompact = catalogMode === 'compact';
  return Object.entries(toolCatalog)
    .filter(([name, tool]) => mode === 'interactive' || tool.readOnly || name === 'browsen_network')
    .map(([name, tool]) => {
      if (mode === 'strict_read' && name === 'browsen_network')
        return [name, { description: 'Passive waterfall.', readOnly: true,
          inputSchema: objectSchema({ networkId: str, captureId: str, view: { const: 'waterfall' }, cursor: str }, ['view']) }] as const;
      if (mode === 'strict_read' && name === 'browsen_screenshot') {
        const { emulate, maskSensitive, ...properties } = tool.inputSchema.properties;
        return [name, { ...tool, inputSchema: objectSchema(properties, ['tabId']) }] as const;
      }
      if (mode === 'strict_read' && name === 'browsen_query') {
        const { export: exportFormat, ...properties } = tool.inputSchema.properties;
        return [name, { ...tool, inputSchema: objectSchema(properties, ['snapshotId']) }] as const;
      }
      return [name, tool] as const;
    })
    .map(([name, { description, inputSchema, readOnly }]) => {
      const desc = isCompact
        ? COMPACT_DESCRIPTIONS[name as ToolName]
        : ['browsen_spaces', 'browsen_accessibility', 'browsen_timings', 'browsen_page_cursor', 'browsen_reconcile_preview'].includes(name)
          ? undefined : description;
      return {
        name,
        ...(desc ? { description: desc } : {}),
        inputSchema: isCompact ? compactSchema(name, inputSchema, readOnly) : structuredClone(inputSchema),
        ...(!isCompact && readOnly ? { annotations: { readOnlyHint: true } } : {}),
      };
    });
}
