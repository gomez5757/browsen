# Browsen licence inventory

## MIT-licensed source and packages

Every package and workspace in this repository (`packages/*`, `cloud-relay`, `bench-fixtures`, and `web-landing`) is MIT-licensed (`LICENSE`). Builds for optional future store distribution (`packages/browser-extension/dist/chrome` and `packages/browser-extension/dist/firefox`) carry both `LICENSE` and `NOTICE-UPSTREAM-MIT.txt`.

| Package or component | Licence |
| --- | --- |
| `packages/core-protocol` | MIT. Shared protocol schemas and runtime-free extension helpers. |
| `packages/browser-extension` | MIT. Chrome MV3 and Firefox AMO browser extension builds, with `LICENSE` and `NOTICE-UPSTREAM-MIT.txt`. |
| `packages/native-host` | MIT. Local native messaging host and browser registration installer. |
| `packages/browser-drivers` | MIT. Browser drivers and authority guards. |
| `packages/relay-bridge` | MIT. Local supervision daemon, Guardian, PII scrubbing, table engine, reconciliation, recipes, activity log, secret and password handling, and panic stop. |
| `packages/cli-mcp` | MIT. `browsen` CLI and MCP stdio server. |
| `cloud-relay` | MIT. Optional encrypted relay worker. |
| `bench-fixtures` | MIT. Local synthetic HTML fixture suite for testing and performance verification (excluded from store packages). |
| `web-landing` | MIT. Static landing page, interactive reconciliation demo, and privacy policy (ES/EN). |

Before distributing any packaged artefact, preserve `LICENSE`, `NOTICE-UPSTREAM-MIT.txt`, and third-party dependency notices where applicable.

## Upstream attribution

Browsen is based on `remorses/playwriter` 0.13.0, commit `c79904459577fd187b9a0b48485c8a35abc32a0c`, with upstream extension 0.0.180. Copyright (c) 2026 Tommy D. Rossi, MIT. Include `NOTICE-UPSTREAM-MIT.txt` with copies or substantial portions of upstream code. [Pinned Playwriter source](https://github.com/remorses/playwriter/tree/c79904459577fd187b9a0b48485c8a35abc32a0c)

## Third-party distribution notes

| Dependency | Review |
| --- | --- |
| Zod | MIT. Chrome MV3 bundles zero-dependency schema validators from `@browsen/core-protocol/extension` and contains 0 bytes of Zod, so its ZIP needs no `LICENSE-ZOD.txt`. The Node.js packages use Zod, and `package-lock.json` supplies the exact Zod pin for the AMO source archive. `chrome-no-jit.mjs` remains a Chrome build guard. [Zod licence](https://github.com/colinhacks/zod/blob/main/LICENSE) |
| Vitest | MIT. Development and test dependency. If redistributed, preserve its notice and review the locked transitive dependencies. [Vitest licence](https://github.com/vitest-dev/vitest/blob/main/LICENSE) |
| Playwright and Patchright | Not used. No package in this repository imports or depends on them. |
| FFmpeg | Terms depend on the distributed build. Standard FFmpeg is LGPL-2.1-or-later, and enabling GPL components changes the applicable terms. Review the exact binary, build flags, external codecs, corresponding source and redistribution terms before shipping it. The store archives contain no FFmpeg binary. [FFmpeg legal checklist](https://ffmpeg.org/legal.html) |
| TypeScript | Apache-2.0. Used to build the protocol from the AMO source archive and installed by the reviewer from the pinned npm registry dependency. [TypeScript licence](https://github.com/microsoft/TypeScript/blob/main/LICENSE.txt) |
| rolldown | MIT. Development dependency that bundles the Chrome service worker in `scripts/build-chrome.mjs`. |
| `@types/node`, `@types/chrome`, fast-check | MIT. Development and test only; not shipped. |
