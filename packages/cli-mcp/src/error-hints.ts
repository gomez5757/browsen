// One line per frequent error code telling an agent what to do next. Agents retried blindly on bare codes.
const HINTS: Record<string, string> = {
  INVALID_MODIFIERS: 'modifiers is a list of Shift, Control, Alt and Meta.',
  INVALID_MOUSE_ACTION: 'A mouse step takes action "down" or "up" and button left, right or middle, with ref, find or at.',
  INVALID_EMULATION: 'emulate takes width and height (200-4000), mobile, colorScheme dark or light, reducedMotion, network offline, slow3g or fast3g, and geolocation {latitude, longitude}.',
  NETWORK_NOT_FOUND: 'That networkId is unknown or expired (captures last 30 minutes, five at most). Run the steps again with capture:{full:true}.',
  REQUEST_NOT_FOUND: 'No request has that id in this capture. Call browsen_network with the networkId alone to list the ids.',
  POINT_OUTSIDE_VIEWPORT: 'That point is outside the visible page (width and height are given). Take a new browsen_screenshot and convert its pixels: viewport point = (image pixel + offset) / scale.',
  INVALID_POINT: 'at takes {x, y} as numbers from 0, in viewport CSS pixels.',
  REGION_OUTSIDE_VIEWPORT: 'The region lies outside the visible viewport, whose size comes in the error detail. Scroll the area into view first, then use viewport CSS pixels.',
  INVALID_DROP_TARGET: 'Give the file input as ref or find. With drop:true, the drop zone can also be find{name} with its visible text or at{x,y} in viewport CSS pixels from a screenshot.',
  WEBMCP_UNAVAILABLE: 'This page publishes no WebMCP tools, or this Chrome lacks WebMCP. Use browsen_tree and browsen_run instead.',
  WEBMCP_TOOL_NOT_FOUND: 'No WebMCP tool has that name now. Call browsen_webmcp with action:"list" and use an exact name.',
  WEBMCP_TOOL_CHANGED: 'The tool changed while waiting for approval. List the tools again before calling.',
  INVALID_WEBMCP_INPUT: 'input must be a JSON object that matches the tool inputSchema from action:"list".',
  WEBMCP_TIMEOUT: 'The site tool did not answer within 30 s and may have started. Check the page before calling again.',
  WEBMCP_FAILED: 'The site tool failed. Check the page state with browsen_tree before deciding to retry.',
  TRACE_START_FAILED: 'Chrome would not start a trace, often because another one is running. Retry without traceMs to get vitals and metrics.',
  TRACE_TIMEOUT: 'Chrome did not finish the trace in time. Retry with a shorter traceMs.',
  TRACE_TARGET_UNAVAILABLE: 'The page changed during the trace. Wait for it to settle and retry.',
  INVALID_TRACE_DURATION: 'traceMs goes from 500 to 10000.',
  SESSION_INVALID_ORIGIN: 'Sessions work on http or https pages. Open the site in the agent tab first.',
  SESSION_ORIGIN_MISMATCH: 'A session restores only on its own site. Open that origin (browsen_storage action:"list" shows it) in the agent tab, then restore.',
  SESSION_NOT_FOUND: 'No saved session has that id. Call browsen_storage with action:"list".',
  SESSION_EXPIRED: 'Saved sessions last 7 days. Sign in again and save a new one.',
  SESSION_TOO_LARGE: 'The site keeps more than 5 MB in cookies and storage, too much to save.',
  SESSION_LIMIT_REACHED: '50 sessions are saved. Delete old ones with action:"delete" first.',
  SESSION_INVALID_FILE: 'That saved session cannot be read. Delete it and save a new one.',
  SESSION_STORE_UNAVAILABLE: 'This bridge cannot keep sessions. Restart it with browsen daemon.',
  INVALID_SITE_HOST: 'Only the extension popup manages site grants.',
  INVALID_REGION: 'region takes x, y, width and height in viewport CSS pixels; it cannot go with ref, find or fullPage.',
  REF_UNKNOWN: 'That ref is not in this tab\'s current tree (refs belong to one tab and are never reused). Call browsen_tree on this tab and use a ref from it, or pass find instead of ref. ref and scope take [eN] refs, never CSS selectors.',
  REF_STALE: 'The page changed after that ref was read. Call browsen_tree again (or use find) and retry with the new ref.',
  STALE_REF: 'The page changed after that ref was read. Call browsen_tree again (or use find) and retry with the new ref.',
  TAB_NOT_AUTHORIZED: 'This tab is closed, or it is not in your agent space and was not shared with you. browsen_tabs lists the tabs you can use; browsen_open opens a page in your space.',
  TAB_NOT_FOUND: 'No tab has that id (it may have been closed). browsen_tabs lists the open ones.',
  TAB_CLOSED: 'The tab was closed while working. Open the page again with browsen_open.',
  TAB_ACTIVE: 'The user is looking at this tab, so Browsen leaves it open. Do not retry; it is not yours to close.',
  TAB_NOT_IN_AGENT_SPACE: 'Only tabs in your agent space can be closed; this one is the user\'s or no longer in your space. browsen_spaces lists your tabs.',
  FIND_NO_MATCH: 'Nothing on the page matches that find. Read browsen_tree and copy the exact visible name, drop role or exact, or wait for the element first (browsen_wait_settled with find). within.link is part of a link path (like /orders/42) and the element must share that link\'s article, li, tr or dialog.',
  ELEMENT_NOT_VISIBLE: 'That element has no box on screen: it is hidden or no longer on the page. Read browsen_tree again for a fresh ref, or capture the whole page.',
  DIALOG_OPEN: 'A page dialog (alert, confirm or prompt) is blocking the tab; dialogMessage shows its text. Retry the step with dialog: "accept", "dismiss" or {action, promptText}.',
  NOT_MULTIPLE: 'That file input takes one file. Pass a single file, or find an input with multiple.',
  DOWNLOAD_NOT_AUTHORIZED: 'That download was not started by do:"download" on this site, so it is not watched (privacy). Start it with a do:"download" step and pass the downloadId it returns.',
  FIND_AMBIGUOUS: 'Several elements match. Add role, exact:true, nth, or within to pick one.',
  NOT_CLICKABLE: 'Another element covers the target (see coveredBy). Close or accept that overlay first, or scroll it into view; force:true only if the cover is harmless.',
  NOT_VISIBLE: 'The element is hidden or has no size. Open the menu or section that shows it, scroll, or read browsen_tree for a visible equivalent.',
  WAIT_TIMEOUT: 'The condition did not happen in time. Check browsen_tree for what the page shows, then raise timeoutMs or wait for another condition.',
  RUN_DEADLINE: 'The call ran out of time. Split the work into shorter calls or lower timeoutMs on slow steps.',
  CANCELLED: 'The work was stopped before it finished (the user or Browsen cancelled it, or the tab changed). Read the tab with browsen_tree before retrying a write.',
  ORIGIN_CHANGED: 'The page or the target frame is not on expectedOrigin; see expected and found. If it navigated, check the page before going on. Elements inside an iframe of another site never pass expectedOrigin, on purpose: leave expectedOrigin out for those steps.',
  GOTO_OTHER_ORIGIN: 'That navigation would leave expectedOrigin. Leave expectedOrigin out or pass the destination origin.',
  MISSING_WAIT_CONDITION: 'Say what to wait for: text, gone, find, urlContains, load:true, idle:true or ms.',
  MISSING_TAB_ID: 'Pass tabId (browsen_tabs or browsen_open return it).',
  INVALID_URL: 'Use a full http(s) address, for example https://example.com/page.',
  DOWNLOAD_NOT_STARTED: 'The click did not start a download. Check that the target is the download link or button, and raise timeoutMs for a slow server.',
  DOWNLOAD_NOT_FOUND: 'No matching download was seen. Only downloads started by do:"download" can be watched, so the user\'s own downloads stay private: start it with do:"download" in browsen_run, or widen urlContains. Pass downloadId or urlContains; a finished download is looked up by downloadId.',
  UPLOAD_FILE_UNAVAILABLE: 'The file is not in the Browsen uploads folder. Put it there (BROWSEN_UPLOAD_DIR, by default ~/Browsen/subidas) and pass its name relative to that folder.',
  UPLOAD_INVALID_PATH: 'Pass a file name relative to the Browsen uploads folder, without .. or an absolute path.',
  NOT_FILE_INPUT: 'That ref is not an <input type="file">. browsen_tree lists file inputs, hidden ones as "file input (hidden)"; pass that ref. For a drop zone without a file input, add drop:true.',
  APPROVAL_TIMEOUT: 'The user did not answer the approval prompt in time. Ask the user before retrying.',
  APPROVAL_DENIED: 'The user refused this action. Do not retry it.',
  HANDOVER_IN_PROGRESS: 'The user is working in this tab, or an approval card in it waits for an answer. Wait until browsen_handover or that approval ends before acting; reads of the tab wait for it too.',
  SNAPSHOT_UNKNOWN: 'That snapshotId is unknown or expired (tables expire after 15 min and collections after 2 h without use). Extract the table or run browsen_collect again and use the new ID.',
  CURSOR_UNKNOWN: 'That cursor is unknown, used up or expired. Run browsen_query or browsen_extract_table again for a new cursor.',
  ORIGIN_MISMATCH: 'browsen_fetch_in_session only reads the same origin as the tab. Open a tab on that site with browsen_open and pass its id.',
  NEW_PASSWORD_NOT_SAVED: 'Nothing was typed: the new password could not be stored first. It needs the Browsen vault set up and an https site (or http://localhost); ask the user to set up the vault.',
  RECIPE_NOT_FOUND: 'No saved recipe has that recipeId. Call browsen_recipe_run without arguments to list saved recipes, or pass an inline recipe.',
  FILL_MISMATCH: 'The field kept a different value than the one sent: the page rewrote or rejected it. Read the field again to see what it holds; for date, time and color fields use the browser format (2026-03-05, 10:45, #aabbcc).',
  NOT_EDITABLE: 'The field is disabled or read-only, so nothing was entered. Look in the tree for the step that unlocks it (a checkbox, an Edit button) or ask the user.',
  NOT_FILLABLE: 'fill only types into text fields and dropdowns. Use click for checkboxes, radios and buttons, and browsen_upload_local for file inputs.',
  ELEMENT_DISABLED: 'The control is disabled, so the browser ignores clicks on it. Complete the fields or steps that enable it, read the tree again, and retry.',
  RECORDING_ACTIVE: 'This tab is recording a recipe for the user, so agent steps are refused there. Use another tab, or end the recording with browsen_recipe_run record:"stop" and the tabId.',
  RECORDING_EMPTY: 'Nothing was recorded, so no recipe was saved. After record:"start", the task has to be done once in that tab while it shows Grabando; then call record:"stop". For steps you already know, pass them as an inline recipe.',
  RECIPE_ITEMS_NEED_RECIPE_ID:'items replay a saved recipe: pass recipeId (save one by recording it), run the inline recipe once per call with values, or use from with a collection and dryRun.',
  TABLE_NOT_FOUND: 'There is no table there. browsen_tree shows the page; pass another index or a ref inside the table.',
  SCREENSHOT_MASK_FAILED: 'Browsen could not hide private data on this page, so it did not take the capture. Retry once; to read text use browsen_read or browsen_tree.',
  INVALID_SECRET_TARGET: 'Nothing ran. saveSecret and fromEnv take { name, envFile }: name in CAPITALS_WITH_UNDERSCORES, envFile an absolute Windows path to a file named .env or .env.* in an existing folder inside the user home folder, outside AppData, node_modules and .git. saveSecret goes on a read or click step, fromEnv on a fill step without value, and one step uses only one of them.',
  ENV_NOT_IGNORED: 'Nothing ran: that .env file is inside a git repository and git does not ignore it, so the key could be committed. Ask the user to add it to .gitignore, or pick a .env outside the repository.',
  SECRET_NOT_COPIED: 'The click did not copy anything within 3 seconds. Aim at the copy button next to the key, or use a read step with saveSecret on the element that shows the key.',
  SECRET_NOT_FOUND: 'That name is missing or empty in the .env file. Check the name and the envFile path, or save the key first with saveSecret.',
  SECRET_EMPTY: 'The value read was empty or had line breaks, so nothing was saved. Point the step at the element that holds only the key.',
  SECRET_SAVE_FAILED: 'The key was read but the .env file could not be written (locked, read-only or a folder). Ask the user to check the file and retry.',
  INVALID_NEW_PASSWORD: 'Nothing ran. newPassword takes { username, length?, symbols? }: a username, a whole length from 12 to 64 and symbols true or false. Use it once per run, on a fill step.',
  NO_NEW_PASSWORD: 'There is no generated password to repeat on this tab (they last 10 minutes). Fill the first password field with newPassword before the samePassword step.',
  PDF_PAGE_NOT_LOADED: 'The tab shows a browser error page, not a loaded site, so no PDF was saved. Open the address again, check it loads with browsen_tree, then retry.',
  PDF_UNSUPPORTED: 'This browser cannot print this tab to PDF. Read the content with browsen_read instead.',
  PDF_TOO_LARGE: 'The PDF is over the size limit. Save a shorter page, or read the content with browsen_read.',
  SCREENSHOT_TOO_LARGE: 'The capture is too big even after lowering quality. Pass maxWidth, or capture one element with ref.',
  OPTION_NOT_FOUND: 'No option has that text; options lists the ones there are. Retry with one of them.',
  OPTION_AMBIGUOUS: 'Several options contain that text; options lists them. Pass the full text of one.',
  TAB_PRIVATE_BATCH: 'That tab shows a private row of a running or stopped batch, so it cannot be read or driven. Open another tab with browsen_open; Browsen closes the batch tab when the batch finishes, or close it with browsen_tab_close.',
  OPTION_NEEDS_CLICK: 'Nothing was chosen: that option opens an app authorization (OAuth) page. If the user wants it, open the list and click the option listed in options with do:"click", so the user can approve it.',
  FOCUS_IN_FRAME: 'Nothing was pressed: the focus is inside a frame from another origin, where Browsen cannot see the control the key would act on. Get the control\'s ref from browsen_tree and pass it as ref.',
  TYPE_SPLIT_AT_TAB: 'Nothing was typed: a Tab moves the focus, and a space or line break after it would press whatever gets the focus. Type each field in its own step or use fill, and press keys after a Tab as separate steps with ref.',
  OPTION_NEEDS_FULL_NAME: 'Nothing was chosen: that option deletes, shares or grants access, so the user must approve its exact text. Pass the full text listed in options.',
  NOT_A_SELECT: 'That element is not a <select>. Click the control to open its list, then click the option.',
  NOT_FOCUSABLE: 'The element cannot take keyboard focus, so nothing was typed. Target the text field itself (read browsen_tree), or click it first.',
  UNSUPPORTED_KEY: 'Unknown key. Use a single character or a key name such as Enter, Tab, Escape, ArrowDown or Backspace, with modifiers like Control+A.',
  UNSUPPORTED_STEP: 'Unknown do value. browsen_run lists the step kinds it accepts.',
  MISSING_TARGET: 'A drag needs a destination: pass toRef or toFind.',
  MORE_CONTROL_DELICATE: 'The "more" control looks like it changes something (or leaves the site), so Browsen did not press it. Pass the exact name of a harmless "load more" button, or leave more out.',
  NEEDS_SIGN_IN: 'The page asks to sign in. Ask the user to sign in in that tab (browsen_handover), then retry.',
  REF_LIMIT: 'This tab has handed out too many refs. Reload the page or go to it again (that resets refs), then read browsen_tree once.',
  TAB_HELD: 'This tab is held by a handover or a recipe recording. Wait until it ends, or use another tab.',
  PANIC_ACTIVE: 'The user pressed Parar ya, so Browsen stopped all agent work. Wait until the user clicks Reanudar; do not retry before.',
  DRY_RUN_REQUIRED: 'A batch from a collection needs a dry run first: call with dryRun:true, check the plan, then run it with the planId it returns.',
  RATE_LIMIT: 'The site answered Too Many Requests. Wait for rateLimit.retryAfter seconds (or until rateLimit.reset) before the next write; do not retry at once.',
  HTTP_5XX: 'The site answered with a server error after the step, so the action may or may not have happened. Read the page before retrying a write.',
  ACTION_NOT_ALLOWED: 'Browsen refused this and changed nothing: this connection is read-only, or the user set this site to read only. Do not retry; ask the user if it is needed.',
  PAGE_SCRIPT_MISSING: 'The Browsen extension is missing one of its own files, so this tool could not run. Ask the user to reload or reinstall the extension; other tools still work.',
  PERMISSION_RULES_MISSING: 'The Browsen extension could not load its packaged permission rules, so actions are blocked for safety. Ask the user to reload or reinstall the extension.',
  NO_EXTENSION_CONNECTED: 'No browser with the Browsen extension is connected. Ask the user to open Chrome or Brave with Browsen enabled, then retry. Nothing was done.',
  PROFILE_NOT_CONNECTED: 'No connected browser has that profile name (BROWSEN_PROFILE). Ask the user to open that profile with Browsen, or to type the same name under "Name of this profile" in the Browsen popup. browsen status lists connected profiles. Nothing was done.',
  INVALID_SCHEDULE: 'Fix the field named above. every takes once (with date), hourly, daily, weekdays, weekly (with weekday 1-7), monthly (with day 1-31) or cron (with cron instead of at); the others need at as HH:MM in local time. Nothing was saved.',
  SCHEDULE_IN_PAST: 'That date and time have already passed. Pass a future date or at. Nothing was saved.',
  SCHEDULE_NEVER_DUE: 'That cron expression matches no date in the next four years, such as 31 February. Check the day and month fields. Nothing was saved.',
  BROWSER_NOT_CONNECTED: 'That browser has no Browsen extension connected. Leave browser out to use the default one, or ask the user to open it. Nothing was done.',
};

/** Leading error code of a message such as "UPLOAD_FILE_UNAVAILABLE: a.txt" or "BROWSER_NOT_CONNECTED:edge". */
export function errorCode(message: string): string | undefined {
  return /^[A-Z][A-Z0-9_]{2,60}(?=$|[:.\s])/.exec(message)?.[0];
}

/** Tools that accept find (directly or in steps); the others never get told to use it. */
export const FIND_TOOLS = new Set(['browsen_run', 'browsen_act', 'browsen_batch_act', 'browsen_screenshot', 'browsen_wait_settled', 'browsen_upload_local']);

export function errorHint(code: string | undefined, tool?: string): string | undefined {
  const hint = code ? HINTS[code] : undefined;
  // Found by the tester on 2026-12-17: browsen_upload_local was told to pass find, then refused it.
  return hint && tool && !FIND_TOOLS.has(tool) ? hint.replace(', or pass find instead of ref', '').replace(' (or use find)', '') : hint;
}

/** For a failed result object, the hint for its first error code (top level or first failed step). */
export function resultHint(result: unknown, tool?: string): string | undefined {
  if (result === null || typeof result !== 'object') return undefined;
  const record = result as { error?: unknown; results?: unknown };
  const failedStep = Array.isArray(record.results)
    ? record.results.find(step => step && typeof step === 'object' && (step as { ok?: unknown }).ok === false) as { error?: unknown } | undefined
    : undefined;
  const error = typeof record.error === 'string' ? record.error : failedStep?.error;
  return typeof error === 'string' ? errorHint(errorCode(error), tool) : undefined;
}
