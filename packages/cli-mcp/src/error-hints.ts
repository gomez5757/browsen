// One line per frequent error code telling an agent what to do next. Agents retried blindly on bare codes.
const HINTS: Record<string, string> = {
  EVAL_REQUIRES_NO_ASK: 'Eval requires no_ask on an agent-owned tab. Use ordinary steps instead. Do not retry or change permissions.',
  RESULT_SAVE_FAILED: 'The large eval result could not be saved to ~/.browsen/results securely (symlink or permission check failed). Check folder permissions or return a smaller value.',
  HOST_MISSING: 'Instala o registra el host nativo de Browsen para tu usuario y repite browsen doctor. El comando setup solo configura la extensión y el cliente.',
  EXTENSION_NOT_LOADED: 'Abre el navegador elegido y activa o recarga la extensión Browsen.',
  ID_MISMATCH: 'Comprueba el ID en el gestor de extensiones y registra el host con ese ID exacto.',
  PAIRING_REQUIRED: 'Comprueba el perfil y completa el emparejamiento desde la extensión Browsen.',
  DAEMON_DOWN: 'Inicia browsen daemon y vuelve a ejecutar browsen doctor.',
  POLICY_BLOCKED: 'Consulta al administrador sobre la política de extensiones y mensajería nativa.',
  VERSION_INCOMPATIBLE: 'Usa Node 22 o posterior y versiones compatibles de CLI, host, puente y extensión.',
  INVALID_MODIFIERS: 'modifiers is a list of Shift, Control, Alt and Meta.',
  INVALID_MOUSE_ACTION: 'A mouse step takes action "down" or "up" and button left, right or middle, with ref, find or at.',
  INVALID_EMULATION: 'emulate takes width and height (200-4000), mobile, colorScheme dark or light, reducedMotion, network offline, slow3g or fast3g, and geolocation {latitude, longitude}.',
  NETWORK_NOT_FOUND: 'That networkId is unknown or gone (captures last 30 minutes, five at most, and end with their tab). Run the steps again with capture:{full:true}.',
  REQUEST_NOT_FOUND: 'No request has that id in this capture. Call browsen_network with the networkId alone to list the ids.',
  POINT_OUTSIDE_VIEWPORT: 'That point is outside the visible page (width and height are given). Take a new browsen_screenshot and convert its pixels: viewport point = (image pixel + offset) / scale.',
  INVALID_POINT: 'at takes {x, y} as numbers from 0, in viewport CSS pixels.',
  REGION_OUTSIDE_VIEWPORT: 'The region lies outside the visible viewport, whose size comes in the error detail. Scroll the area into view first, then use viewport CSS pixels.',
  INVALID_DROP_TARGET: 'Nothing was dropped: that place takes no files, or no target was given. Give the file input as ref or find. With drop:true, the drop zone can also be find{name} with its visible text or at{x,y} in viewport CSS pixels from a screenshot.',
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
  PAGE_TOO_LARGE: 'This page has too many elements to read whole. Use browsen_read with search, browsen_extract_table, or an exact name and role in find.',
  DOCUMENT_CHANGED: 'The page changed while the call ran, so what it did may have worked but its result is lost. Read the page before repeating anything.',
  STALE_REF: 'The page changed after that ref was read. Call browsen_tree again (or use find) and retry with the new ref.',
  TAB_NOT_AUTHORIZED: 'This tab is closed, the user took it by opening it or by changing the permission level in the Browsen menu, or it is not in your agent space and was not shared with you. browsen_tabs lists the tabs you can use; browsen_open opens a page in your space.',
  TAB_NOT_FOUND: 'No tab has that id (it may have been closed). browsen_tabs lists the open ones.',
  RECIPE_PARAM_UNKNOWN: 'Nothing ran. Send only the values the recipe takes, or change its steps with update so that they use {{name}}.',
  FIELD_REQUIRED: 'equals, contains, gt, lt, after and before need field with the name of a column. The columns are in the reply that gave you the snapshotId.',
  NUMBER_AMBIGUOUS: 'A number such as 12.345 can mean thousands or decimals. Declare that recipe parameter as text to write it exactly as collected, or leave those rows out.',
  TAB_CLOSED: 'The tab closed while working. A login or confirmation window often closes itself once the click worked: check the page that opened it before repeating anything.',
  TAB_ACTIVE: 'The user is looking at this tab, so Browsen leaves it open. Do not retry; it is not yours to close.',
  TAB_NOT_IN_AGENT_SPACE: 'Only tabs in your agent space can be closed; this one is the user\'s or no longer in your space. browsen_spaces lists your tabs.',
  FIND_NO_MATCH: 'Nothing on the page matches that find. Read browsen_tree and copy the exact visible name, drop role or exact, or wait for the element first (browsen_wait_settled with find). within.link is part of a link path (like /orders/42) and the element must share that link\'s article, li, tr or dialog.',
  ELEMENT_NOT_VISIBLE: 'That element has no box on screen: it is hidden or no longer on the page. Read browsen_tree again for a fresh ref, or capture the whole page.',
  DIALOG_OPEN: 'If dialogType is beforeunload in a tab the user shared, the page holds text that is not saved, so it did not move: do not retry nor accept, open the address in your own tab with browsen_open or ask the user. Otherwise the step made the page open an alert, confirm or prompt; dialogMessage shows its text. Browsen already dismissed it and the page went on, so read the page first: the action may have happened. Only if it did not, repeat the step with dialog: "accept", "dismiss" or {action, promptText}.',
  NOT_MULTIPLE: 'That file input takes one file. Pass a single file, or find an input with multiple.',
  DOWNLOAD_NOT_AUTHORIZED: 'That download was not started by do:"download" on this site, so it is not watched (privacy). Start it with a do:"download" step and pass the downloadId it returns.',
  FIND_AMBIGUOUS: 'Several elements match. Add role, exact:true, nth, or within to pick one.',
  FORM_INVALID: 'The button was pressed but the browser did not send the form: the listed fields are empty or wrong. Fill them and press it again.',
  NOT_CLICKABLE: 'Another element covers the target (see coveredBy). Close or accept that overlay first, or scroll it into view; force:true only if the cover is harmless.',
  NOT_VISIBLE: 'The element is hidden or has no size. Open the menu or section that shows it, scroll, or read browsen_tree for a visible equivalent.',
  WAIT_TIMEOUT: 'The condition did not happen in time. Check browsen_tree for what the page shows, then wait again or for another condition. Each wait lasts timeoutMs, 10 s by default and 30 s at most.',
  RUN_DEADLINE: 'The call ran out of time. Split the work into shorter calls. An eval step stops at 5 s unless you raise its timeoutMs, up to 30000. If even a plain read times out, the page is hung or shows a dialog that opened after your last call: close your own tab with browsen_tab_close and open it again. In a tab the user shared, ask the user to answer that dialog instead.',
  TAB_LOAD_TIMEOUT: 'The site did not answer within 15 seconds, so the tab was not kept. The site may be slow or down: try again once, or tell the user.',
  NAVIGATION_FAILED: 'The page did not load: the address does not exist or the site refused the connection. Check the URL.',
  SHARED_TAB_SITE: 'The user shared this tab for its current site only, so the move to another site was stopped and the page stays as it was. A form may have been sent before the site redirected, so check its result before sending it again. Open the other site in your own space with browsen_open.',
  VALUE_NOT_ACCEPTED: 'The field cannot hold this value: it is longer than its maxlength, or not a valid date or time. The field was left as it was. Shorten a text. For dates and times use YYYY-MM-DD, HH:MM, YYYY-MM-DDTHH:MM, YYYY-MM or YYYY-Www.',
  CANCELLED: 'The work was stopped before it finished (the user or Browsen cancelled it, or the tab changed). Read the tab with browsen_tree before retrying a write.',
  ORIGIN_CHANGED: 'The page or the target frame is not on expectedOrigin; see expected and found. If it navigated, check the page before going on. Elements inside an iframe of another site never pass expectedOrigin, on purpose: leave expectedOrigin out for those steps.',
  GOTO_OTHER_ORIGIN: 'That navigation would leave expectedOrigin. Leave expectedOrigin out or pass the destination origin.',
  MISSING_WAIT_CONDITION: 'Say what to wait for: text, gone, find, urlContains, load:true, idle:true or ms.',
  MISSING_TAB_ID: 'Pass tabId (browsen_tabs or browsen_open return it).',
  INVALID_URL: 'Use a full http(s) address, for example https://example.com/page.',
  DOWNLOAD_NOT_STARTED: 'The click did not start the download you asked for. If ignored lists files, they did download but their names do not match nameContains or urlContains: correct it and do not click again without checking. Otherwise check that the target is the download link or button, and raise timeoutMs for a slow server.',
  DOWNLOAD_NOT_FOUND: 'No matching download was seen. Only downloads started by do:"download" can be watched, so the user\'s own downloads stay private: start it with do:"download" in browsen_run, or widen urlContains. Pass downloadId or urlContains; a finished download is looked up by downloadId.',
  UPLOAD_FILE_UNAVAILABLE: 'The file is not in the Browsen uploads folder. Put it there (BROWSEN_UPLOAD_DIR, by default ~/Browsen/subidas) and pass its name relative to that folder.',
  UPLOAD_INVALID_PATH: 'Pass a file name relative to the Browsen uploads folder, without .. or an absolute path.',
  NOT_FILE_INPUT: 'That ref is not an <input type="file">. browsen_tree lists file inputs, hidden ones as "file input (hidden)"; pass that ref. For a drop zone without a file input, add drop:true.',
  APPROVAL_TIMEOUT: 'The user did not answer the approval prompt in time. Ask the user before retrying.',
  APPROVAL_DENIED: 'The user refused this action. Do not retry it.',
  HANDOVER_ACTIVE: 'This tab already has a handover open. Call browsen_handover with the handoverId you got before to keep waiting, or with end:true to close it.',
  HANDOVER_IN_PROGRESS: 'The user is working in this tab, or an approval card in it waits for an answer. Wait until browsen_handover or that approval ends before acting; reads of the tab wait for it too.',
  SNAPSHOT_UNKNOWN: 'That snapshotId is unknown or expired (tables expire after 15 min and collections after 2 h without use, and both are lost when the session restarts). Extract the table or run browsen_collect again and use the new ID.',
  CURSOR_UNKNOWN: 'That cursor is unknown, used up or expired. Run browsen_query or browsen_extract_table again for a new cursor.',
  ORIGIN_MISMATCH: 'browsen_fetch_in_session only reads the same origin as the tab. Open a tab on that site with browsen_open and pass its id.',
  NEW_PASSWORD_NOT_SAVED: 'Nothing was typed: the new password could not be stored first. It needs the Browsen vault set up and an https site (or http://localhost); ask the user to run "browsen auth providers", which says what is missing.',
  RECIPE_NOT_FOUND: 'No saved recipe has that recipeId. Call browsen_recipe_run without arguments to list saved recipes, or pass an inline recipe.',
  RECIPE_PARAM_MISSING: 'One or more recipe parameters are missing (see missing and availableColumns). Pass them in values, or map columns from the source snapshot.',
  FILL_MISMATCH: 'The field kept a different value than the one sent: the page rewrote or rejected it. Read the field again to see what it holds; for number, date, time and color fields use the browser format (1200.5, 2026-03-05, 10:45, #aabbcc). In a number field 1.200 is refused because it can mean 1200 or 1.2: send 1200 or 1.2.',
  NOT_EDITABLE: 'The field is disabled or read-only, so nothing was entered. Look in the tree for the step that unlocks it (a checkbox, an Edit button) or ask the user.',
  NOT_FILLABLE: 'fill only types into text fields and dropdowns. Use click for checkboxes, radios and buttons, and browsen_upload_local for file inputs.',
  ELEMENT_DISABLED: 'The control is disabled, so the browser ignores clicks on it. Complete the fields or steps that enable it, read the tree again, and retry.',
  RECORDING_ACTIVE: 'This tab is recording a recipe for the user, so agent steps are refused there. Use another tab, or end the recording with browsen_recipe_run record:"stop" and the tabId.',
  RECIPE_EXISTS: 'A recipe with that recipeId is already saved, and it was not touched. Use another recipeId. If the user has just done the task, the recording is not lost: call record:"stop" again with a new recipeId.',
  RECORDING_EMPTY: 'Nothing was recorded. A video (record: true) leaves out pages with frames, canvas or video, because what they show cannot be hidden: use browsen_screenshot there.',
  RECIPE_EMPTY: 'No step was recorded. After record:"start" the task has to be done once in that tab while it shows Grabando; then call record:"stop". For steps you already know, pass them as an inline recipe.',
  RECIPE_ITEMS_NEED_RECIPE_ID:'items replay a saved recipe: pass recipeId (save one by recording it), run the inline recipe once per call with values, or use from with a collection and dryRun.',
  TABLE_NOT_FOUND: 'There is no table there. browsen_tree shows the page; pass another index or a ref inside the table.',
  SCREENSHOT_MASK_FAILED: 'Browsen could not hide private data on this page, so it did not take the capture. Retry once; to read text use browsen_read or browsen_tree.',
  INVALID_SECRET_TARGET: 'Nothing ran. saveSecret and fromEnv take { name, envFile }: name in CAPITALS_WITH_UNDERSCORES, envFile an absolute path to a file named .env or .env.* in an existing folder inside the user home folder, outside AppData, node_modules and .git. saveSecret goes on a read or click step, fromEnv on a fill step without value, and one step uses only one of them.',
  ENV_NOT_IGNORED: 'Nothing ran: that .env file is inside a git repository and git does not ignore it, so the key could be committed. Ask the user to add it to .gitignore, or pick a .env outside the repository.',
  SECRET_NOT_COPIED: 'The click did not copy anything within 3 seconds. Aim at the copy button next to the key, or use a read step with saveSecret on the element that shows the key.',
  SECRET_NOT_FOUND: 'That name is missing or empty in the .env file. Check the name and the envFile path, or save the key first with saveSecret. A key saved in this same call is not there yet: nothing ran, so send saveSecret alone and then fromEnv in another call.',
  SECRET_EMPTY: 'The value read was empty or had line breaks, so nothing was saved. Point the step at the element that holds only the key.',
  SECRET_SAVE_FAILED: 'The key was read but the .env file could not be written (locked, read-only or a folder). Ask the user to check the file and retry.',
  INVALID_NEW_PASSWORD: 'Nothing ran. newPassword takes { username, length?, symbols? }: a username, a whole length from 12 to 64 and symbols true or false. Use it once per run, on a fill step.',
  NO_NEW_PASSWORD: 'There is no generated password to repeat on this tab (they last 10 minutes). Fill the first password field with newPassword before the samePassword step.',
  PDF_PAGE_NOT_LOADED: 'The tab shows a browser error page, not a loaded site, so no PDF was saved. Open the address again, check it loads with browsen_tree, then retry.',
  PDF_UNSUPPORTED: 'This browser cannot print this tab to PDF. Read the content with browsen_read instead.',
  PDF_TOO_LARGE: 'The PDF is over the size limit. Save a shorter page, or read the content with browsen_read.',
  SCREENSHOT_TOO_LARGE: 'The capture is too big even after lowering quality. Capture one element with ref, or the part you need with region.',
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
  INVALID_REASON: 'reason takes sign_in, confirmation, browser_prompt or manual_step. Nothing was shown to the user.',
  HANDOVER_UNKNOWN: 'That handoverId is unknown or already ended. Start a new browsen_handover with a reason.',
  SITE_POLICY_UNREADABLE: 'The file with the rules of the user about sites is damaged, so every site stays closed. Ask the user to check it with: browsen sites list',
  SCHEDULE_INTERRUPTED: 'Browsen stopped in the middle of the scheduled task, so its last step may or may not have reached the site. Check there before running it again.',
  SCHEDULE_MISSED: 'The scheduled task did not run because Browsen was not running at its time. Tell the user, and run it now only if they want it.',
  RECIPE_JOB_STORAGE_FAILED: 'The file of this batch, in the recipes folder of Browsen, is damaged or cannot be read or written. Some elements may already be done: check them on the site before you start a new batch with the rest.',
  SCHEDULE_STORAGE_FAILED: 'The file with the scheduled tasks (.schedules.json, in the recipes folder of Browsen) cannot be read or written. Nothing was changed. Tell the user: no scheduled task runs until it is repaired.',
  SITE_BLOCKED: 'The user blocked this site for agents. Do not retry or look for another way in; ask the user if it is needed.',
  FIELD_UNKNOWN: 'No column has that name. Use the exact column names returned with the table or collection. To reconcile columns with other names write "left=right"; a single key can also be "left~right", which looks for the left value inside the text on the right.',
  NO_HISTORY: 'The tab has no page to go to in that direction. Use a goto step with the address.',
  APPROVAL_TARGET_CHANGED: 'The page changed or was still loading just before the step, so nothing was done. After a step that opens another page, wait for its new address with urlContains. Read browsen_tree and repeat the step with a fresh ref.',
  PAGE_CHANGED: 'The page was replaced by another one during the step, which may have happened or not. Read browsen_tree before repeating it.',
  TAB_DISCONNECTED: 'Browsen lost control of the tab, because the user pressed Cancel on the debugging bar of the browser, or developer tools or another extension took it. If it happens again, ask the user before going on. The last step may have happened: read browsen_tree before repeating a write.',
  DIALOG_NEEDS_APPROVAL: 'The page asked to confirm something permanent or sensitive (see dialogMessage), so Browsen cancelled that dialog. Ask the user, and let them confirm it with browsen_handover. Do not retry by yourself.',
  DOWNLOAD_INTERRUPTED: 'The download started but did not finish; download shows its state. Retry it once, or raise timeoutMs for a slow file.',
  DOWNLOAD_NEEDS_USER: 'The browser is waiting for the user, so do not start this download again. With no filename in download, it is set to ask where to save each file and its window is open: ask the user to answer it, or to turn that setting off in the browser\'s download settings. With danger, the browser wants them to keep or discard the file.',
  DOWNLOAD_NOT_FINISHED: 'The download is still running; download shows its id. Wait for it with browsen_download_watch and that downloadId. If bytes no longer grow, Chrome holds it until the user accepts it, as it does on sites without https: ask them to open Chrome\'s downloads and keep the file. Do not click again.',
  NOT_CHECKABLE: 'That element is not a checkbox, radio or switch, so nothing was pressed. Read browsen_tree and use click for other controls.',
  BRIDGE_DISCONNECTED: 'An action in progress may have happened. Old tabIds no longer work: open the page again with browsen_open and check its state before repeating a write.',
  REF_LIMIT: 'This tab has handed out too many refs. Reload the page or go to it again (that resets refs), then read browsen_tree once.',
  TAB_HELD: 'This tab is held by a handover or a recipe recording. Wait until it ends, or use another tab.',
  PANIC_ACTIVE: 'The user pressed Parar ya, so Browsen stopped all agent work. Wait until the user clicks Reanudar; do not retry before. If a browser name follows the code, the user still has to click Reanudar in that browser: tell them which one.',
  DRY_RUN_REQUIRED: 'A batch from a collection needs a dry run first: call with dryRun:true, check the plan, then run it with the planId it returns.',
  RATE_LIMIT: 'The site answered Too Many Requests. Wait for rateLimit.retryAfter seconds (or until rateLimit.reset) before the next write; do not retry at once.',
  HTTP_5XX: 'The site answered with a server error after the step, so the action may or may not have happened. Read the page before retrying a write.',
  ACTION_NOT_ALLOWED: 'Browsen refused this and changed nothing: this connection is read-only, or the user chose "read only" under Permissions in the Browsen menu. Do not retry; ask the user if it is needed.',
  PAGE_SCRIPT_MISSING: 'The Browsen extension is missing one of its own files, so this tool could not run. Ask the user to reload or reinstall the extension; other tools still work.',
  PERMISSION_RULES_MISSING: 'The Browsen extension could not load its packaged permission rules, so actions are blocked for safety. Ask the user to reload or reinstall the extension.',
  SW_RULES_MISSING: 'The Browsen extension could not load its packaged worker rules, so actions are blocked for safety. Ask the user to reload or reinstall the extension.',
  NO_EXTENSION_CONNECTED: 'No browser with the Browsen extension is connected. Ask the user to open Chrome or Brave with Browsen enabled, then retry. Nothing was done.',
  PROFILE_NOT_CONNECTED: 'No connected browser has that profile name (BROWSEN_PROFILE). Ask the user to open that profile with Browsen, or to type the same name under "Name of this profile" in the Browsen popup. browsen status lists connected profiles. Nothing was done.',
  INVALID_SCHEDULE: 'Fix the field named above. every takes once (with date), hourly, daily, weekdays, weekly (with weekday 1-7), monthly (with day 1-31) or cron (with cron instead of at); the others need at as HH:MM in local time. Nothing was saved.',
  SCHEDULE_IN_PAST: 'That date and time have already passed. Pass a future date or at. Nothing was saved.',
  SCHEDULE_NEVER_DUE: 'That cron expression matches no date in the next four years, such as 31 February. Check the day and month fields. Nothing was saved.',
  BROWSER_NOT_CONNECTED: 'That browser has no Browsen extension connected. Leave browser out to use the default one, or ask the user to open it. Nothing was done.',
  NO_BACKGROUND_TARGET: 'No existing browser window can host a background agent tab without stealing focus. Ask the user to keep a normal browser window open, then retry.',
  FOCUS_CHANGED: 'Keyboard focus moved to a different control or frame. With keySent:true the page did receive the key, so check the page before pressing it again. Read browsen_tree and target the intended control explicitly with ref.',
  RECEIPTS_UNAVAILABLE: 'The durable action receipt journal is unavailable, so recoverable writes are blocked for safety. Restart the daemon and retry.',
  EFFECT_UNKNOWN: 'The action was dispatched before a disconnect or crash, so its outcome is uncertain. Inspect the page with browsen_tree before deciding whether to retry.',
  RECEIPT_INTEGRITY: 'An action key was reused with a different payload. Use a new action key for a different operation instead of reusing an existing one.',
  CONFLICT: 'The job version changed before your update applied. Wait or read the latest job state and retry with the current version.',
  INVALID_LIMIT: 'A job concurrency, payload or timeout limit is outside the allowed range. Pass a valid positive integer within documented bounds.',
  JOB_NOT_FOUND: 'No active job matches that jobId in your session (it may have finished, been cancelled or expired). Start a new operation if needed.',
  INVALID_CONTEXT: 'The job request is missing a valid authenticated session context. Reconnect to the daemon and retry.',
  VAULT_LOCKED: 'The system keyring or secret vault is locked or unavailable. Unlock it locally and retry; Browsen never stores secrets in plaintext.',
  INVALID_BLOB: 'A stored encrypted record is corrupted or bound to a different context. Recreate the saved credential or session.',
  SOCKET_PATH_TOO_LONG: 'The local Unix socket path exceeds the OS limit. Point BROWSEN_RUNTIME_DIR or TMPDIR to a shorter private path and retry.',
  MODE_REVOKED: 'The permission mode changed or was revoked while this operation was active. Confirm the current mode in the popup and start a fresh request.',
  FLOW_LIMIT_EXCEEDED: 'The declarative flow exceeded its allowed limit of operations, nesting depth, loop iterations or read retries. Simplify the flow and retry.',
  MODE_EPOCH_STALE: 'The permission mode epoch changed before this evaluation completed. Re-check the current mode in the popup and start a fresh request.',
  RESULT_TOO_LARGE: 'The evaluated page value exceeded the transport byte limit. Add saveResult:true to an eval step to get the value as a local file, return a smaller summary or slice from the page script, or ask for fewer rows or columns.',
  UNSUPPORTED_CAPABILITY: 'This browser or extension build does not support the requested capability or CDP method. Use a supported browser or omit the unsupported option.',
  EMULATION_BUSY: 'Another CPU or network emulation session is already active on this target. Wait for it to finish before starting a new emulation.',
  EMULATION_QUARANTINED: 'Emulation cleanup could not be verified on this target, so this tab is out of use. Close it with browsen_tab_close and open the page again with browsen_open.',
  TARGET_LOST: 'The browser target closed or detached while collecting performance or coverage samples. Reopen or check the tab with browsen_tabs before retrying.',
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

/** For arguments refused by their shape, the form an agent most often meant. */
export function argumentTip(tool: string, input: unknown, detail: string): string {
  const args = (input ?? {}) as { url?: unknown; steps?: { do?: unknown; url?: unknown }[]; items?: unknown };
  const step = /^steps\.(\d+): Unrecognized key: "(?:ref|find)"/.exec(detail);
  if (step && args.steps?.[Number(step[1])]?.do === 'type') return ' type writes where the focus is: click the field first, or use fill with ref or find.';
  const address = args.steps?.[Number(/^steps\.(\d+)/.exec(detail)?.[1])]?.url ?? args.url;
  if (/\burl: Invalid URL/.test(detail) && /^\//.test(String(address))) return ' Pass the whole address, such as https://example.com/api.';
  if (/\burl: Invalid URL/.test(detail)) return ' Only http and https addresses can be opened, not browser pages such as chrome://settings.';
  if (/^flow\.(?:\S*\.)?do: /.test(detail)) return ' A flow also takes {do:"if", condition, then, else?}, {do:"loop", times, steps}, {do:"repeat", maxIterations, steps}, {do:"while", condition, maxIterations, steps}, {do:"retry", attempts, steps} and {do:"extract", name, ref or find}.';
  if (tool !== 'browsen_tree' || !Array.isArray(args.items)) return '';
  return ' With items, each one is {"key":"a","tabId":1} or {"key":"a","open":{"url":"https://…"}}, and options such as maxChars or filter go inside the item.';
}

/** For a failed result object, the hint for its first error code (top level or first failed step). */
export function resultHint(result: unknown, tool?: string): string | undefined {
  if (result === null || typeof result !== 'object') return undefined;
  const record = result as { error?: unknown; results?: unknown };
  const failedStep = Array.isArray(record.results)
    ? record.results.find(step => step && typeof step === 'object' && (step as { ok?: unknown }).ok === false) as { error?: unknown } | undefined
    : undefined;
  const error = typeof record.error === 'string' ? record.error : failedStep?.error;
  if (error === 'OPTION_NOT_FOUND' && Array.isArray((failedStep as { options?: unknown } | undefined)?.options) && !(failedStep as { options: unknown[] }).options.length) {
    return 'The list opened no options. If it suggests while you type, fill the field with part of the text first and then use choose again, or click the option.';
  }
  return typeof error === 'string' ? errorHint(errorCode(error), tool) : undefined;
}
