import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildPermissionRules } from '../src/mv3/permission-rules-data.js';

vi.unmock('../src/mv3/permission-rules.js');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('permission-rules loader', () => {
  it('loads rules only from packaged mv3/permissions-rules.json, caches, retries on failure, and fails closed', async () => {
    const { ensurePermissionRules, getPermissionRules } = await import('../src/mv3/permission-rules.js');
    expect(() => getPermissionRules()).toThrow('PERMISSION_RULES_MISSING');

    const getURL = vi.fn((path: string) => `chrome-extension://browsen/${path}`);
    const payload = buildPermissionRules();
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce({ json: async () => ({ delicate: 'only-one' }) })
      .mockResolvedValueOnce({ json: async () => payload });
    vi.stubGlobal('chrome', { runtime: { getURL } });
    vi.stubGlobal('fetch', fetchMock);

    await expect(ensurePermissionRules()).rejects.toThrow('PERMISSION_RULES_MISSING');
    await expect(ensurePermissionRules()).rejects.toThrow('PERMISSION_RULES_MISSING');
    const loaded = await ensurePermissionRules();
    expect(loaded.delicate.test('delete')).toBe(true);
    expect(loaded.permanentDelete.test('borrar cuenta')).toBe(true);
    expect(getPermissionRules()).toBe(loaded);

    await expect(ensurePermissionRules()).resolves.toBe(loaded);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenLastCalledWith('chrome-extension://browsen/mv3/permissions-rules.json');
  });
});
