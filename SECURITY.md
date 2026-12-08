# Security policy

| Component | Supported version |
| --- | --- |
| Browsen Node.js packages and CLI | 0.1.0 |
| Chrome and Firefox extensions | 0.12.0 |

Report vulnerabilities privately with [GitHub's Report a vulnerability form](https://github.com/gomez5757/browsen/security/advisories/new). Include affected versions, the impact and minimal steps using synthetic data. Keep vulnerability details and personal or sensitive data out of issues and pull requests.

The default browser bridge runs locally with authenticated, role-bound IPC and no telemetry. Agents in `strict_read` can inspect redacted browser data. `interactive` enables actions within the authorised scope. Guardian grants limit access to user-authorised tabs and can expire or be revoked. **Parar ya** stops active requests and blocks new ones until the user resumes from the popup.

The extension menu sets the permission level. The default, **Preguntar lo delicado**, asks before form submissions, uploads and sensitive buttons. A local activity log keeps each tool call for 90 days, with masked before and after captures of delicate steps. `browsen sites` can block or allow web origins, and blocks take priority.

API keys copied from a page go to a project `.env` file and the agent never receives their value; that file is plain text, so keep it out of git. New account passwords are generated and saved in the Browsen vault, which uses per-user Windows DPAPI protection, and optionally in Bitwarden. Captured values are redacted from every later reply and log line.
