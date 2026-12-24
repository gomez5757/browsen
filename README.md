# Browsen

Browsen lets AI agents use your real browser in the background. Agents work in their own collapsed tab groups, without stealing focus, through an **MCP** server or a **CLI**. They see the pages you are signed in to, while sensitive data is masked before it reaches them.

Browsen is MIT-licensed and distributed from source. Chrome Web Store and Firefox AMO submissions are on hold. It is built on MIT-licensed [`remorses/playwriter`](https://github.com/remorses/playwriter) (`0.13.0`).

## Highlights

- **Background agent spaces (`Browsen · <space>`)** Each MCP session works exclusively in background tabs it created and owns. Sessions can use the same space name without sharing tabs. Personal tabs stay out of reach, even by `tabId`.
- **Multi-frame accessibility tree (`browsen_tree`):** reads the main document, framesets and same-origin and cross-origin iframes into a compact tree with numbered references (`[e1]`, `[e2]`...). Supports `interactiveOnly`, substring `filter`, subtree `scope` and per-view `diff`. References expire on navigation (`REF_UNKNOWN`).
- **Clean reader and page search (`browsen_read`):** returns the main visible content and links without navigation, chrome or cookie banners. With `search` it returns only the lines of the whole page that contain the text, including menus and sidebars.
- **Batched steps (`browsen_run`):** up to 50 steps per call across frames, with real mouse and keyboard events, `find` queries, `back`/`forward`/`reload`, smart waits, `expectedOrigin` guards and dialog handling. It can also save a page as PDF, download files into a dated `Downloads\Browsen` folder, record the tab as video (`record`) and capture network calls with redacted bodies (`capture`). Videos are not masked: review them before sharing.
- **Privacy redaction and annotated screenshots (`browsen_screenshot`):** text and URL outputs are redacted by format. Screenshots mask sensitive page content by default. `annotate: true` labels elements with their `[eN]` references.
- **Permission levels and panic stop:** the extension menu sets the level (see below). `strict_read` mode exposes 17 tools including passive waterfall reads and `interactive` mode 31. **Parar ya** (`Alt+Shift+S`) aborts every run at once and keeps execution locked across restarts until the user resumes it.
- **Hand-over to a person (`browsen_handover`):** when the agent needs a manual step, such as signing in, Browsen shows a notification and a card in the page. A sign-in ends by itself once the tab leaves the sign-in pages. Browsen does not solve captchas.
- **Secrets the agent never sees:** an agent can copy an API key from a page into your project's `.env` file, type a key from that file into another site, and create accounts with a generated password that nobody sees. Passwords go to the Browsen vault and, optionally, to Bitwarden (unlock it once with `browsen bitwarden`). [Details](docs/agent-tools.md#secrets-and-new-accounts)
- **Tables, fields and reconciliation:** extracts HTML and ARIA tables for paging and querying (`browsen_query`), compares tables across tabs (`browsen_reconcile_preview`) and reads up to 30 labelled fields with checks for Spanish NIF, NIE, CIF, IBAN, dates and amounts (`browsen_extract_fields`).
- **Recipes:** record a task once and replay it with parameters. [Recipes](docs/agent-tools.md#mcp-tools) support resumable batches, schedules, final-page checks and repair of changed controls. Password fields are stored as secrets.

- **Batch reading and control flow.** Read up to 10 pages with `browsen_tree` and use a declarative `flow` for conditions, bounded loops and read retries.
- **Performance.** [Examples](docs/agent-tools.md#performance-examples) cover reversible CPU and network emulation, request waterfalls, heap changes, aggregate CSS coverage and versioned audits on compatible extensions.

## Permission levels

The extension menu offers four levels: **Read only**, **Ask for everything**, **Ask for sensitive steps** (the default) and **Don't ask**. Labels follow the browser language. When Browsen asks, answer **Allow** or **Cancel** in the notification or in the card on the page. The default level also asks before an agent opens an address that carries data to a new site, and a key from a `.env` file typed on a new site always asks, whatever the level. Local development sites on `localhost` skip the questions but still respect **Read only**.

In this guide `browsen` stands for `node ./packages/cli-mcp/dist/bin.js`, run from the project folder. `browsen permisos` shows the current level. `browsen permisos subir <level>` moves to a stricter level (`no_ask`, `ask_sensitive`, `ask_all`, `read_only`, in that order). Granting more permissions is only possible from the extension menu. When you schedule a recipe, Browsen asks whether it may run without asking at each step.

**Local risk of `no_ask`.** Only you can enable this level in the extension popup. Only `no_ask` allows the `eval` step. In `read_only`, `ask_all` and `ask_sensitive`, Browsen rejects it before CDP with `EVAL_REQUIRES_NO_ASK`, even on localhost.

Agent JavaScript runs without approval cards in agent-owned tabs in your normal Chrome or Brave session, with your signed-in accounts. It can read the DOM, use the tab’s session and send data from the page. Use `no_ask` only if you trust both the task and the pages you visit. Changing level (`modeEpoch`) or stopping with `Alt+Shift+S` or `browsen panic` immediately revokes permission. This cannot undo actions already taken.

## Supported browsers

- **Chromium (Chrome 132+ and Brave, MV3).** Full background automation uses eleven permissions (`debugger`, `nativeMessaging`, `tabs`, `tabGroups`, `downloads`, `webNavigation`, `storage`, `notifications`, `alarms`, `scripting`, `webRequest`) and access to http and https sites, which adds no install warning beyond the one `debugger` already shows. The unpacked build is in `packages/browser-extension/dist/chrome`.
- **Firefox (`browsen@browsen.dev`).** The popup shares counts of elements in the selected tab when the user asks for a summary. It uses `activeTab`, `scripting` and `nativeMessaging`, asks for consent before sending anything to the local host, and is not allowed in private windows. `npm run build` also builds `packages/browser-extension/dist/firefox`.

Chrome and Brave are the primary targets. Edge still needs independent validation.

## Quick start

Use **Node.js 24 LTS** with its bundled **npm**. Build locally without a store on Windows, macOS or Linux. macOS and Linux also need a C compiler at `/usr/bin/cc` (Xcode Command Line Tools, or `gcc`). The PowerShell example uses Windows. On macOS and Linux, register the host with the same installer from a shell using `node --input-type=module -e "import { installNativeHost } from './packages/native-host/dist/index.js'; await installNativeHost({chrome: process.argv[1]})" "$CHROME_ID"` after setting `CHROME_ID` to the unpacked extension ID.

1. Clone and build.

   ```powershell
   git clone https://github.com/gomez5757/browsen.git
   cd browsen
   npm ci
   npm run build
   ```

2. In Chrome, open `chrome://extensions`, enable **Developer mode** and choose **Load unpacked**. Select `packages/browser-extension/dist/chrome` and copy the extension's 32-character ID.
3. Register the native messaging host for your user account and paste the Chrome ID when prompted. The installer registers only the browsers you list. To use Browsen in Brave or Edge too, add `brave: '<id>'` or `edge: '<id>'` with the ID that browser shows.

   ```powershell
   $chromeId = (Read-Host 'Chrome extension ID').Trim()
   @'
   import { installNativeHost } from './packages/native-host/dist/index.js';
   await installNativeHost({
     chrome: process.argv[2],
     firefox: 'browsen@browsen.dev',
   });
   '@ | node --input-type=module - $chromeId
   if ($LASTEXITCODE -ne 0) { throw 'Native host installation failed.' }
   ```

   To undo the registration later, run `node ./packages/cli-mcp/dist/bin.js uninstall`. It keeps your data. Remove the extension itself from the browser.

4. Start the bridge at the repository root and leave it running.

   ```powershell
   node ./packages/cli-mcp/dist/bin.js daemon
   ```

   In another terminal, check the registration and wait until `status` lists `chrome`.

   ```powershell
   node ./packages/cli-mcp/dist/bin.js doctor chrome --extension-id $chromeId
   node ./packages/cli-mcp/dist/bin.js status
   ```

5. Connect your agent. `node ./packages/cli-mcp/dist/bin.js init claude-code --mode interactive` writes the MCP configuration, with `--dry-run` for a preview and `--undo` to revert it. It also takes `codex`, `cursor`, `paseo`, `t3-code`, `opencode` or `antigravity`. Without `--mode interactive` the agent only gets the reading tools and cannot open pages.

   In one interactive MCP session, call `browsen_open` with `{"url":"https://example.com/","space":"quickstart"}`. Pass the returned `id` as `tabId` to `browsen_tree`, then call `browsen_space_close` with `{"space":"quickstart"}`. Reconnecting starts a new session and invalidates previous cursors.

## CLI and MCP server

Browser actions require protocol v3 with `ownership-v1`. Each standalone CLI invocation starts a new connection. Use one interactive MCP session for multiple calls on the same tab. Status and emergency stop remain available with older daemons.

```sh
# Start the stdio MCP server (strict_read by default)
node ./packages/cli-mcp/dist/bin.js mcp
node ./packages/cli-mcp/dist/bin.js mcp --mode interactive

# Check the native host and the bridge
node ./packages/cli-mcp/dist/bin.js doctor chrome
node ./packages/cli-mcp/dist/bin.js status

# Preview extension setup without changing profiles
node ./packages/cli-mcp/dist/bin.js setup --browser chrome,brave --dry-run --json

# Inspect the offline update options for an existing Windows installation
node ./packages/cli-mcp/dist/bin.js update --help

# Sign in to a site with a saved account, and list password managers
node ./packages/cli-mcp/dist/bin.js login <url> --browser=chrome
node ./packages/cli-mcp/dist/bin.js auth providers

# Emergency stop
node ./packages/cli-mcp/dist/bin.js panic
```

Run `setup --help` for profile selection, pairing and optional client configuration. If `doctor --json` returns `HOST_MISSING`, complete native host registration as described above before retrying. Setup handles the extension and client. Use `update --dry-run` with an offline update and an independently verified digest before applying it. Use `update --resume` on its own to recover an interrupted update.

### Limit the sites agents can use

`browsen sites list` shows your rules. `browsen sites block example.es` blocks a host, `browsen sites allow 'https://sede.example.es'` allows one origin and `browsen sites allow '*.example.es'` allows its subdomains. `browsen sites remove <pattern>` removes a rule. Blocks take priority, and adding any allow rule limits browsing to matching sites. Rules live in `sites.json` in the daemon data directory (`%LOCALAPPDATA%\Browsen` on Windows) and apply while Browsen runs. See the [site policy contract](docs/agent-tools.md#site-policy).

## Activity log

In Chrome and Brave, open the Browsen menu and choose **View log**. The viewer shows today's activity and lets you pick another day. Each entry has the local time, browser, site, action, result and duration. Sensitive actions also keep masked screenshots from before and after.

`browsen registro` prints the log in the terminal, and `browsen registro YYYY-MM-DD` prints a given day. The daemon stores the log in `%LOCALAPPDATA%\Browsen\registro` and deletes entries and screenshots older than 90 days. It includes recipe recordings and scheduled runs. For typed text it only keeps the number of characters, and for sensitive actions it adds the name of the button.

## Store packages

`npm run package:stores` builds reproducible packages in `dist/releases` (`browsen-chrome-mv3.zip`, `browsen-firefox-amo.xpi`, `browsen-amo-source.zip` and `SHA256SUMS.txt`). `npm run audit:stores` checks them.

## Repository layout

| Workspace | Description |
| --- | --- |
| [`packages/core-protocol`](packages/core-protocol) | Shared Zod schemas, authority modes and runtime-free extension helpers. |
| [`packages/browser-extension`](packages/browser-extension) | Chrome MV3 and Firefox extensions, popup, log viewer, 25 locales and build scripts. |
| [`packages/native-host`](packages/native-host) | Native messaging host and its browser registration installer. |
| [`packages/browser-drivers`](packages/browser-drivers) | Browser drivers and authority guards. |
| [`packages/relay-bridge`](packages/relay-bridge) | Local daemon: authentication, data scrubbing, tables, reconciliation, password managers, secrets, recipes and the activity log. |
| [`packages/cli-mcp`](packages/cli-mcp) | `browsen` CLI and MCP stdio server. |
| [`cloud-relay`](cloud-relay) | Experimental end-to-end encrypted relay worker for remote access. No Browsen package connects to it yet. |
| [`bench-fixtures`](bench-fixtures) | Local HTML fixtures for tests and performance checks. |
| [`web-landing`](web-landing) | Static site, reconciliation demo and privacy policy (ES/EN). |

## Documentation

- [Agent tools, spaces, actions and MCP reference](docs/agent-tools.md)
- [Chrome Web Store review notes and permission justifications](docs/store-submission/chrome-web-store.md)
- [Firefox AMO rebuild and data declaration notes](docs/store-submission/firefox-amo.md)
- [License and third-party inventory](docs/store-submission/license-inventory.md)
- [Security policy](SECURITY.md), [Contributing](CONTRIBUTING.md) and [Code of Conduct](CODE_OF_CONDUCT.md)
- Privacy policy in [English](web-landing/privacy-en.html) and [Spanish](web-landing/privacy.html)

## License and upstream attribution

Licensed under the **MIT License**. See [`LICENSE`](LICENSE).

Browsen is forked from [`remorses/playwriter`](https://github.com/remorses/playwriter) (`0.13.0`, commit `c79904459577fd187b9a0b48485c8a35abc32a0c`), Copyright (c) 2026 Tommy D. Rossi. Upstream notices are kept in [`LICENSE`](LICENSE) and [`NOTICE-UPSTREAM-MIT.txt`](NOTICE-UPSTREAM-MIT.txt).
