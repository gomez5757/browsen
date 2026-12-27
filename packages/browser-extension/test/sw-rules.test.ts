import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSwRules } from '../src/mv3/sw-data.js';

vi.unmock('../src/mv3/sw-rules.js');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('sw-rules loader', () => {
  it('loads static tables only from packaged mv3/sw-rules.json, caches, retries on failure, and fails closed', async () => {
    const { ensureSwRules, getSwRules } = await import('../src/mv3/sw-rules.js');
    expect(() => getSwRules()).toThrow('SW_RULES_MISSING');

    const getURL = vi.fn((path: string) => `chrome-extension://browsen/${path}`);
    const payload = buildSwRules();
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce({ json: async () => ({ roles: {} }) })
      .mockResolvedValueOnce({ json: async () => payload });
    vi.stubGlobal('chrome', { runtime: { getURL } });
    vi.stubGlobal('fetch', fetchMock);

    await expect(ensureSwRules()).rejects.toThrow('SW_RULES_MISSING');
    await expect(ensureSwRules()).rejects.toThrow('SW_RULES_MISSING');
    const loaded = await ensureSwRules();
    expect(loaded.roles.button).toBe(1);
    expect(loaded.keys.Enter).toBe(13);
    expect(loaded.authHost.test('login.example.com')).toBe(true);
    expect(loaded.noiseFrame.test('https://googleads.g.doubleclick.net/pagead/ads?x=1')).toBe(true);
    expect(getSwRules()).toBe(loaded);

    await expect(ensureSwRules()).resolves.toBe(loaded);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenLastCalledWith('chrome-extension://browsen/mv3/sw-rules.json');
  });
});
