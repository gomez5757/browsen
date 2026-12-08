import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Grant } from '@browsen/core-protocol';
import fc from 'fast-check';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Guardian } from '../src/guardian/engine.js';
import type { BridgeActionKind } from '../src/guardian/engine.js';
import { GrantStore } from '../src/security/grant-store.js';
import { createDpapiCodec } from '../src/security/dpapi.js';

let directory: string;
let store: GrantStore;
let path: string;
const codec = createDpapiCodec({ testMode: true });
beforeEach(() => {
  directory = mkdtempSync(fileURLToPath(new URL('./.grant-test-', import.meta.url)));
  path = join(directory, 'store.json');
  store = new GrantStore(path, codec);
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const principal = { clientId: 'client', deviceId: 'device' };
const document = { profileId: 'profile', tabId: 3, documentId: 'doc', frameId: 0, generation: 1 };
const origin = 'https://shop.test';
const live = { principal, origin, document, connection: 'local' as const, diagnosticConsent: false, testProfile: false };
const request = { principal, origin, document, grantId: 'grant' };
const element = { ref: '@e1', document };

function setup(mode: Grant['mode'], options = {}) {
  const grant: Grant = {
    ...principal, id: 'grant', profileId: document.profileId, tabId: document.tabId,
    origin, mode, policyVersion: 'v1', revocable: true, expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  store.add(grant);
  const guardian = new Guardian(store, {
    policyVersion: 'v1', blockedDomains: ['vault.test', 'bank.test'],
    allowedActions: () => new Set<BridgeActionKind>(['snapshot', 'payment', 'cookie_delete', 'raw_cdp', 'navigate']),
    cancelQueues: () => {}, ...options,
  });
  return { guardian, grant };
}

it('strict read allows a matching snapshot and denies every active verb', () => {
  const { guardian } = setup('strict_read');
  expect(guardian.authorize({ ...request, action: { kind: 'snapshot' } }, live).decision).toBe('allow');
  const actions = [
    { kind: 'click', element }, { kind: 'fill', element, text: 'a' }, { kind: 'fill_pii', element, piiRef: 'a' },
    { kind: 'type' }, { kind: 'navigate', url: origin }, { kind: 'scroll', deltaX: 0, deltaY: 1 },
    { kind: 'scroll_active' }, { kind: 'fetch_in_session', url: origin }, { kind: 'webmcp_call', tool: 'a' },
    { kind: 'clipboard_write', text: 'a' }, { kind: 'cookie_delete' }, { kind: 'raw_cdp' }, { kind: 'eval' },
  ];
  for (const action of actions) expect(guardian.authorize({ ...request, action }, live).decision, action.kind).toBe('deny');
});

it('requires an authenticated principal and the current document', () => {
  const { guardian } = setup('strict_read');
  const input = { ...request, action: { kind: 'snapshot' } };
  expect(guardian.authorize(input, { ...live, principal: { ...principal, clientId: 'other' } }).decision).toBe('deny');
  expect(guardian.authorize(input, { ...live, document: { ...document, documentId: 'other' } })).toEqual({
    decision: 'deny', code: 'STALE_REF',
  });
});

it('blocks privileged schemes and configured domains even when granted', () => {
  const { guardian, grant } = setup('interactive');
  for (const target of ['chrome://settings', 'about:blank', 'file:///tmp/test', 'https://sub.bank.test', 'https://vault.test.']) {
    const id = grant.id + target;
    if (target.startsWith('https:')) store.add({ ...grant, id, origin: target });
    expect(guardian.authorize({ ...request, origin: target, grantId: id, action: { kind: 'snapshot' } },
      { ...live, origin: target }).decision).toBe('deny');
  }
});

it('permits diagnostics only with fresh local test-profile consent', () => {
  const { guardian } = setup('advanced_diagnostic');
  const input = { ...request, action: { kind: 'raw_cdp' } };
  const trusted = { ...live, diagnosticConsent: true, testProfile: true };
  expect(guardian.authorize(input, trusted).decision).toBe('allow');
  for (const context of [live, { ...trusted, connection: 'remote' as const }, { ...trusted, testProfile: false }]) {
    expect(guardian.authorize(input, context).decision).toBe('deny');
  }
});

it('cancels queued work and persists revoked IDs across guardian/store reload', async () => {
  const cancelQueues = vi.fn();
  const { guardian, grant } = setup('strict_read', { cancelQueues });
  store.add({ ...grant, id: 'other' });
  await guardian.triggerPanic();
  expect(cancelQueues).toHaveBeenCalledOnce();
  const reloaded = new GrantStore(path, codec);
  expect(reloaded.isRevoked(grant.id)).toBe(true);
  expect(reloaded.isRevoked('other')).toBe(true);
  expect(() => reloaded.add(grant)).toThrow('already been used');
  const restarted = new Guardian(reloaded, {
    policyVersion: 'v1', allowedActions: () => new Set(), cancelQueues: () => {},
  });
  expect(restarted.authorize({ ...request, action: { kind: 'snapshot' } }, live)).toEqual({
    decision: 'deny', code: 'GRANT_REVOKED',
  });
});

it('binds approval to the exact transaction and consumes it when used', () => {
  const options = { policyVersion: 'v1' };
  const { guardian } = setup('interactive', options);
  const amount = { raw: '2.00', type: 'money', value: '200', currency: 'EUR', scale: 2 };
  const action = { kind: 'payment', element, amount, recipient: 'recipient' };
  const input = { ...request, action };
  const expiresAt = Date.now() + 30_000;
  const id = guardian.createApproval(input, expiresAt);
  expect(guardian.verifyApproval(id, input, expiresAt)).toBe(true);
  const variants = [
    { ...input, principal: { ...principal, clientId: 'other' } },
    { ...input, document: { ...document, tabId: 4 } },
    { ...input, document: { ...document, documentId: 'next' } },
    { ...input, origin: 'https://other.test' },
    { ...input, action: { kind: 'send', element, recipient: action.recipient } },
    { ...input, action: { ...action, amount: { ...amount, value: '201' } } },
  ];
  for (const changed of variants) expect(guardian.verifyApproval(id, changed, expiresAt)).toBe(false);
  expect(guardian.verifyApproval(id, input, expiresAt + 1)).toBe(false);
  fc.assert(fc.property(fc.uuid(), recipient => {
    expect(guardian.verifyApproval(id, { ...input, action: { ...action, recipient } }, expiresAt)).toBe(false);
  }));
  const other = new Guardian(store, { ...options, policyVersion: 'v2',
    allowedActions: () => new Set(['payment']), cancelQueues: () => {} });
  expect(other.verifyApproval(id, input, expiresAt)).toBe(false);
  expect(guardian.authorize(input, live, { id, expiresAt }).decision).toBe('allow');
  expect(guardian.authorize(input, live, { id, expiresAt }).decision).toBe('handover_required');
});

it('requires a distinct one-use local confirmation for bulk cookie deletion', () => {
  const { guardian } = setup('interactive');
  const input = { ...request, action: { kind: 'cookie_delete' } };
  const expiresAt = Date.now() + 20_000;
  const id = guardian.createApproval(input, expiresAt);
  expect(guardian.authorize(input, live, { id, expiresAt }).decision).toBe('handover_required');
  const local = { id: guardian.createBulkCookieConfirmation(input, expiresAt), expiresAt };
  expect(guardian.authorize(input, live, local).decision).toBe('allow');
  expect(guardian.authorize(input, live, local).decision).toBe('handover_required');
});

it.runIf(process.platform === 'win32')('encrypts and decrypts with Windows CurrentUser DPAPI', () => {
  const dpapi = createDpapiCodec();
  const clear = Buffer.from('canary-dpapi-$');
  const encrypted = dpapi.protect(clear);
  expect(encrypted.includes(clear)).toBe(false);
  expect(dpapi.unprotect(encrypted)).toEqual(clear);
}, 20_000);
