import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const root = new URL('../../../', import.meta.url);

test('the store CLI audits MV3 sources and both real extension builds', () => {
  const report = execFileSync(process.execPath, ['scripts/release/audit-stores.mjs'], {
    cwd: fileURLToPath(root), encoding: 'utf8',
  });
  expect(report).toMatch(/^mv3\s+PASS\s+Agent JavaScript origin/m);
  for (const browser of ['chrome', 'firefox']) {
    for (const check of ['Manifest permission allowlist', 'Remote executable URLs', 'eval() or new Function()']) {
      expect(report.split('\n').some(row => row.startsWith(browser + ' ') && row.includes('PASS') && row.includes(check))).toBe(true);
    }
  }
}, 20_000);

test.each(['README.md', 'SECURITY.md'])('%s explains the local risk of agent JavaScript', name => {
  const doc = readFileSync(new URL(name, root), 'utf8');
  const warning = doc.match(/\*\*Local risk of [^\n]+\r?\n\r?\n[^\n]+/)?.[0] ?? '';
  for (const term of ['no_ask', 'popup', 'eval', 'read_only', 'ask_all', 'ask_sensitive', 'before CDP',
    'EVAL_REQUIRES_NO_ASK', 'agent-owned tabs', 'Chrome or Brave', 'signed-in accounts', 'without approval cards',
    'DOM', 'session', 'send data from the page', 'trust both the task and the pages', 'modeEpoch',
    'Alt+Shift+S', 'browsen panic', 'immediately revokes']) {
    expect(warning.toLowerCase()).toContain(term.toLowerCase());
  }
});
