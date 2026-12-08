import type { Grant } from '../../core-protocol/src/index.js';
import { describe, expect, it, vi } from 'vitest';
import { Lifecycle } from '../src/mv3/lifecycle.js';

const grant: Grant = {
  id: 'grant-1', clientId: 'client-1', deviceId: 'device-1', profileId: 'profile-1', tabId: 17,
  origin: 'https://example.test', mode: 'interactive', expiresAt: '2030-01-01T00:00:00Z',
  revocable: true, policyVersion: 'policy-1',
};

function setup() {
  const tabs = {
    saveOriginal: vi.fn(async () => {}),
    forgetOriginal: vi.fn(async () => {}),
    setAutoDiscardable: vi.fn(async () => {}),
  };
  return { lifecycle: new Lifecycle(tabs), tabs };
}

describe('tab authority', () => {
  it('keeps the first original across bounded restore failures and retries before a new grant', async () => {
    const { lifecycle, tabs } = setup();
    await lifecycle.grant(grant, true);
    for (let attempt = 0; attempt < 3; attempt++) {
      tabs.setAutoDiscardable.mockRejectedValueOnce(new Error('Tab busy'));
    }
    await expect(lifecycle.release(17, 'release')).rejects.toThrow('Tab restoration failed');
    expect(tabs.setAutoDiscardable.mock.calls).toEqual([[17, false], [17, true], [17, true], [17, true]]);
    expect(tabs.forgetOriginal).not.toHaveBeenCalled();
    await expect(lifecycle.grant({ ...grant, id: 'next' }, false, true)).resolves.toBe(false);
    expect(tabs.saveOriginal).toHaveBeenCalledExactlyOnceWith(17, true);
    await expect(lifecycle.restore(17)).resolves.toBe(true);
    await expect(lifecycle.grant({ ...grant, id: 'next' }, true, true)).resolves.toBe(true);
    expect(tabs.saveOriginal.mock.calls).toEqual([[17, true], [17, true]]);
  });

  it('restores the original flag and requires fresh consent after a user detach', async () => {
    const { lifecycle, tabs } = setup();
    await lifecycle.grant(grant, true);
    const ref = lifecycle.commit(17, 0, 'doc')!;
    await lifecycle.release(17, 'canceled_by_user');
    expect(tabs.setAutoDiscardable.mock.calls).toEqual([[17, false], [17, true]]);
    expect(lifecycle.checkReference(ref)).toBe('STALE_REF');
    expect(lifecycle.requiresConsent(17)).toBe(true);
    expect(await lifecycle.grant(grant, true)).toBe(false);
    expect(await lifecycle.grant({ ...grant, id: 'grant-2' }, true, true)).toBe(true);
    expect(lifecycle.requiresConsent(17)).toBe(false);
  });

  it('forgets a closed tab and its journal without updating the missing tab', async () => {
    const { lifecycle, tabs } = setup();
    await lifecycle.grant(grant, true);
    await lifecycle.release(17, 'target_closed');
    expect(lifecycle.grantFor(17)).toBeUndefined();
    expect(lifecycle.requiresConsent(17)).toBe(false);
    expect(tabs.setAutoDiscardable.mock.calls).toEqual([[17, false]]);
    expect(tabs.forgetOriginal).toHaveBeenCalledWith(17);
  });

  it('preserves a tab that was already non-discardable and leaves unrelated tabs alone', async () => {
    const { lifecycle, tabs } = setup();
    await lifecycle.release(19, 'release');
    await lifecycle.grant(grant, false);
    await lifecycle.release(17, 'release');
    expect(tabs.saveOriginal).toHaveBeenCalledWith(17, false);
    expect(tabs.setAutoDiscardable.mock.calls).toEqual([[17, false], [17, false]]);
  });
});

describe('document identity', () => {
  it('only tracks documents while a tab has a grant', async () => {
    const { lifecycle } = setup();
    expect(lifecycle.commit(17, 0, 'ungranted')).toBeUndefined();
    expect(lifecycle.current(17, 0)).toBeUndefined();

    await lifecycle.grant(grant, true);
    const document = lifecycle.commit(17, 0, 'granted')!;
    await lifecycle.release(17, 'release');

    expect(lifecycle.commit(17, 0, 'released')).toBeUndefined();
    expect(lifecycle.pageShow(17, 0, document.documentId, true)).toBeUndefined();
    expect(lifecycle.checkReference(document)).toBe('STALE_REF');
  });

  it('invalidates references on BFCache restore even when the document ID is unchanged', async () => {
    const { lifecycle } = setup();
    await lifecycle.grant(grant, true);
    const ref = lifecycle.commit(17, 0, 'doc-a')!;
    expect(lifecycle.pageShow(17, 0, 'doc-a', false)).toBeUndefined();
    expect(lifecycle.pageShow(17, 0, 'doc-old', true)).toBeUndefined();
    expect(lifecycle.checkReference(ref)).toBeUndefined();
    const restored = lifecycle.pageShow(17, 0, 'doc-a', true)!;
    expect(restored.documentId).toBe(ref.documentId);
    expect(restored.generation).toBeGreaterThan(ref.generation);
    expect(lifecycle.checkReference(ref)).toBe('STALE_REF');
    expect(lifecycle.checkReference(restored)).toBeUndefined();
  });

  it('invalidates frame references on top-level navigation and rejects old or other profiles', async () => {
    const { lifecycle } = setup();
    await lifecycle.grant(grant, true);
    const top = lifecycle.commit(17, 0, 'doc-a')!;
    const child = lifecycle.commit(17, 1, 'doc-b')!;
    const next = lifecycle.commit(17, 0, 'doc-c')!;
    expect(lifecycle.checkReference(top)).toBe('STALE_REF');
    expect(lifecycle.checkReference(child)).toBe('STALE_REF');
    expect(lifecycle.checkReference({ ...next, profileId: 'other' })).toBe('STALE_REF');
  });

  it('refreshes only the restored child frame and clears all children on top-level restore', async () => {
    const { lifecycle } = setup();
    await lifecycle.grant(grant, true);
    const top = lifecycle.commit(17, 0, 'top')!;
    const child = lifecycle.commit(17, 1, 'child')!;
    const sibling = lifecycle.commit(17, 2, 'sibling')!;

    expect(lifecycle.pageShow(17, 1, sibling.documentId, true)).toBeUndefined();
    const restored = lifecycle.pageShow(17, 1, child.documentId, true)!;
    expect(restored).toMatchObject({ frameId: 1, documentId: child.documentId });
    expect(restored.generation).toBeGreaterThan(child.generation);
    expect(lifecycle.checkReference(child)).toBe('STALE_REF');
    expect(lifecycle.checkReference(restored)).toBeUndefined();
    expect(lifecycle.checkReference(sibling)).toBeUndefined();
    expect(lifecycle.checkReference(top)).toBeUndefined();

    expect(lifecycle.pageShow(17, 0, top.documentId, true)?.documentId).toBe(top.documentId);
    expect(lifecycle.checkReference(restored)).toBe('STALE_REF');
    expect(lifecycle.checkReference(sibling)).toBe('STALE_REF');
  });
});
