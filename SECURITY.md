# Security policy

| Component | Supported version |
| --- | --- |
| Browsen Node.js packages and CLI | 0.3.0 |
| Chrome and Firefox extensions | 0.14.0 |

Report vulnerabilities privately with [GitHub's Report a vulnerability form](https://github.com/gomez5757/browsen/security/advisories/new). Include affected versions, the impact and minimal steps using synthetic data. Keep vulnerability details and personal or sensitive data out of issues and pull requests.

The browser bridge runs locally over a Windows named pipe or a local socket on macOS and Linux, with no network port and no telemetry. Only processes of the same OS user that hold the bridge key can connect. `strict_read` and `interactive` are modes the MCP client asks for: they keep an agent's tool list small, but they are not a barrier against other programs of the same user, which could start `interactive` themselves. Browsen agents can only access background tabs created and owned by their own session. Knowing a `tabId` or space name grants no access to personal tabs or another session’s tabs. **Parar ya** stops active requests and blocks new ones until the user resumes from the popup.

Install local builds from trusted source and register only the unpacked extension IDs you control. Chrome and Brave are the primary targets. Edge awaits independent validation and the Firefox summary has limited permissions.

Session ownership applies to each of up to ten pages in a batch. Declarative `flow` keeps the same permissions as individual steps. Only `interactive` can start CSS profiling or change CPU and network settings. Emulation is restored after the call, but requests already sent and timeouts cannot be undone. Treat waterfall timings, heap deltas, aggregate CSS usage and versioned audit evidence as potentially sensitive site data.

The extension menu sets the permission level. The default, **Preguntar lo delicado**, asks before:

- form submissions, uploads and buttons or links whose name means sending, paying, buying, deleting, signing, confirming, authorising, publishing, transferring or similar, in the common European languages;
- opening an address on another site that carries data in its query, fragment or a long path segment, once per site until the extension restarts;
- typing a key from a `.env` file on a site where that key was never typed before. This one asks at every level, including **No preguntar** and scheduled recipes.

Approvals come from a Browsen notification or from a card drawn in the page. The card only accepts a real click once the browser guarantees, through IntersectionObserver v2, that the button has been fully visible and uncovered for half a second, so a page cannot hide it under a decoy. A local activity log keeps each tool call for 90 days, with masked before and after captures of delicate steps. `browsen sites` can block or allow web origins, and blocks take priority.

**Local risk of `no_ask`.** Only the user can enable this level in the extension popup. Only `no_ask` permits the `eval` step. In `read_only`, `ask_all` and `ask_sensitive`, Browsen rejects it before CDP with `EVAL_REQUIRES_NO_ASK`, even on localhost.

`free-js.ts` sends agent JavaScript to the page via CDP `Runtime.evaluate` without approval cards. Agent-owned tabs share your normal Chrome or Brave session and signed-in accounts. Code can access the DOM, act through the tab’s session and send data from the page before any output masking. Use `no_ask` only if you trust both the task and the pages you visit. Changing level (`modeEpoch`) or using `Alt+Shift+S` or `browsen panic` immediately revokes permission. Revocation cannot recall data already sent or undo page effects.

Text read from web pages is untrusted. The MCP server tells the client so when it starts, and it escapes `<` and `>` in page results so a page cannot fake a tag or a system message. This lowers the risk of prompt injection but cannot remove it: keep the default permission level when agents read sites you do not trust.

API keys copied from a page go to a project `.env` file and the agent never receives their value; that file is plain text, so keep it out of git. Browsen remembers the sites each key was typed on in `~/.browsen/secret-sites.json`. New account passwords are generated and saved in the Browsen vault, which uses per-user DPAPI protection on Windows, the keychain on macOS and libsecret on Linux, and optionally in Bitwarden. Captured values are redacted from every later reply and log line.
