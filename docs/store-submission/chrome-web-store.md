# Chrome Web Store review

Browsen lets a locally installed assistant work in its own background tabs, and gives the user controls to stop it at any time and to hand over steps that need a person. For a future submission, use the Chrome MV3 ZIP with `manifest.json` at its root.

## Permission justifications

| Permission | Reviewer-facing justification or release status |
| --- | --- |
| `debugger` | Attaches for each request on tabs the assistant opened in its collapsed background group, or for the lifetime of an active grant on a user-authorised tab. It reads the accessibility tree across frames and sends mouse and keyboard input while preserving real browser focus. It also reads network request timings and, for `capture`, response bodies with sensitive values redacted. It uses a screencast for screenshots and for `record` recordings, and it listens to the user's actions while a recipe is being recorded. It detaches immediately when a grant is revoked or expires, when the tab closes, or when the user triggers **Parar ya** (`Alt+Shift+S`). |
| `nativeMessaging` | Connects to `com.browsen.native_host` on the same computer, which relays requests from the local assistant. Nothing is sent to remote servers by the extension. The native host is installed separately. |
| `tabs` | Opens the assistant's tabs in the background, waits for them to load, detects closed or replaced tabs and lists tabs for the assistant with tokens and session parameters removed from URLs. Stores and restores a tab's original discard setting while the assistant works on it. |
| `tabGroups` | Keeps the assistant's background tabs in collapsed groups titled "Browsen · ...". The popup lists each agent space with its tab count and a Close button that closes only that space's tabs. The assistant can also list and close its spaces. After 10 minutes without agent actions the group is removed and its tabs stay open for the user. |
| `downloads` | Watches for the download that an assistant click starts and reports its file name, size and state, or that Chrome is holding it for the user's decision. For a named or saved download it also sets the file name and a dated Browsen folder inside Downloads. The extension never starts downloads itself and never opens or reads downloaded files. |
| `webNavigation` | Detects when a tab's document changes, including same-document history and fragment changes, so references to elements of the previous page are invalidated and cannot point at the wrong element. |
| `storage` | Stores the stop marker locally so a stop survives a browser restart until the user clicks **Reanudar**, and stores the chosen permission level locally. Keeps the agent spaces, the per-tab marks for sites blocked by policy and each tab's original discard setting in session storage. |
| `notifications` | Shows a notification when the assistant needs the user to do a step itself, such as signing in or confirming something. The notification names the site and offers **Done** and **Cancel**; nothing happens until the user answers. It also asks permission for delicate steps, such as form submissions, uploads and sensitive buttons, with **Permitir** and **Cancelar**. At the permission levels that ask, the step waits for the user's answer. |
| `alarms` | Uses `chrome.alarms` to wake the Manifest V3 service worker and retry the connection to the local native messaging host after a disconnect, even if the worker has gone idle, and to close an agent space's group after 10 minutes without agent actions. |
| `scripting` | Used only after Chrome refuses or drops the debugger on an assistant tab because another extension placed its own `chrome-extension://` frame in the page, such as a password manager's "save login" bar. It removes those frames from that tab, so the assistant can continue, and never runs on tabs the assistant does not own or was not granted. |
| `webRequest` | Observes only, never blocks or changes requests. It keeps, per tab, the ids and start times of requests still in flight, so the assistant's "wait until the page is idle" also counts requests that began before the wait. URLs, headers and bodies are not read or stored, and nothing leaves the browser. |
| `http://*/*` | Host permission needed by `scripting` and `debugger` to reach the assistant's tab on any HTTP site it works on. Adds no install warning beyond `debugger` ("Read and change all your data on all websites"), and the extension declares no content scripts. |
| `https://*/*` | Host permission needed by `scripting` and `debugger` to reach the assistant's tab on any HTTPS site it works on. Adds no install warning beyond `debugger` ("Read and change all your data on all websites"), and the extension declares no content scripts. |

### `tab.eval` scope and safeguards

`tab.eval` (and `eval` steps inside `tab.run`) runs JavaScript only inside an assistant-owned tab via the single audited route in `packages/browser-extension/src/mv3/free-js.ts` (`Promise.resolve((0,eval)(...))` executed in the page via CDP, never in the extension service worker or popup). It is **restricted exclusively to the `no_ask` permission level** (blocked before attaching at `read_only`, `ask_sensitive` and `ask_all`), defaults to the `ISOLATED` world, verifies tab ownership and frame `loaderId` before returning, accepts `timeoutMs` (1–30,000 ms, default 5,000 ms) with `Runtime.terminateExecution` cancellation, and supports `saveResult` to store large redacted JSON results (up to 2 MB UTF-8) in a private local file (`~/.browsen/results`, symlink-checked and restricted permissions) instead of returning them inline.

[Chrome Web Store privacy fields](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy)

## Reviewer test script on Windows

1. In a clean Chrome profile, extract the ZIP and load the extracted directory as an unpacked extension from `chrome://extensions`. Use Chrome 132 or later. Copy that unpacked extension's ID and register the local native messaging host for it with `installNativeHost` as shown in the [Windows walkthrough](../../README.md#your-first-browser-call-from-a-windows-checkout). Run `node ./packages/cli-mcp/dist/bin.js daemon` in a separate terminal. Verify with `node ./packages/cli-mcp/dist/bin.js doctor chrome --extension-id <id>`, substituting the copied ID, and check that `node ./packages/cli-mcp/dist/bin.js status` lists `chrome`.
2. From the Browsen checkout, run:

   ```powershell
   npm run start --workspace @browsen/bench-fixtures
   ```

   Open the printed `originA` followed by `/01-table-empty-cells.html`. The fixture serves synthetic data over HTTP on loopback with an ephemeral port. Keep the server running.
3. Open a tab on the fixture from the Browsen command line, passing an arguments file with `{"url": "<originA>/01-table-empty-cells.html"}`:

   ```powershell
   node ./packages/cli-mcp/dist/bin.js exec tabs.open open.json --interactive --browser=chrome
   ```

   Confirm the tab opens in the background inside a collapsed "Browsen · agente" group (a second MCP session gets "Browsen · agente 2") and that the active tab and window focus do not change. The popup lists the space with a Close button and shows the number of running actions while the assistant is working. It shows the assigned stop shortcut, uses contrasting colours in light and dark mode and has visible keyboard focus.
4. Keep the tab ID from step 3 in `tree.json` as `{"tabId": <id from step 3>}` and reuse it throughout this step. On `/01-table-empty-cells.html`, run `node ./packages/cli-mcp/dist/bin.js exec tab.tree tree.json --browser=chrome` and confirm the output contains `Quarterly balances`. Run `node ./packages/cli-mcp/dist/bin.js exec tab.tables tree.json --browser=chrome` and confirm it lists the table. Use a `goto` step in `tab.run` to navigate that tab to `/04-shadow-dom.html`. Read a new tree and save a ref for an interactive control such as **Save project**. Navigate the same tab back to `/01-table-empty-cells.html`, then confirm a `click` step using the saved ref fails with `REF_UNKNOWN`.
5. Click **Parar ya** in the popup or press its assigned shortcut (default `Alt+Shift+S`). Confirm any attached debugger detaches and repeating the tree command fails with `PANIC_ACTIVE`, also after restarting the browser. Click **Reanudar** in the popup and confirm requests work again.

For the store handoff, include the matching local host/bridge and instructions for issuing the test grant. Record the browser, package checksum, and observed results with the submission.

## Limited Use declaration

Optional future store submission. Browsen is currently distributed from source. Before any Chrome Web Store submission, verify the packaged build and its downstream data flows, then publish the Limited Use declaration for that distribution.

Proposed privacy-policy text for the verified release: “Browsen's use of information received from Google APIs adheres to the Chrome Web Store User Data Policy, including its Limited Use requirements.”

Publish the declaration on the extension website. Describe the data used for user-authorised assistance, including selected browsing data and transmission to the local host. Align the privacy questionnaire and policy with the shipped data flows, including any downstream recipients. Keep user data restricted to the disclosed purpose and the transfers and human-access exceptions allowed by the policy. Exclude advertising, sale to data brokers, and credit decisions.

[Chrome Web Store Limited Use](https://developer.chrome.com/docs/webstore/program-policies/limited-use)

## EU trader verification checklist

- [ ] Enable two-step verification on the publisher account.
- [ ] Identify the legal publisher and declare the applicable trader or non-trader status in the developer dashboard.
- [ ] If declaring trader status, enter the legal name and contact details, supply the documents the dashboard requests, and complete the verification steps.
- [ ] Confirm that verification is complete and that the public trader details displayed to EU users are accurate.

[Chrome Web Store trader disclosure](https://developer.chrome.com/docs/webstore/program-policies/trader-disclosure) · [Trader verification FAQ](https://developer.chrome.com/docs/webstore/program-policies/trader-verification-faq)
