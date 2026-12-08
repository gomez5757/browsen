# Firefox Add-ons review

These instructions are for possible future AMO distribution. Browsen is currently distributed from source.

## Rebuild the unsigned extension

From a full repository checkout, run `npm ci`, `npm run build -w @browsen/core-protocol`, then `npm run build:firefox -w @browsen/browser-extension`. The root `npm run build` also builds Firefox.

Extract `browsen-amo-source.zip` into an empty directory and open a terminal at its root. Use Node.js 24.14.1 and npm 11.11.0, the toolchain used to verify this release. The lockfile pins the build dependencies and their integrities. The build needs npm registry access for dependency installation.

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm run build --workspace @browsen/core-protocol
node packages/browser-extension/scripts/build-firefox.mjs
```

The source archive exposes the Firefox build script directly. It includes both licence notices, which the build copies into the output. Recreate the unsigned XPI and compare its SHA-256 hash with the release.

```sh
node --input-type=module -e "import { writeFile } from 'node:fs/promises'; import { readTree, zip } from './scripts/release/zip.mjs'; await writeFile('browsen-firefox-amo.xpi', zip(await readTree('packages/browser-extension/dist/firefox')));"
```

For a temporary install, use **Load Temporary Add-on** in `about:debugging#/runtime/this-firefox` and select the rebuilt `manifest.json`. Use a Firefox version that meets the minimum in that manifest.

## Data collection and transmission

| Gecko declaration | What Firefox sends |
| --- | --- |
| Required `none` | Installation requires no data collection. |
| Optional `websiteContent` | Clicking **Compartir resumen** requests consent and counts main sections, headings, tables and lists in the selected tab. The outgoing snapshot contains the element categories and counts. |
| Optional `technicalAndInteraction` | A native messaging handshake sends protocol version bounds and capability lists. The host acknowledges receipt of the requested summary. |

The destination is the separately installed local native messaging host `com.browsen.native_host`. The manifest declares `incognito: "not_allowed"` and the popup also rejects private tabs at runtime. The popup checks the tab URL locally to verify the selection and document. The summary message contains counts and categories.

Declining consent prevents capture and native transmission. The popup calls `browser.permissions.contains` again immediately before the `port.postMessage` that sends the summary. The bridge validates `extension:firefox-structure`. The bridge temporarily holds the latest sanitized summary in memory, clears it on disconnect or Panic stop, and replies with `host:firefox-structure-received`. The popup disconnects the port after receiving that acknowledgment and then reports success.

For an end-to-end review, supply the local app and its setup instructions. The Windows installer registers `com.browsen.native_host` for the extension ID it is given. The Firefox extension ID is `browsen@browsen.dev`, set in `manifest.firefox.json`. With the host absent, exercise the failure path and confirm that the popup reports that delivery could not be confirmed.

[Firefox consent documentation](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/) · [AMO source submission](https://extensionworkshop.com/documentation/publish/source-code-submission/)

## Permissions

- `activeTab` and `scripting`: used only on the tab the user selects, and only after the user clicks the share button and grants consent.
- `nativeMessaging`: connects to `com.browsen.native_host` on the same computer.

## Licence and local operation

Browsen is MIT-licensed software, with no paid plans, paywalls, or subscriptions. Sharing the selected tab summary from Firefox sends data only to the separately installed local native messaging host on the user's computer.

[AMO add-on policies](https://extensionworkshop.com/documentation/publish/add-on-policies/)
