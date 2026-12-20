# Security policy

| Component | Supported version |
| --- | --- |
| Browsen Node.js packages and CLI | 0.2.0 |
| Chrome and Firefox extensions | 0.13.0 |

Report vulnerabilities privately with [GitHub's Report a vulnerability form](https://github.com/gomez5757/browsen/security/advisories/new). Include affected versions, the impact and minimal steps using synthetic data. Keep vulnerability details and personal or sensitive data out of issues and pull requests.

The browser bridge runs locally over a Windows named pipe, with no network port and no telemetry. Only processes of the same Windows user that hold the bridge key can connect. `strict_read` and `interactive` are modes the MCP client asks for: they keep an agent's tool list small, but they are not a barrier against other programs of the same user, which could start `interactive` themselves. Agents work only in tabs they opened, inside their own `Browsen · <space>` tab groups; a user tab is touched only when the agent names it by `tabId`. **Parar ya** stops active requests and blocks new ones until the user resumes from the popup.

The extension menu sets the permission level. The default, **Preguntar lo delicado**, asks before:

- form submissions, uploads and buttons or links whose name means sending, paying, buying, deleting, signing, confirming, authorising, publishing, transferring or similar, in the common European languages;
- opening an address on another site that carries data in its query, fragment or a long path segment, once per site until the extension restarts;
- typing a key from a `.env` file on a site where that key was never typed before. This one asks at every level, including **No preguntar** and scheduled recipes.

Approvals come from a Browsen notification or from a card drawn in the page. The card only accepts a real click once the browser guarantees, through IntersectionObserver v2, that the button has been fully visible and uncovered for half a second, so a page cannot hide it under a decoy. A local activity log keeps each tool call for 90 days, with masked before and after captures of delicate steps. `browsen sites` can block or allow web origins, and blocks take priority.

Text read from web pages is untrusted. The MCP server tells the client so when it starts, and it escapes `<` and `>` in page results so a page cannot fake a tag or a system message. This lowers the risk of prompt injection but cannot remove it: keep the default permission level when agents read sites you do not trust.

API keys copied from a page go to a project `.env` file and the agent never receives their value; that file is plain text, so keep it out of git. Browsen remembers the sites each key was typed on in `~/.browsen/secret-sites.json`. New account passwords are generated and saved in the Browsen vault, which uses per-user Windows DPAPI protection, and optionally in Bitwarden. Captured values are redacted from every later reply and log line.
