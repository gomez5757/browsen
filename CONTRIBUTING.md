# Contributing to Browsen

Use Windows for the full suite, including native-host and local IPC tests. Install Git and Node.js 24 LTS with its bundled npm. From a clean checkout, run these commands in order.

```powershell
git clone https://github.com/gomez5757/browsen.git
cd browsen
npm ci
npm run build
npm run typecheck
npm test
```

- Keep browser automation in the background. Opening, reading or acting on an agent tab must preserve the active tab and window focus. Explicit user handover requires user action.
- Use synthetic data throughout issues, patches, fixtures, logs and screenshots. Keep credentials, actual email or street addresses, personal paths and real client names out of every contribution.
- Preserve [LICENSE](LICENSE) and [NOTICE-UPSTREAM-MIT.txt](NOTICE-UPSTREAM-MIT.txt) in source and distributed archives.
- Open a GitHub issue for bugs or proposals and describe how you verified a pull request. Follow [SECURITY.md](SECURITY.md) to report security vulnerabilities.

Token benchmark: `npm run bench:tokens`.

## Optional store packaging for future distribution

Before you build a store package, run `npm run build`, `npm run typecheck` and `npm test`. Do not submit a package that fails the audit.

```powershell
npm run package:stores
npm run audit:stores
```
