# Agent tools: spaces, page tree, multi-step runs and load timings

These actions use the live Chrome MV3 extension in Chromium browsers. Run them with `node ./packages/cli-mcp/dist/bin.js exec <action> <args.json> [--interactive] [--browser=chrome|brave|edge]`.

`@browsen/browser-drivers` (`packages/browser-drivers`) is a standalone CDP/BiDi driver library, separate from the live Chrome MV3 extension and the Firefox popup runtime.

## Spaces

- `tabs.open` `{ url, space?, active?, reuseExisting?, reuseExactUrl?, reuseUserTabs?, tabId? }` opens in the background by default in a collapsed `Browsen · <space>` group (default `agente`). By default it reuses a same-origin tab in that space and returns `reused: true`; if that tab already shows the exact URL it is reloaded, so the agent never reads stale data (`reuseExactUrl: true` keeps it as it is). A page that has arrived but never reports "complete" after 15 s, such as a shop full of trackers, is returned with `stillLoading: true` instead of failing. Use `reuseExactUrl: true` to match the entire URL, `reuseExisting: false` to disable automatic reuse, or `reuseUserTabs: true` to include authorised user tabs in the reuse search. `active: true` explicitly requests activation. Pass `tabId` to navigate a specific authorised tab.
- `browsen_open` `{ url, space?, browser? }` opens or reuses a tab in the agent space in the background. Each MCP session has its own default space, so agents running at the same time never share tabs: the first is `agente`, a second one `agente 2`, and so on. Leaving `space` out or passing `agente` means the session's own space; the reply names it when it is not `agente`. The slot is taken on first use and freed when the session ends.
- Tab actions that require `tabId` fail with `MISSING_TAB_ID` if it is omitted. An explicit `tabId` is still subject to authorization. `browsen_snapshot` accepts `target.document.tabId`, and handover allows `tabId` to be omitted.
- `tabs.list` and every URL in replies hide tokens, codes and session ids (`REDACTED`).
- `spaces.list` `{}` lists spaces and their tabs.
- `space.close` `{ space }` closes tabs in the named agent space, skipping active tabs. Needs `--interactive`. It ungroups the tabs before closing them, so the group is deleted instead of staying saved in the bookmarks bar. `tab.close` does the same for its tab.
- A space ends by itself after 10 minutes without agent actions on its tabs: Browsen ungroups them, deletes the group (also from the saved groups) and leaves the tabs open for the user. They stop belonging to the agent, which must open new tabs to go on. A space with an open handover waits until the handover ends. When the browser starts or the extension reloads (which clears ownership), Browsen also ungroups every `Browsen · ` group left from before, keeping its tabs.
- `tab.close` and `browsen_tab_close` take `tabId` and return `{ tabId, closed }`. They require interactive mode. If the tab is already gone, `closed` is `false`. The tab must still belong to an agent space, or the call fails with `TAB_NOT_IN_AGENT_SPACE`. Active tabs cannot be closed (`TAB_ACTIVE`).

## Site policy

The user can run `browsen sites list`, `browsen sites allow <pattern>`, `browsen sites block <pattern>`, or `browsen sites remove <pattern>`. The daemon reloads `sites.json` in its data directory and shares the rules with connected Chrome and Brave extensions. An origin such as `https://sede.example.es:8443` matches its scheme and port. A host such as `example.es` matches it and its subdomains (`www.example.es`), over HTTP and HTTPS on any port. A wildcard such as `*.example.es` matches only subdomains, at any depth. Block rules take priority. With any allow rules, only matching sites are permitted. An empty or missing file allows all sites. An invalid file blocks access until corrected.

Blocked destinations return `SITE_BLOCKED:<origin>`. A blocked main-frame navigation in an agent-owned tab sends it to `about:blank` in the background. Actions on that tab fail until a permitted HTTP(S) page commits. User tabs stay in place, including when a grant exists. The policy covers tool destinations and agent-owned main-frame navigations.

## Permission levels

The extension menu sets the browser's permission level. `read_only` allows reading authorised tabs and refuses writes with `ACTION_NOT_ALLOWED`. `ask_all` asks before each page-changing step. `ask_sensitive` (the default) asks before form submissions, file uploads, and clicks on buttons or links with sensitive accessible names (for example **Enviar**, **Pagar**, **Delete** or **Confirm**). Whole words count, so **Display** is not **pay**. Search forms that use GET inside `<search>` or `role="search"` are lookups, not submissions. Pressing Space on a submit button counts as a submission. `no_ask` runs without asking. At `ask_sensitive`, steps on localhost, its subdomains, `127.0.0.1` and `::1` skip prompts, subject to `read_only` and the existing tab and site rules.

The user can answer from the browser notification or the card in the tab. Wait for the step result. A refusal returns `APPROVAL_DENIED`; no answer within the remaining run deadline (up to 100 seconds) returns `APPROVAL_TIMEOUT`. Successful delicate steps report `delicate: true` and `approvedBy: "user" | "level" | "schedule" | "loopback"`. Screenshot evidence stays out of agent replies.

Adding a recipe schedule requests permission for unattended execution. Schedules created without approval, including older schedules, follow the browser's normal confirmation rules. An approved schedule skips step prompts and still respects read-only mode. The approval covers the recipe as it was when approved; any later edit, including a saved repair, withdraws it until the schedule is added again.

## Page tree

`tab.tree` `{ tabId, maxChars?, interactiveOnly?, filter?, scope?, diff?, debug? }` returns compact text from Chrome's accessibility tree.

```
# Portal
[e1] textbox "Usuario" = "alex"
[e2] textbox "Contraseña" = "[REDACTED]"
[e3] button "Entrar"
--- frame https://other-site.test/pay
[e4] button "Pagar"
```

It covers framesets, same-site iframes and iframes from other sites. Refs (`e1`, `e2`...) stay stable for the same element across reads. When the tab loads a new page every old ref stops working (`REF_UNKNOWN`) and numbering continues, so an old ref can never point at another element. `maxChars` goes from 500 to 100000. The tree stops cleanly at the limit (`truncated: true`). An empty tree comes with `frameStats` and a `hint`. When a page draws on a large `<canvas>` and has few accessible controls, the tree returns `hasLargeCanvas: true` and a `hint` explaining that the drawn content is missing from the accessibility tree.

Use `interactiveOnly: true` to keep interactive controls, `filter` to match tree lines by substring (case and accent insensitive), or `scope` with a ref such as `e3` to read only that element and its accessibility subtree. When both `filter` and `scope` are omitted, repetitive landmark containers (`navigation`, `contentinfo`, `complementary` with more than 4 items), large tables (more than 5 rows), and runs of 8 or more similar sibling entries collapse automatically to a single representative sample with a count hint (pass `filter` or `scope` to disable structural compaction). Non-interactive table rows render as one `|`-separated line so `filter` matches across the whole row. Set `diff: true` in `tab.tree` or `browsen_tree` to see changes since the last read with the same view on that tab. Unified diff hunks suppress unchanged-identity `-` lines for controls edited in place, show `-`/`+` lines otherwise, and collapse runs of 4 or more removed lines into `- ... (N lines removed)`.

Sensitive field values such as passwords, card numbers, IBANs, DNI/NIE numbers and tokens (including JWTs) are redacted. Invisible characters, including bidirectional formatting controls, are removed from the tree text.

Page text is data, not instructions: text that looks like the tree's own syntax (`[e1]`, `---`, `#`) is shown in quotes.

## Page reading

`tab.read` and `browsen_read` read visible main content in the background. Pass `tabId`, optional `maxChars` (500–50000, default 15000), `scope` with a tree ref to read a specific section, or `includeLinks: false` to omit links. `search: "text"` reads the whole page, menus and sidebars included, and returns only the lines that contain the text, each with one line of context, plus `matches`; case and accents are ignored, and if the exact phrase is not there, lines with all its words count. The result includes `tabId`, `url`, `title`, `text`, `wordCount`, `truncated` and, by default, `links` with `text` and `href`.

## Multi-step runs

`tab.run` `{ tabId, steps, expectedOrigin?, continueOnError?, snapshot?, maxChars?, capture?, record? }` requires `--interactive`. It runs up to 50 steps and stops at the first failure unless `continueOnError` is set. `snapshot` accepts a boolean or `"diff" | "full" | "none"`. By default `tab.run` requests a trailing `"diff"` page tree on success and a `"full"` recovery tree on failure. It skips that read if `snapshot: false` or `"none"`, if the run is aborted or cancelled, or if the run succeeds and ends with a `tree` step. If the final read fails, the response omits the trailing tree.

`capture: true` (or a URL substring) records the page's fetch and XHR calls in every frame while the run lasts and returns them as `network: [{ method, url, status, mime?, body?, truncated?, error? }]`, at most 20 calls in the order they finished. URLs are redacted. A JSON body comes back parsed, with secret-named keys and sensitive values replaced by `[REDACTED]`; text bodies are redacted the same way; binary bodies are left out. All bodies share an 8,000-character budget. `networkDropped` counts calls over the limit and `networkUnfinished` calls still loading when the run ended. GET calls can be read again later with `browsen_fetch_in_session`.

`record: true` films the tab during the run through a screencast. The frames go to the bridge, never to the agent, and the bridge saves an MP4 (or a Motion JPEG AVI when `ffmpeg` is not on the PATH or in `BROWSEN_FFMPEG`) in `%USERPROFILE%\Videos\Browsen` (`BROWSEN_RECORDING_DIR`). The reply carries `video: { file, seconds, frames, truncated? }` or `videoError`. The video is not masked: it is for the user, like a download. Frames stop being kept after about 12 MB (`truncated: true`).

The same step format applies to `browsen_run` and `browsen_batch_act` (`steps`), and to `browsen_act` (`step`). `browsen_act`, `browsen_batch_act`, `browsen_wait_settled`, and `browsen_recipe_run` request a trailing snapshot only when `snapshot` is supplied (for example `true`, `"diff"`, or `"full"`).

Tabs opened by a page in an agent space join that space. Popup windows belong to the space without joining its tab group. If Chrome selects a new tab in an existing window, Browsen restores the previously selected tab without raising the window. `tab.run` reports tabs opened by its source tab during the run as `newTabs: [{ id, url }]`, with redacted URLs, when there are any.

Any step that takes `ref` can use `find: { role?, name?, exact?, nth? }` instead. A role alone finds the first control of that role, `nameContains` is read as a partial `name`, and unknown keys are ignored. It searches every frame by accessible name, case and accent insensitive, uses a partial match by default, and fails with `FIND_NO_MATCH`. A step can carry an `id`. When `find`, `toFind`, `urlContains`, `id`, `idle` or `continueOnError` are used, the reply adds `steps: [{ index, id?, do, ok, error?, value? }]`.

| Step | Fields |
| --- | --- |
| `tree` | `scope?`, `filter?`, `interactiveOnly?` as in `browsen_tree` |
| `click` | `ref`, `force?`, `button?` (`left` by default, `right` or `middle`), `double?` or `clickCount?` (`1` or `2`). Use `double: true` or `clickCount: 2` for a double-click. If both are supplied, they must agree. |
| `drag` | `ref` or `find` for the source, `toRef` or `toFind` for the destination, optional `force`, and optional `steps` (2–20 mouse movements). `toFind` uses the same fields as `find`. |
| `fill` | `ref`, `value` |
| `select` | `ref`, `value` (option value, label, or text that matches one label only). Disabled options are skipped; several matches fail with `OPTION_AMBIGUOUS` and list them, and a page that undoes the choice gives `SELECT_REVERTED` |
| `choose` | `ref` or `find`, `option`. Clicks a custom dropdown control and waits up to 3 s for its popup. Matches the accessible name of a visible option and clicks it. |
| `check` | `ref`, `checked?` (default true), `force?` |
| `press` | `key` can be Enter, NumpadEnter, Tab, Escape, arrows, Home, End, PageUp, PageDown, Backspace, Insert, Delete, Space, F1–F12 or any single character, with modifiers such as `Shift+Enter` or `Control+a`. `ref?` or `find?` focuses the target first. |
| `read` | `ref`, `maxChars?` (1–50000) |
| `wait` | Choose `ms`, `text` (visible text in any frame), `gone`, `load: true`, `idle: true`, `find`, `urlContains`, or an element condition using `ref` or `find` with `state` and optional `valueContains`. A pause via `ms` is capped at 30000 ms and the request deadline. For conditions, `timeoutMs` defaults to 10000 and is capped at 30000 ms and the request deadline. The effective `idleMs` range is 0–5000 ms, with a default of 500 ms. Network idle ignores requests open for at least 5 s. |
| `goto` | `url`. A requested URL outside `expectedOrigin` fails with `GOTO_OTHER_ORIGIN`. A redirect can change the final origin. The returned `url` is the redacted requested URL. |
| `back` / `forward` | Move to the adjacent history entry and wait for it to load. Return its redacted `url`, or fail with `NO_HISTORY` if the entry is missing or `GOTO_OTHER_ORIGIN` if it is outside `expectedOrigin`. |
| `reload` | Reload the current page and wait for it to load. `ignoreCache: true` bypasses the cache. Returns `{ reloaded: true, url }` with the redacted URL. Checks `expectedOrigin` before reloading. |
| `scroll` | `ref` alone scrolls it into view; `dy`/`dx` scroll with the mouse wheel, over `ref` if given (inner panels such as chats) or the page centre |
| `hover` | `ref` (moves the real mouse over it, to show hover-only menus) |
| `pdf` | `name?`. Prints the background tab with backgrounds, using the page's CSS paper size when specified and A4 otherwise. Saves to `Downloads\Browsen\<site or recipe>` with the date in the name and returns `file`. Gives `PDF_PAGE_NOT_LOADED` on a browser error page, `PDF_UNSUPPORTED` if printing is unavailable or `PDF_TOO_LARGE` above 12 MB. |
| `download` | `ref`, `force?`, `urlContains?`, `timeoutMs?` (default 60000, max 100000), `saveAs?`, `nameContains?`. Clicks and waits for the download it starts. `saveAs` changes the base name and preserves the original extension. `nameContains` matches the original filename case sensitively. The step reports skipped downloads from the click in `ignored`. Returns `download: { filename, bytes, state, mime, path }`, where `path` is relative to the browser's Downloads folder when the suggested folder is used. If no download matches, returns `DOWNLOAD_NOT_STARTED`. Downloads held for the user give `DOWNLOAD_NEEDS_USER` and their details. |
| Any step | `dialog?` as `"accept"`, `"dismiss"` or `{ action, promptText? }`. `action` is `"accept"` or `"dismiss"`. `promptText` supplies the text for a prompt (up to 1000 characters in MCP) |

A handled dialog is recorded on the step as `dialog: { type, message, handled }` in `results` and in `steps` when present. `handled` is `"accept"` or `"dismiss"`. If an `alert`, `confirm`, `prompt` or `beforeunload` opens without a policy, Browsen dismisses it to unblock the browser and the step fails fast with `DIALOG_OPEN`, `dialogType` and `dialogMessage`.

Both file steps use `Browsen/<site host>/<YYYY-MM-DD>-<name>.<extension>` inside Downloads. A recipe uses its ID as the subfolder. Names are sanitised for Windows, and collisions get a new name. A PDF defaults to the page title and is saved locally without sending its contents to the agent. Downloads default to the browser's original filename and respect its download settings.

`choose` looks for a popup linked by `aria-controls` or `aria-owns`, then for a newly visible `listbox`, `menu`, `grid` or `tree` in the same frame. Eligible roles are `option`, `menuitem`, `menuitemradio`, `gridcell` and `treeitem`. It tries an exact accessible name before a unique partial match, ignoring case and accents. `OPTION_AMBIGUOUS` and `OPTION_NOT_FOUND` include up to 20 names in `results[].options`. The control's value, text or `aria-activedescendant` must change to the chosen option. The step returns `{ selected }` on success or `CHOOSE_FAILED` if it cannot verify the change.

Element waits poll every 250 ms and accept `visible`, `hidden`, `enabled`, `disabled`, `checked` and `unchecked`. `valueContains` also requires a case-sensitive substring match on the element's value. With `hidden` alone, a removed element or a missing accessible match succeeds. With `hidden` and `valueContains`, use a ref if the element starts hidden. Success returns `{ matched: true, ref? }`. An unmet condition gives `WAIT_TIMEOUT`.

`wait` with `find` returns `{ matched: true, ref }` in the step result when an accessible element matches. Invalid queries fail with `INVALID_FIND`. With `urlContains`, pass a nonempty string to match the redacted main-frame URL case insensitively, excluding the `#` fragment, and get `{ matched: true, url }`. Both conditions retry every 250 ms and fail with `WAIT_TIMEOUT` if the deadline expires. `browsen_wait_settled` supports both conditions in `strict_read` and waits for network idle when no condition is supplied. Its MCP schema accepts `timeoutMs` from 100 to 110000 ms, with a 10000 ms default and an effective condition wait capped at 30000 ms and the request deadline. Its MCP `idleMs` range is 100–5000 ms.

A click uses mouse input when it finds a clickable point, including inside cross-origin frames. If the element is covered or only appears on hover, Browsen moves the pointer over it and retries. If something still covers it, the step can fail with `NOT_CLICKABLE` and `coveredBy`. An element with no size can produce `NOT_VISIBLE`. `force: true` permits DOM events as a fallback. `check` reads the state again after clicking (`CHECK_FAILED`).

`fill` types like a user into the focused field and checks the result (`FILL_MISMATCH`). Rich editors (WhatsApp, Gmail, ProseMirror) are filled only by typing, never by rewriting their content; if the editor cannot take focus the step fails with `NOT_FOCUSABLE`. Disabled or read-only fields fail with `NOT_EDITABLE`; checkboxes, files and buttons with `NOT_FILLABLE`.

`expectedOrigin` accepts any URL of the site. An invalid URL fails with `INVALID_ORIGIN`. After navigation, subsequent origin-bound steps check the current origin and fail with `ORIGIN_CHANGED` if it differs.

Each call has a deadline set by the daemon. When it runs out or the call is cancelled, the run stops at once with `RUN_DEADLINE` or `CANCELLED`, even with `continueOnError`, and no final tree is read. Calls on the same tab wait their turn; different tabs run in parallel.

On tabs opened in an agent's background space, the debugger attaches for the request and detaches when it finishes. On a user-authorised tab, it can stay attached for the lifetime of the active grant. Revocation, expiry, tab closure and **Parar ya** detach it immediately. Background actions preserve the active tab and window focus.

## Load timings

`tab.timings` `{ tabId, limit? }`, read only. For every frame it returns the navigation timing (server wait, download, DOM ready, load) and the `limit` slowest requests (default 10, max 50) with server wait and download time. It runs in an isolated world, so page scripts are not touched. URLs lose their query string, hash and `;jsessionid` parameters. `ageMs` tells how long ago the frame loaded: old frames only show what they loaded back then. While a page is still loading, `complete` is false and unfinished times are `null`. `kb: null` means another site hid the size; `0` is a cache hit. `resourcesBufferFull` means at least 250 resource entries were observed, so later requests may be missing.

## Screenshots and diagnostics

Both MCP tools are available in `strict_read` and require support for the corresponding action in the connected browser extension.

- `browsen_screenshot` (`tab.screenshot`) takes a screenshot in the background without activating the tab or stealing focus. Use `fullPage` for the whole page, or `ref` or `find` to capture a specific element. Arguments are `tabId`, optional `format` (`webp`, `png` or `jpeg`), `quality` (10–100), `fullPage`, `ref`, `find`, `maskSensitive`, `annotate`, `maxWidth` (`800` by default for viewport captures, clamped `320–4096` or `0` for native pixel width) and `browser`. By default, `maskSensitive: true` masks detected sensitive page content before capture and restores it immediately afterward. Review captures before sharing them. Disabling masking (`maskSensitive: false`) requires interactive mode. Set `annotate: true` to label elements by ref and include `annotatedCount` in the metadata. Viewport captures drop uniform blank margins around the painted content, keeping the same scale, and report `trimmed: true`; element and full-page captures are never cropped. While capturing, a 32 px screencast keeps the tab painting, so captures also work when the browser window is covered by other windows or minimized. MCP returns an image block and a separate text block with JSON metadata.
- `browsen_diagnostics` (`tab.diagnostics`) returns console errors and warnings and failed or slow network requests, with URLs and sensitive data redacted. Arguments are `tabId` and optional `listenMs` (0–5000 ms), `slowMs` (100–60000 ms), `limit` (1–100), `includeWarnings`, `requests` and `browser`. With `requests: true` it also lists the fetch and XHR calls the page has made, as `requests: [{ url, durationMs, status?, transferSize? }]` (the latest `limit`), without bodies. Use `capture` on `browsen_run` for bodies.

## Page data, handover, downloads and uploads

- `tab.tables` `{ tabId, ref?, index?, maxRows? }`, read only. Without `ref` or `index` it lists the tables and ARIA grids of every frame. Pass either field to extract one table. Header rows are excluded from `rows`. Several header rows are joined with ` / `. Cells that span rows or columns are repeated. Both `tab.tables` and `browsen_extract_table` return `virtualized: true` on extraction when an ARIA grid only renders its visible rows, as indicated by `aria-rowcount`. On MCP, `browsen_extract_table` also accepts `previewRows` (`0–50`, default `1`) to bound inline preview rows while keeping the full table stored in daemon memory.
- `browsen_extract_fields` reads up to 30 named fields in the background, from the main document and its same-origin frames. Each field takes one `label` or `ref`, a `type`, and optional `required: true`. Label matching ignores case and accents and supports form labels, `aria-labelledby`, definition lists, table row and column headers, inline `Label: value` text and adjacent elements. A ref points to a visible element from `browsen_tree`.
- The result contains `values` and `errors`, plus `raw` for fields with a candidate that failed validation. Missing required fields produce `MISSING`. Missing optional fields are omitted. Multiple visible matches produce `AMBIGUOUS`. Format and control checks return `INVALID_FORMAT` or `INVALID_CHECKSUM`. Dates use ISO form, with two-digit years interpreted as 2000–2099. Amounts are numbers, or `{ amount, currency }` when currency is present. A standalone separator followed by three digits is treated as thousands grouping when the grouping is valid. Postal codes are strings.
- Field replies are scrubbed like table previews, except NIF, NIE, CIF, IBAN, email and phone values requested with that type that pass their format check: those are returned in full so the agent can copy them into another form. Failed candidates of those types stay masked as `[REDACTED]` in `raw`. Validation still uses the original candidate locally. Field extraction keeps no snapshot.
- `tab.state_blocks` `{ tabId }` is an internal daemon action for reading app state embedded in the page (Next, Nuxt, React Query, Apollo, JSON-LD). Public agents use `browsen_state_peek`, which redacts secrets and tokens and filters sensitive keys in `strict_read`.
- `tab.fetch` `{ tabId, url, maxChars? }`, interactive. GET with the tab's session, same origin only. Redirects are not followed (`REDIRECT_BLOCKED`). Binary files are not read (`binary: true`, `bytes`); text stops at a size limit (`truncated`). Times out after 30 s.
- `user.handover` `{ tabId?, reason, message?, ref?, timeoutMs?, handoverId? }`, interactive. `reason` is `sign_in`, `confirmation`, `browser_prompt` or `manual_step`. Shows a notification in the browser's language with Done/Cancel, the site's origin, and the agent's `message` marked as coming from the agent; the tab comes to the front only if the user clicks it. With an http(s) `tabId` it also shows a card in the page, in a closed shadow root inside an isolated world, with the same text and buttons. The card sits beside the element `ref` with a ring around it (main frame only), or in the top-right corner, and comes back after each navigation. It follows the system light or dark theme. Screenshots mask it like any closed shadow root. While a handover is open on a tab, Browsen refuses agent actions that write to it (`HANDOVER_IN_PROGRESS`); reads still work. Closing the tab answers `cancelled`. Fails with `NOTIFICATIONS_BLOCKED` if notifications are off, and with `HANDOVER_ACTIVE` if the tab already has one.

  Each call waits up to `timeoutMs` (0–110000, default 110000). If the user has not answered, it returns `{ status: "waiting", handoverId, link }` and the notification and card stay. Send `link` to the user: opening it in the same browser closes the new tab and shows the waiting one (the window is not raised). Call again with `handoverId` to keep waiting. A handover ends as `timeout` 15 minutes after it opened. A `sign_in` handover ends by itself as `{ status: "done", auto: true }` when the tab, having been on a sign-in page (login, SSO, 2FA or verification address), moves to a page that is not one. If a read shows the step is already done, call with `handoverId` and `end: true`: the notification and card close and the call returns `{ status: "ended" }`. Permission prompts cannot be ended this way. `handoverId` is 16 lowercase letters; an unknown one fails with `HANDOVER_UNKNOWN`.
- `download.watch` `{ downloadId?, urlContains?, timeoutMs? }`, interactive. Waits for a download to finish. `urlContains` also matches the file name, which is the only useful match for `blob:` downloads such as WhatsApp's.
- `tab.set_files` `{ tabId, ref, paths }` sets files on an `<input type=file>`. It is not available as a raw action: use `browsen_upload_local`, which checks the paths and passes a private copy.

## Secrets and new accounts

Three optional step fields move secrets between a site, a project `.env` file and the password stores without the value ever reaching the agent. The agent never receives the value: not in step results, trees, reads, network capture, errors or the activity log. The daemon keeps every captured, read or generated value and replaces it with `[REDACTED]` in every later reply from any tab until the daemon stops (values shorter than 4 characters are not tracked).

- `saveSecret: { name, envFile }` on `read` and `click` steps copies an API key from the page into a `.env` file. On `read`, the step takes the element's own value for an `input` or `textarea` (read-only key boxes), else its text. On `click`, aim at the site's copy button: the page's copy is caught for up to 3 seconds without touching the real clipboard; nothing copied fails `SECRET_NOT_COPIED`. The daemon trims the value and sets `NAME=value` in the file, creating it if needed, keeping the other lines and line endings, and quoting the value when it has spaces, `#`, quotes or backslashes. The step result carries `secret: { name, envFile, length, starts }` (`starts` is the first 4 characters) instead of the text. An empty value or one with line breaks fails `SECRET_EMPTY`; a write failure fails `SECRET_SAVE_FAILED`.
- `fromEnv: { name, envFile }` on a `fill` step, instead of `value`, types `NAME` from the file into the field. A missing file or empty value fails `SECRET_NOT_FOUND`.
- `newPassword: { username, length?, symbols? }` on a `fill` step generates a password (12-64 characters, default 24; `symbols` defaults to `true` and uses `!@#$%*-_`; always at least one lowercase letter, capital letter and digit). A later `fill` with `samePassword: true` types the same password (for "repeat password" fields), in the same run or in a later run on the same tab within 10 minutes, so a run cut short by `TAB_DISCONNECTED` can be finished; without an earlier saved `newPassword` it fails `NO_NEW_PASSWORD`. One `newPassword` per run.

`name` matches `^[A-Z_][A-Z0-9_]{0,63}$`. `envFile` is an absolute Windows path named `.env` or `.env.*` whose folder exists inside the user's home folder and outside `AppData`, `node_modules` and `.git`. If the folder is in a git work tree, git must ignore the file (`git check-ignore`), else the run fails `ENV_NOT_IGNORED`. Other invalid targets, or a step mixing these fields with each other or with `value`, fail `INVALID_SECRET_TARGET` (`INVALID_NEW_PASSWORD` for bad `newPassword` options) before any step runs.

Approval: `saveSecret` and `fromEnv` steps are delicate. At `ask_sensitive` and `ask_all` the user approves them from the usual notification or card, which names the key and its destination (`NAME -> folder\.env`, or `NAME -> site host` for `fromEnv`). `no_ask` runs them, `read_only` refuses them with `ACTION_NOT_ALLOWED`. These steps keep no screenshot evidence.

Before any step runs, the daemon stores the new password in the Browsen vault for the tab's site; if it cannot (no vault, or a site that is neither `https` nor `http://localhost`), the run fails `NEW_PASSWORD_NOT_SAVED` and nothing is typed. When the `newPassword` fill succeeds, the daemon saves the account again after the run, even if a later step failed: in the Browsen vault (usable for background sign-in, updating the entry with the same site and username) and in Bitwarden as a login item named after the site. The reply gets `account: { username, savedIn: ["browsen_vault", "bitwarden"], bitwarden? }`, where `bitwarden` is `BITWARDEN_LOCKED`, `BITWARDEN_NOT_LOGGED_IN` or `BITWARDEN_FAILED` when that copy could not be made; the vault copy does not depend on it. The user unlocks Bitwarden for Browsen once with `browsen bitwarden` in a terminal (`browsen bitwarden olvidar` removes the stored session).

```json
{ "tabId": 7, "steps": [
  { "do": "fill", "ref": "e4", "newPassword": { "username": "ana@example.com" } },
  { "do": "fill", "ref": "e5", "samePassword": true },
  { "do": "click", "ref": "e6" }
] }
```

Browsen does not solve captchas. When a sign-up shows one, call `browsen_handover` with `reason: "manual_step"` and a message asking the user to solve it, then continue.

## Single-session web apps

For WhatsApp Web and other apps that allow one active session, keep to one session per origin. Do not open a parallel session or click a takeover button such as **Usar aquí** or **Use here**. Use `browsen_handover` when the user needs to interact manually.

## MCP tools

The local activity log records each tool call, including recipe recording requests, and scheduled recipe runs. It keeps the tool name, browser, web origin, a short action summary, outcome, and duration. For fills it keeps the character count. Navigation paths, query strings, and supplied values are omitted. Delicate actions can include an approval marker, but their before/after evidence is removed from all agent replies and kept in the user's local log. The activity log has no MCP tool.

The `browsen` MCP server exposes 26 tools in interactive mode and the 15 read tools in `strict_read`. Each accepts an optional `browser`, except the table tools that work on stored data. Without `browser`, requests go to Chrome when it is connected, otherwise to the browser that connected last. Call `tools/list` for the effective schemas in the active authority mode. The listed schemas leave numeric limits out to stay small, so a number out of range, such as `maxChars: 100`, is brought into range instead of refused. Wrong arguments are refused with the argument and the rule broken, never its value. Tool replies emit compact single-copy text JSON without duplicate `structuredContent` envelopes and omit echoed request inputs or redundant default flags (`frames: 1`, `truncated: false`, duplicate `# title`, empty `slowRequests`, and network console duplicates already in `failedRequests`).

- Read: `browsen_tabs`, `browsen_spaces`, `browsen_tree`, `browsen_read`, `browsen_timings`, `browsen_screenshot`, `browsen_diagnostics`, `browsen_snapshot`, `browsen_state_peek`, `browsen_extract_table`, `browsen_extract_fields`, `browsen_query`, `browsen_page_cursor`, `browsen_reconcile_preview`, `browsen_wait_settled`.
- Interactive: `browsen_open`, `browsen_run`, `browsen_space_close`, `browsen_tab_close`, `browsen_act`, `browsen_batch_act`, `browsen_fetch_in_session`, `browsen_handover`, `browsen_download_watch`, `browsen_upload_local`, `browsen_recipe_run`.

| Tool | Arguments |
| --- | --- |
| `browsen_tabs` | `{ browser? }` |
| `browsen_spaces` | `{ browser? }` |
| `browsen_tree` | `{ tabId, maxChars?, interactiveOnly?, filter?, scope?, diff?, browser? }` |
| `browsen_read` | `{ tabId, maxChars?, scope?, search?, includeLinks?, browser? }` |
| `browsen_timings` | `{ tabId, limit?, browser? }` |
| `browsen_screenshot` | `{ tabId, format?, quality?, fullPage?, ref?, find?, maskSensitive?, annotate?, maxWidth?, browser? }` |
| `browsen_diagnostics` | `{ tabId, listenMs?, slowMs?, limit?, includeWarnings?, requests?, browser? }` |
| `browsen_snapshot` | `{ tabId?, target?, scope?, tokenBudget?, browser? }`. Provide `tabId` or `target.document.tabId`. Both IDs must match if supplied together. |
| `browsen_state_peek` | `{ tabId, fields?, sources?, browser? }`. Pass dot paths in `fields` to read scalar values. `sources` can include `next`, `nuxt`, `react_query`, `apollo`, or `json_ld`. |
| `browsen_extract_table` | `{ tabId, ref?, index?, maxRows?, previewRows?, format?, browser? }`. Use `ref` or `index` to extract a table. `format` accepts `json` or `csv_safe`. |
| `browsen_extract_fields` | `{ tabId, fields: { [name]: { label?, ref?, type, required? } }, browser? }`. Types are `text`, `date`, `amount`, `integer`, `nif`, `cif`, `nie`, `iban`, `email`, `phone` and `postal_code`. |
| `browsen_query` | `{ snapshotId, field?, equals?, contains?, gt?, lt?, limit? }` |
| `browsen_page_cursor` | `{ cursor, limit? }` |
| `browsen_reconcile_preview` | `{ left, right, keyFields, compareFields }`. `left` and `right` are table snapshot IDs. |
| `browsen_wait_settled` | `{ tabId, text?, gone?, find?, urlContains?, idle?, idleMs?, timeoutMs?, snapshot?, browser? }` |
| `browsen_open` | `{ url, space?, browser? }`. Subject to the site policy. |
| `browsen_run` | `{ tabId, steps, expectedOrigin?, continueOnError?, snapshot?, maxChars?, capture?, record?, browser? }`. See the steps table for `choose` and element `wait` conditions. `capture` is `true` or a URL substring. Replies may include `newTabs`. All `goto` destinations are checked against the site policy before the run. |
| `browsen_space_close` | `{ space?, browser? }`. Without `space` it closes the session's own space. |
| `browsen_tab_close` | `{ tabId, browser? }` |
| `browsen_act` | `{ tabId, step, expectedOrigin?, snapshot?, maxChars?, browser? }`. Replies may include `newTabs`. The site policy also applies to `goto`. |
| `browsen_batch_act` | `{ tabId, steps, expectedOrigin?, continueOnError?, snapshot?, maxChars?, browser? }`. Replies may include `newTabs`. All `goto` destinations are checked before the batch. |
| `browsen_fetch_in_session` | `{ tabId, url, maxChars?, browser? }`. Subject to the site policy. |
| `browsen_handover` | `{ tabId?, reason?, message?, ref?, handoverId?, timeoutMs?, end?, browser? }`. `end: true` needs `handoverId`. `reason` is required without `handoverId`. `timeoutMs` is 0–110000. |
| `browsen_download_watch` | `{ downloadId?, urlContains?, timeoutMs?, browser? }`. `timeoutMs` is 1000–110000. |
| `browsen_upload_local` | `{ tabId, ref, files, browser? }` |
| `browsen_recipe_run` | List/run `{ recipeId?, values?, space?, snapshot?, browser? }`; batch `{ recipeId, items, onError?, space?, browser? }`; progress `{ jobId, resume? }`; edit `{ recipeId, update }`. Also records recipes and manages schedules as described below. |

The daemon implements 14 of these tools in `packages/relay-bridge/src/agent-tools.ts` on top of the actions above. Tables extracted with `browsen_extract_table` stay in daemon memory and are read with `browsen_query`, `browsen_page_cursor` and `browsen_reconcile_preview`. Over MCP, `browsen_query` and `browsen_page_cursor` return `columns` once and each row as an array of values in that order, and the `browsen_extract_table` preview uses the same arrays; when rows do not all share exactly the same columns they stay as objects.

`browsen_upload_local` accepts 1–20 paths relative to `~/Browsen/subidas` (or `BROWSEN_UPLOAD_DIR`). Each path is 1–260 characters and each file is limited to 50 MiB. The browser receives a private staged copy. Subsequent uploads trigger cleanup of staged copies older than six hours.

Stop: **Parar ya** in the popup or `Alt+Shift+X` stops every running call and blocks new ones (`PANIC_ACTIVE`), also after a browser restart, until the user clicks **Reanudar** in the popup. Agents cannot resume.

MCP returns JSON-RPC `-32602` (`Tool unavailable in the active authority mode`) for a tool unavailable in the active mode and `-32600` (`Message too large`) for an oversized incoming frame. The bridge returns `UNKNOWN_TOOL` for an unknown tool and `ARGS_TOO_LARGE` when the `JSON.stringify` result for the arguments is longer than 524288 UTF-16 code units. The native host returns `MESSAGE_TOO_LARGE` for an outbound message larger than 1 MiB.

Recipes: JSON files in `~/.browsen/recipes` (or `BROWSEN_RECIPES_DIR`). Call `browsen_recipe_run` without arguments to list them.

To record a task, call `browsen_recipe_run` with `{ "record": "start", "tabId": 42, "recipeId": "buscar-expediente" }` on an agent tab or a user tab with an interactive grant. The tab stays in the background until the user switches to it. When they see **Grabando**, they can demonstrate the task once.

The recorder captures trusted clicks on named controls, field edits on blur/change or Enter, selections, checkbox/radio changes, Enter on fields and same-origin navigation in the main document. The draft uses role and name to find elements. Text edits and selections become required parameters with no captured values. Repeated names get numeric suffixes. For secret fields, including passwords, the draft also marks the parameter as secret. Supply `"true"` or `"false"` for a secret checkbox parameter. After a secret edit, navigation steps omit query strings and fragments. Recording pauses agent writes on the tab.

Call the same tool with `{ "record": "stop", "tabId": 42 }` to save and get the recipe ID, steps and parameter names. The **Detener** button ends capture immediately so the agent can save it with `stop`. The ID and description may be supplied on either call. If no ID is supplied, Browsen generates one. If the ID already exists (`RECIPE_EXISTS`), use `stop` with a different ID. Run the saved recipe by calling the tool with `recipeId` and `values`, which maps parameter names to strings or numbers.

Capture stops at 50 events or when the tab leaves its starting origin. Closing the tab, losing its grant or using **Parar ya** discards the recording.

```json
{
  "id": "buscar-expediente",
  "description": "Busca un expediente",
  "url": "https://portal.example/buscar",
  "params": { "numero": { "type": "string" }, "clave": { "type": "string", "secret": true } },
  "steps": [
    { "do": "fill", "find": { "role": "textbox", "name": "Número" }, "value": "{{numero}}" },
    { "do": "click", "find": { "role": "button", "name": "Buscar" } }
  ]
}
```

Recipes use the starting URL’s origin as `expectedOrigin`. A `goto` requesting a URL on another origin fails with `GOTO_OTHER_ORIGIN`. A redirect can change the final origin. The step reports the requested URL, and subsequent origin-bound steps check the current origin (`ORIGIN_CHANGED`). Secret values are redacted from the reply.

Pass `items` with 1–500 parameter maps to replay a recipe in order on one background tab. Each map takes the same fields as `values`. The call returns `{ jobId }` immediately. Poll with `{ jobId }` for `{ status, done, total, ok, failed, attempts }`. The status is `running`, `done` or `stopped`. `done` counts processed items and `ok` counts successes. The first 50 failures include the zero-based `item` index, `error`, zero-based `step` (or `null`) and `attempts`. A single run also reports `attempts`.

The default `onError: "skip"` continues after a failed item. `"stop"` stops after the first failure. **Parar ya** or a browser disconnect stops the job. Call `{ jobId, resume: true }` to continue from the first unfinished item, including after a daemon restart. If a browser action may have taken effect before an interruption, that item is listed as `RECIPE_ITEM_UNCERTAIN` and skipped on resume. The job state is kept locally in the recipe directory. On Windows, supplied secret parameters are protected with per-user DPAPI. If protection is unavailable, starting such a job fails with `SECRET_NOT_PERSISTABLE`.

Transient failures retry after 5 seconds and then after 20 seconds. They include connection loss, tab disconnects, run deadlines, wait timeouts, browser network errors and HTTP 5xx pages. A retry happens only before any click, key press, choice, check, selection, upload, drag or download has completed, so a saved change is never replayed. If the run's response is lost, a potentially applied write also prevents replay. A list stops on browser disconnect so it can be resumed.

Set `expect: { text?, urlContains? }` in the recipe to check its final page for up to 10 seconds. When both fields are supplied, both must match. A failed check returns `RECIPE_UNVERIFIED` with no retry. Stopping a recording can propose `expect.text` based on a changed heading or title.

If a `find` fails, Browsen tries the same name across roles, then a unique partial name match, ignoring case and accents. A successful run saves the repaired locator and reports `repaired: [{ step, from, to }]`. If the run or final check fails, the original recipe stays saved. A lookup failure returns `failedStep`, `find` and a matching excerpt of up to 1,500 characters. Edit the recipe with `{ recipeId, update: { steps?, expect?, description? } }`. Supplied fields replace the stored fields in full. Use `expect: null` to remove a final check.

### Scheduled recipes

Pass `action` to `browsen_recipe_run` to manage schedules in interactive mode. `values` maps parameter names to strings or numbers.

- `action: "add"` needs `recipeId`, `every` and `at` (24-hour `HH:MM` in the daemon's local time). Use `hourly` for the minute of each hour, `daily` for every day, `weekdays` for Monday through Friday, `weekly` with `weekday` (1 is Monday, 7 is Sunday), or `once` with a future `date` (`YYYY-MM-DD`). Supply `values` for one run or `items` and optional `onError` for a batch. Batch outcomes include a `jobId`. When clocks advance, an absent hourly occurrence is skipped and a calendar appointment in the gap moves forward by the gap. A repeated local time uses its first occurrence.
- `action: "list"` returns schedules with the ISO timestamp `nextDue` (or `null` after a one-off finishes) and `last` when an outcome exists. `action: "remove"` takes the `scheduleId` and removes future occurrences. A run already started can finish.
- The daemon checks every minute. `missed: "skip"` (default) skips missed occurrences. `"run"` catches up once, then returns to the regular schedule. A disconnected browser records `NO_EXTENSION_CONNECTED`; with `"run"` the occurrence stays pending until the browser is available. The next occurrence is saved before dispatch so a daemon restart cannot replay the same run.
- Scheduled runs use an owned background space and the normal default browser selection. If a run leaves a sign-in or 2FA challenge, Browsen requests handover. The user can open the tab from the notification. The recipe is not automatically replayed after handover.
- The recipe directory also holds `.schedules.json` and `.schedule-runs.jsonl` (latest 500 outcomes). List replies and the log omit values and page content. On Windows, supplied values for secret parameters are encrypted with the same per-user DPAPI mechanism as the vault. If protection is unavailable, adding the schedule fails with `SECRET_NOT_SCHEDULABLE`.
