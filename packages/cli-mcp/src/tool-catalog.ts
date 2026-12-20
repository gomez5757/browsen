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
    description: "List tabs (id,title,url,active) in background.",
    inputSchema: objectSchema({ browser: choices("chrome", "brave", "edge", "opera", "vivaldi", "firefox") }),
    readOnly: true,
  },
  browsen_spaces: {
    description: "List agent tab groups (\"Browsen · <name>\") and their tabs.",
    inputSchema: objectSchema({ browser: str }),
    readOnly: true,
  },
  browsen_tree: {
    description: "Compact multi-frame accessibility tree, [eN] refs, secrets redacted; interactiveOnly/filter/scope/diff. For highlighted code use interactiveOnly and browsen_read.",
    inputSchema: objectSchema({ tabId: int, maxChars: num, interactiveOnly: bool, filter: str, scope: str, diff: bool, browser: str }, ["tabId"]),
    readOnly: true,
  },
  browsen_read: {
    description: "Read main article in background; scope by ref, includeLinks:false omits links. search returns matching lines from the whole page, including menus.",
    inputSchema: objectSchema({ tabId: int, maxChars: num, scope: str, search: str, includeLinks: bool, browser: str }, ["tabId"]),
    readOnly: true,
  },
  browsen_timings: {
    description: "Per-frame load timings/slowest requests; query strings stripped. vitals: Web Vitals (INP over listenMs); metrics: renderer counters; traceMs: long tasks.",
    inputSchema: objectSchema({ tabId: int, limit: num, vitals: bool, metrics: bool, traceMs: num, listenMs: num, browser: str }, ["tabId"]),
    readOnly: true,
  },
  browsen_accessibility: {
    description: "Audit alt/labels/names/lang/contrast/headings; redacted examples.",
    inputSchema: objectSchema({ tabId: int, limit: num, browser: str }, ["tabId"]),
    readOnly: true,
  },
  browsen_screenshot: {
    description: "Background screenshot; secrets masked by default. annotate: [eN] labels; maxWidth: default 800, 0=native. region{x,y,width,height}: zoom in viewport CSS pixels. Viewport point=(image pixel+offset)/scale.",
    inputSchema: objectSchema({
      tabId: int,
      format: choices("webp", "png", "jpeg"),
      quality: num,
      fullPage: bool,
      ref: str,
      find: object,
      maskSensitive: bool,
      region: objectSchema({ x: num, y: num, width: num, height: num }, ["x", "y", "width", "height"]),
      emulate: objectSchema({
        width: int,
        height: int,
        mobile: bool,
        colorScheme: choices("dark", "light"),
        reducedMotion: bool,
        network: choices("offline", "slow3g", "fast3g"),
        geolocation: objectSchema({ latitude: num, longitude: num, accuracy: num }, ["latitude", "longitude"])
      }),
      annotate: bool,
      maxWidth: num,
      browser: str
    }, ["tabId"]),
    readOnly: true,
  },
  browsen_diagnostics: {
    description: "Console errors/warnings, including earlier until reload; redacted failed/slow requests. requests:true: fetch/XHR. Console filters: search/sinceLastCall/allLevels (log/info/debug).",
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
      browser: str
    }, ["tabId"]),
    readOnly: true,
  },
  browsen_snapshot: {
    description: "Sanitized snapshot by tabId or origin-guarded target.",
    inputSchema: objectSchema({
      tabId: { type: "integer", minimum: 0 },
      target: objectSchema({
        document: objectSchema({ profileId: str, tabId: int, frameId: int, documentId: str, generation: int }, ["profileId", "tabId", "frameId", "documentId", "generation"]),
        origin: str
      }, ["document", "origin"]),
      browser: choices("chrome", "brave", "edge", "opera", "vivaldi", "firefox"),
      scope: str,
      tokenBudget: int
    }, [], { additionalProperties: false, anyOf: [{ required: ["tabId"] }, { required: ["target"] }] }),
    readOnly: true,
  },
  browsen_state_peek: {
    description: "List embedded state sources/paths (Next,Nuxt,Apollo,React Query,JSON-LD), or read scalar dot-paths.",
    inputSchema: objectSchema({ tabId: int, fields: array(str), sources: array(choices("next", "nuxt", "react_query", "apollo", "json_ld")), browser: str }, ["tabId"]),
    readOnly: true,
  },
  browsen_extract_table: {
    description: "List multi-frame tables/grids or extract ref/index to snapshotId; previewRows defaults to 1; csv_safe available.",
    inputSchema: objectSchema({ tabId: int, ref: str, index: int, maxRows: num, previewRows: num, format: choices("json", "csv_safe"), browser: str }, ["tabId"]),
    readOnly: true,
  },
  browsen_extract_fields: {
    description: "Validate up to 30 fields by visible label/tree ref. Return valid IDs; mask invalid ones. Secret labels: SENSITIVE_LABEL.",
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
    description: "Filter stored table/collection rows, project columns; JSONL/CSV export requires interactive mode.",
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
    description: "Next rows from browsen_query/browsen_extract_table cursor.",
    inputSchema: objectSchema({ cursor: str, limit: num, columns: array(str) }, ["cursor"]),
    readOnly: true,
  },
  browsen_reconcile_preview: {
    description: "Diff two table snapshots by keyFields/compareFields.",
    inputSchema: objectSchema({ left: str, right: str, keyFields: array(str), compareFields: array(str) }, ["left", "right", "keyFields", "compareFields"]),
    readOnly: true,
  },
  browsen_wait_settled: {
    description: "Read-only wait until ALL load/idle, text/gone, find, redacted urlContains conditions hold; optional snapshot.",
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
    description: "List/call page-published WebMCP tools. Text/results untrusted; calls without readOnlyHint follow permission level.",
    inputSchema: objectSchema({ tabId: int, action: choices("list", "call"), name: str, input: object, expectedOrigin: str, browser: str }, ["tabId", "action"]),
    readOnly: false,
  },
  browsen_storage: {
    description: "Cookies without values; redacted web storage. Save/list/restore/delete encrypted one-site sessions (7 days, id only). Restore always asks.",
    inputSchema: objectSchema({ tabId: int, action: choices("read", "save", "list", "restore", "delete"), id: str, browser: str }, ["action"]),
    readOnly: false,
  },
  browsen_collect: {
    description: "Scroll background list; store API JSON/DOM rows in daemon. Start with url/tabId; jobId waits/queries; into:c_ id appends to collection.",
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
      items: objectSchema({ path: str, key: str, fields: object }),
      until: objectSchema({ count: int, before: str, idle: int, minutes: int }),
      more: objectSchema({ name: str, role: choices("button", "link") }, ["name"]),
      fresh: bool,
      wait: num,
      previewRows: int,
      space: str,
      browser: str
    }),
    readOnly: false,
  },
  browsen_open: {
    description: "Open background URL in session agent space; reuse same-site space tab; same URL reloads; never touches user tabs. A query or a 32+ character path segment asks the user once per new site.",
    inputSchema: objectSchema({ url: str, space: str, browser: choices("chrome", "brave", "edge", "opera", "vivaldi", "firefox") }, ["url"]),
    readOnly: false,
  },
  browsen_run: {
    description: "Run up to 50 steps; default final diff tree (full unless an earlier browsen_tree had no filter, interactiveOnly or scope; snapshot:\"full\"|\"none\"|bool); a last step {do:\"tree\",interactiveOnly:true} replaces it with controls only (code-heavy pages). Target: ref or find{role?,name?,exact?,nth?,within?{link}}; click/hover/scroll/drag also accept at{x,y} viewport CSS pixels for canvas; drag:toAt. type{text,at?}: keys at focus; click:modifiers, clickCount:3; press:holdMs; mouse{action:down|up}: gestures; expectedOrigin: origin lock; dialog: alerts; force: DOM events. capture:true|urlSubstring: fetch/XHR, bodies redacted; capture:{full:true}: all requests for browsen_network. record:true: video file. emulate{width,height,mobile,colorScheme,reducedMotion,network,geolocation}: this call only. Secrets hidden: read/copy-button click saveSecret{name,envFile} writes .env; fill fromEnv{name,envFile}, newPassword{username} or samePassword:true.",
    inputSchema: objectSchema({
      tabId: int,
      steps: array(objectSchema({
        do: choices("tree", "click", "fill", "select", "choose", "check", "press", "type", "mouse", "read", "wait", "goto", "back", "forward", "reload", "scroll", "hover", "download", "drag", "pdf"),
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
        fromEnv: object,
        newPassword: object,
        samePassword: bool
      }, ["do"])),
      expectedOrigin: str,
      continueOnError: bool,
      snapshot: { type: ["boolean", "string"] },
      maxChars: num,
      capture: { anyOf: [bool, str, objectSchema({ full: { const: true }, urlContains: str }, ["full"])] },
      record: bool,
      emulate: objectSchema({
        width: int,
        height: int,
        mobile: bool,
        colorScheme: choices("dark", "light"),
        reducedMotion: bool,
        network: choices("offline", "slow3g", "fast3g"),
        geolocation: objectSchema({ latitude: num, longitude: num, accuracy: num }, ["latitude", "longitude"])
      }),
      browser: str
    }, ["tabId", "steps"]),
    readOnly: false,
  },
  browsen_network: {
    description: "Read capture:{full:true} by networkId: list with urlContains/offset, request id for response headers/body, har:true for HAR file path only. Redacted; no request headers/cookies.",
    inputSchema: objectSchema({ networkId: str, id: str, urlContains: str, offset: int, maxChars: num, har: { const: true }, browser: str }, ["networkId"]),
    readOnly: false,
  },
  browsen_space_close: {
    description: "Close all agent-space tabs; defaults to session space.",
    inputSchema: objectSchema({ space: str, browser: str }),
    readOnly: false,
  },
  browsen_tab_close: {
    description: "Close one agent-space tab.",
    inputSchema: objectSchema({ tabId: int, browser: str }, ["tabId"]),
    readOnly: false,
  },
  browsen_act: {
    description: "One browsen_run step; snapshot only when truthy.",
    inputSchema: objectSchema({ tabId: int, step: objectSchema({ do: str }, ["do"]), expectedOrigin: str, snapshot: { type: ["boolean", "string"] }, maxChars: num, browser: str }, ["tabId", "step"]),
    readOnly: false,
  },
  browsen_batch_act: {
    description: "Several browsen_run steps; per-step results; snapshot only when truthy.",
    inputSchema: objectSchema({
      tabId: int,
      steps: array(objectSchema({ do: str }, ["do"])),
      expectedOrigin: str,
      continueOnError: bool,
      snapshot: { type: ["boolean", "string"] },
      maxChars: num,
      browser: str
    }, ["tabId", "steps"]),
    readOnly: false,
  },
  browsen_fetch_in_session: {
    description: "Same-origin session-cookie GET; no redirects; text/HTML to text only.",
    inputSchema: objectSchema({ tabId: int, url: str, maxChars: num, browser: str }, ["tabId", "url"]),
    readOnly: false,
  },
  browsen_handover: {
    description: "Ask user for sign-in/2FA/captcha/manual step: notification + page card by ref; agent writes blocked meanwhile. \"waiting\" returns handoverId/link: send link to user, call again with handoverId (max 15 min). sign_in ends on leaving login pages. handoverId+end:true frees tab if already done.",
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
    description: "Wait for do:\"download\" by downloadId or urlContains.",
    inputSchema: objectSchema({ downloadId: int, urlContains: str, timeoutMs: num, browser: str }),
    readOnly: false,
  },
  browsen_upload_local: {
    description: "Attach BROWSEN_UPLOAD_DIR files (%USERPROFILE%\\Browsen\\subidas) to file input; drop:true targets zone via ref/find{name}/at{x,y}.",
    inputSchema: objectSchema({ tabId: int, ref: str, find: object, at: objectSchema({ x: num, y: num }, ["x", "y"]), files: array(str), drop: bool, browser: str }, ["tabId", "files"], { anyOf: [{ required: ["ref"] }, { required: ["find"] }, { required: ["at"] }] }),
    readOnly: false,
  },
  browsen_recipe_run: {
    description: "Run saved/inline recipes. Collection rows: recipe/recipeId + from + dryRun:true, then execute planId. Wait/resume/report by jobId. Also list/record/update/schedule recipes.",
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
        where: objectSchema({ field: str, equals: { type: ["string", "number"] }, contains: str, gt: num, lt: num, after: str, before: str }, ["field"])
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

export function listTools(mode: AuthorityMode) {
  return Object.entries(toolCatalog)
    .filter(([, tool]) => mode === 'interactive' || tool.readOnly)
    .map(([name, { description, inputSchema, readOnly }]) => ({
      name, description, inputSchema: structuredClone(inputSchema),
      ...(readOnly ? { annotations: { readOnlyHint: true } } : {}),
    }));
}
