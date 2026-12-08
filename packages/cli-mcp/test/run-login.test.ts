import { readFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { requestBridge } from '../src/bridge.js';
import { main as login } from '../src/login.js';
import { exec, main as run } from '../src/run.js';

vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  readFile: vi.fn(),
}));
vi.mock('../src/bridge.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/bridge.js')>(),
  requestBridge: vi.fn(),
}));

afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([['brave', 'brave'], [undefined, 'edge']])('routes browser %s at the top level', async (browser, expected) => {
  vi.stubEnv('BROWSEN_BROWSER', 'edge');
  vi.mocked(readFile).mockResolvedValue(JSON.stringify({ tabId: 7, browser }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  await run(['browsen_tree', 'args.json']);
  expect(requestBridge).toHaveBeenCalledExactlyOnceWith({
    type: 'cli:tool', name: 'browsen_tree', arguments: { tabId: 7 }, mode: 'strict_read', browser: expected,
  });
});

it.each([['--browser=chrome', '--browser=brave'], ['--browser='], ['--browser=other'], ['--browser=firefox']])(
  'rejects invalid browser flags %s before calling the bridge', async (...flags) => {
    await expect(exec(['tab.snapshot', ...flags])).rejects.toThrow(/un solo navegador/);
    expect(requestBridge).not.toHaveBeenCalled();
  },
);

it.each([['--browser=chrome', '--browser=chrome'], ['--browser=']])(
  'rejects invalid login browser flags %s before calling the bridge', async (...flags) => {
    await expect(login(['https://example.test', ...flags])).rejects.toThrow(/Uso: browsen login/);
    expect(requestBridge).not.toHaveBeenCalled();
  },
);

it('prints handover_required and exits with status 2', async () => {
  const previous = process.exitCode;
  const outcome = { status: 'handover_required', reason: 'captcha' };
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.mocked(requestBridge).mockResolvedValue(outcome);
  try {
    await login(['https://example.test']);
    expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify(outcome, null, 2));
    expect(process.exitCode).toBe(2);
  } finally {
    process.exitCode = previous;
  }
});
