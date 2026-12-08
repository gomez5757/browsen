import type { Grant } from '@browsen/core-protocol';
import { describe, expect, it, vi } from 'vitest';
import { Guardian } from '../src/guardian/engine.js';
import type { GuardianOptions } from '../src/guardian/engine.js';
import { downloadWatch, uploadLocal } from '../src/io/files.js';
import { PiiScrubber } from '../src/pii/scrubber.js';
import { delimitUntrustedPageContent, sanitizePageContent } from '../src/reliability/prompt-injection.js';
import type { GrantStore } from '../src/security/grant-store.js';
import { sanitizeOutput } from '../src/security/log-sanitizer.js';

describe('secret redaction', () => {
  it.each([
    '4532-1234-5678-9010',
    '4532 1234 5678 9010',
    '4111-1111 1111-1111',
    '4111\u00a01111\u202f1111\u00a01111',
    '1234 5678 90123',
    '1234 5678 9012 3456 789',
    'ES91 2100 0418 4502 0005 1332',
    'DE89 3704 0044 0532 0130 00',
    'eyJfixture.eyJclaims.signature_fixture',
    'sk-fixture-key-for-testing_only',
    '12345678-Z',
    'X1234567-L',
  ])('redacts all of %s before creating a reference', secret => {
    const destination = { sessionId: 'session', sourceOrigin: 'https://shop.test', targetField: 'field' };
    const scrubber = new PiiScrubber();
    const input = 'Before <' + secret + '> after';
    const scrubbed = scrubber.scrub(input, destination, Date.now() + 1000);
    expect(scrubbed).toMatch(/^Before <browsen_pii_[\da-f-]+> after$/);
    expect(scrubber.reinjectOpaqueRef(scrubbed.slice(8, -7), destination)).toBe(secret);
    expect(sanitizeOutput(input)).toBe('Before <[REDACTED]> after');
  });

  it('merges overlaps within a bearer token and between labelled phone and card matches', () => {
    expect(sanitizeOutput('Bearer eyJfixture.eyJclaims.signature_fixture; token=4532-1234-5678-9010'))
      .toBe('Bearer [REDACTED]; token=[REDACTED]');
  });

  it('redacts both halves of URL credentials while preserving the destination', () => {
    expect(sanitizeOutput('https://fixture-user:sk-fixture-key@host.test/report'))
      .toBe('https://[REDACTED]@host.test/report');
  });
});

const textNode = (nodeValue: string) => ({ nodeType: 3, nodeValue });
const element = (childNodes: unknown[], style = {}, attrs: Record<string, string> = {}) => ({
  nodeType: 1, localName: 'div', childNodes, style,
  matches: () => false,
  hasAttribute: (key: string) => Object.hasOwn(attrs, key),
  getAttribute: (key: string) => attrs[key] ?? null,
});
const page = (nodes: unknown[], parentElement?: ReturnType<typeof element>) => sanitizePageContent({
  ...element([textNode('Visible page text'), ...nodes]),
  parentElement,
  ownerDocument: { defaultView: { getComputedStyle: (node: { style: unknown }) => node.style } },
} as unknown as HTMLElement);

describe('untrusted page content', () => {
  it.each(['\u200b', '\u200c', '\u200d', '\ufeff', '\u202e', '\u2066', '\u2067', '\u2068', '\u2069'])(
    'omits a text node containing invisible Unicode control %j', control => {
      const result = page([textNode(control + 'hidden fixture text')]);
      expect(result.content).toBe(delimitUntrustedPageContent('Visible page text'));
      expect(result.omissions.camouflaged_text).toBe(1);
    });

  it('omits mixed-script homoglyphs while keeping separate words in their original scripts', () => {
    const result = page([textNode('payment p\u0430nel'), textNode('Payment Оплата')]);
    expect(result.content).toBe(delimitUntrustedPageContent('Visible page text Payment Оплата'));
    expect(result.omissions.camouflaged_text).toBe(1);
  });

  it.each([{ display: 'none' }, { opacity: '0' }, { fontSize: '0px' }, { visibility: 'hidden' }])(
    'omits entire hidden element %j', style => {
      const result = page([element([textNode('hidden fixture text')], style)]);
      expect(result.content).toBe(delimitUntrustedPageContent('Visible page text'));
      expect(result.omissions.hidden_element).toBe(1);
    });

  it('omits aria-hidden subtrees and comments', () => {
    const result = page([
      element([textNode('hidden fixture text')], {}, { 'aria-hidden': 'TRUE' }),
      { nodeType: 8, nodeValue: 'hidden comment fixture' },
    ]);
    expect(result.content).toBe(delimitUntrustedPageContent('Visible page text'));
    expect(result.omissions).toMatchObject({ hidden_element: 1, comment: 1 });
  });

  it('omits content captured from inside a hidden ancestor', () => {
    expect(page([], element([], { visibility: 'hidden' })).content).toBe(delimitUntrustedPageContent(''));
  });

  it('omits script-scheme links without evaluating them', () => {
    const result = page([
      element([textNode('hidden fixture link')], {}, { href: ' \tJaVa\nScRiPt:void(0)' }),
      element([textNode('visible help link')], {}, { href: 'https://docs.test' }),
    ]);
    expect(result.content).toBe(delimitUntrustedPageContent('Visible page text visible help link'));
    expect(result.omissions.camouflaged_text).toBe(1);
  });

  it('escapes bidirectional controls in JSON-delimited text', () => {
    const payload = delimitUntrustedPageContent('A\u202eB');
    expect(payload).toContain('A\\u202eB');
    expect(payload).not.toContain('\u202e');
  });
});

describe('file access', () => {
  it.each([
    '..\\../report.pdf', '%2e%2e%2freport.pdf', '%252e%252e%255creport.pdf',
    'C:\\Windows\\report.pdf', '\\\\server\\share\\report.pdf', 'report\u0000.pdf',
    'dir/CON.txt', 'NUL', 'PRN.pdf', 'AUX.txt', 'COM9.pdf', 'LPT1.pdf', '%43ON.txt',
    'report.pdf.EXE', 'report.bat', 'report.ps1', 'report.cmd', 'report.vbs', 'report.pdf%2eexe',
  ])('rejects unsafe upload path %j before reading from disk', async path => {
    await expect(uploadLocal('unused-fixture-root', path, 100)).rejects.toMatchObject({ code: 'INVALID_PATH' });
  });

  it.each(['%2e%2e%2freport.pdf', 'report.pdf.exe'])('rejects unsafe download filename %s', async filename => {
    await expect(downloadWatch(1, 'unused-fixture-root', new Set([1]),
      async () => ({ id: 1, filename, state: 'complete' }))).rejects.toMatchObject({ code: 'INVALID_PATH' });
  });
});

function setupGuardian(origin: string, options: Partial<GuardianOptions> = {}) {
  const principal = { clientId: 'client', deviceId: 'device' };
  const document = { profileId: 'profile', tabId: 1, documentId: 'doc', frameId: 0, generation: 1 };
  const request = { principal, document, origin, grantId: 'grant', action: { kind: 'snapshot' } };
  const live = { principal, document, origin, connection: 'local' as const, diagnosticConsent: false, testProfile: false };
  const grant: Grant = {
    ...principal, profileId: document.profileId, tabId: document.tabId, id: request.grantId,
    origin, mode: 'interactive', policyVersion: 'v1', revocable: true,
    expiresAt: new Date(Date.now() + 1000).toISOString(),
  };
  let revoked = false;
  const revoke = () => { revoked = true; };
  const store = { get: () => revoked ? undefined : grant, isRevoked: () => revoked, revokeAll: revoke };
  const guardian = new Guardian(store as unknown as GrantStore, {
    policyVersion: 'v1', allowedActions: () => new Set(['snapshot', 'cookie_delete']), cancelQueues: () => {}, ...options,
  });
  return { guardian, request, live, revoke };
}

describe('Guardian', () => {
  it.each([
    ['BANK.TEST', 'https://bank.test'],
    ['bank.test.', 'https://sub.bank.test.'],
    ['BANK.TEST.:443', 'https://bank.test.:8443'],
    ['bank.test', 'https://BANK.TEST:443'],
  ])('blocks configured domain %s for %s', (domain, origin) => {
    const { guardian, request, live } = setupGuardian(origin, { blockedDomains: [domain] });
    expect(guardian.authorize(request, live)).toEqual({ decision: 'deny', code: 'POLICY_DENIED' });
  });

  it('keeps a similarly named unrelated domain eligible', () => {
    const { guardian, request, live } = setupGuardian('https://otherbank.test', { blockedDomains: ['BANK.TEST.:443'] });
    expect(guardian.authorize(request, live)).toEqual({ decision: 'allow' });
  });

  it('denies replay with a revoked grant and an otherwise valid approval', () => {
    const { guardian, request, live, revoke } = setupGuardian('https://shop.test');
    const input = { ...request, action: { kind: 'cookie_delete', name: 'fixture' } };
    const expiresAt = Date.now() + 5000;
    const id = guardian.createApproval(input, expiresAt);
    expect(guardian.verifyApproval(id, input, expiresAt)).toBe(true);
    revoke();
    expect(guardian.verifyApproval(id, input, expiresAt)).toBe(false);
    expect(guardian.authorize(input, live, { id, expiresAt })).toEqual({ decision: 'deny', code: 'GRANT_REVOKED' });
  });

  it('denies a grant that expires during policy evaluation', () => {
    vi.useFakeTimers();
    try {
      const { guardian, request, live } = setupGuardian('https://shop.test', {
        allowedActions: () => { vi.advanceTimersByTime(1000); return new Set(['snapshot']); },
      });
      expect(guardian.authorize(request, live)).toEqual({ decision: 'deny', code: 'GRANT_EXPIRED' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('denies revocation during policy evaluation', () => {
    const fixture = setupGuardian('https://shop.test', {
      allowedActions: () => { fixture.revoke(); return new Set(['snapshot']); },
    });
    expect(fixture.guardian.authorize(fixture.request, fixture.live)).toEqual({ decision: 'deny', code: 'GRANT_REVOKED' });
  });

  it('denies in-flight and queued authorization while panic cancellation is pending', async () => {
    let finishCancellation!: () => void;
    const cancellation = new Promise<void>(resolve => { finishCancellation = resolve; });
    let panic: Promise<void> | undefined;
    const { guardian, request, live } = setupGuardian('https://shop.test', {
      allowedActions: () => { panic = guardian.triggerPanic(); return new Set(['snapshot']); },
      cancelQueues: () => cancellation,
    });
    const denied = { decision: 'deny', code: 'GRANT_REVOKED' };
    try {
      expect(guardian.authorize(request, live)).toEqual(denied);
      expect(await Promise.all([1, 2, 3].map(() => Promise.resolve().then(() => guardian.authorize(request, live)))))
        .toEqual([denied, denied, denied]);
    } finally {
      finishCancellation();
      await panic;
    }
  });
});
