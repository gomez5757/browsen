import { mkdtempSync, readFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CredentialVault, decodeBase32, generateTotp, normalizeLoginOrigin, parseTotpUri, PiiScrubber,
} from '../src/index.js';
import type { TotpAlgorithm } from '../src/index.js';

const origin = 'https://example.test';
const username = 'test-user';
const password = 'fixture-password-unique-to-this-test';
const seed = 'JBSWY3DPEHPK3PXP';
const credential = { origin, username, usernameHint: 't…', password, allowBackgroundLogin: true, totpSecret: seed };
const algorithms = ['SHA1', 'SHA256', 'SHA512'] as const satisfies readonly TotpAlgorithm[];
const secrets = [20, 32, 64].map(length =>
  Buffer.from('1234567890'.repeat(7).slice(0, length)));

it('keeps earlier pending passwords until one is taken', () => {
  const dir = mkdtempSync(join(tmpdir(), 'browsen-pending-'));
  const path = join(dir, 'vault.json');
  try {
    const vault = new CredentialVault(path, { seal: plain => Buffer.from(plain), unseal: blob => Buffer.from(blob) });
    const account = { ...credential, origin: 'https://pending.test', username: 'eva' };
    const staged = vault.upsert({ ...account, password: 'staged-one' }, true);
    const later = vault.upsert({ ...account, password: 'staged-two' }, true);
    const ids = () => vault.listEntries().filter(entry => entry.origin === account.origin).map(entry => entry.id);
    expect(ids()).toEqual([staged.id, later.id]);
    vault.discardPending(later.id);
    expect(ids()).toEqual([staged.id]);
    const other = vault.upsert({ ...account, password: 'other-run' }, true);
    const saved = vault.upsert({ ...account, password: 'taken' }, false, staged.id);
    expect(ids()).toEqual([other.id, saved.id]);
    for (let i = 0; i < 15; i++) vault.upsert({ ...account, password: `cut-${i}` }, true);
    expect(ids()).toHaveLength(11);
    expect(ids()).toContain(saved.id);
    vault.upsert({ ...account, password: 'taken' });
    expect(ids()).toEqual([saved.id]);
  } finally {
    unlinkSync(path);
    rmdirSync(dir);
  }
});

describe('TOTP', () => {
  // RFC 6238 Appendix B.
  it.each([
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'],
    [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'],
    [20000000000, '65353130', '77737706', '47863826'],
  ])('matches all three RFC vectors at %d', (seconds, ...expected) => {
    expect(algorithms.map((algorithm, index) =>
      generateTotp(secrets[index]!, seconds * 1000, { algorithm, digits: 8 }))).toEqual(expected);
  });

  it('uses six digits and a 30 second period by default', () => {
    expect(generateTotp(secrets[0]!, 59_999)).toBe('287082');
    expect(generateTotp(secrets[0]!, 60_000)).toBe('359152');
  });

  it('decodes formatted Base32 and optional RFC 4648 padding', () => {
    expect(decodeBase32('mzXW - 6=== ').toString()).toBe('foo');
    expect(decodeBase32('mzxw6').toString()).toBe('foo');
    expect(() => decodeBase32('MZ======')).toThrow();
  });

  it('parses otpauth defaults and encoded account labels', () => {
    expect(parseTotpUri(`otpauth://totp/Example:me%40example.test?secret=${seed}&issuer=Example`)).toEqual({
      account: 'me@example.test', issuer: 'Example', secret: seed, algorithm: 'SHA1', digits: 6, period: 30,
    });
  });

  it('parses explicit algorithms, digits and periods', () => {
    expect(parseTotpUri(`otpauth://totp/Account?secret=${seed}&algorithm=SHA512&digits=8&period=60`))
      .toMatchObject({ account: 'Account', algorithm: 'SHA512', digits: 8, period: 60 });
  });

  it.each([
    `otpauth://hotp/Account?secret=${seed}`,
    `otpauth://totp/Account?secret=${seed}&secret=${seed}`,
    `otpauth://totp/Example:Account?secret=${seed}&issuer=Other`,
    `otpauth://totp/Account?secret=${seed}&digits=7`,
  ])('rejects an invalid OTP URI', uri => {
    expect(() => parseTotpUri(uri)).toThrow('Invalid otpauth TOTP URI');
  });
});

describe.skipIf(process.platform !== 'win32')('DPAPI vault and login cascade', () => {
  let folder: string;
  let vault: CredentialVault;
  let vaultPath: string;

  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), 'browsen-auth-'));
    vaultPath = join(folder, 'credentials.dpapi');
    vault = new CredentialVault(vaultPath);
    vault.upsert(credential);
    vault.upsert({ ...credential, origin: 'https://password-only.test', totpSecret: undefined });
    vault.upsert({ ...credential, origin: 'https://opt-out.test', allowBackgroundLogin: false });
  }, 30_000);

  afterAll(() => {
    if (!folder) return;
    try {
      unlinkSync(vaultPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    rmdirSync(folder);
  });

  afterEach(() => vi.restoreAllMocks());

  it('stores real DPAPI ciphertext and reloads metadata without secrets', () => {
    const bytes = readFileSync(vaultPath);
    for (const value of [username, password, seed]) expect(bytes.includes(value)).toBe(false);
    const otherVault = new CredentialVault(vaultPath);
    otherVault.reload();
    const entry = otherVault.listEntries().find(item => item.origin === origin);
    expect(entry).toEqual({
      id: expect.any(String), origin, usernameHint: 't…', hasTotp: true, allowBackgroundLogin: true,
      updatedAt: expect.any(String),
    });
    expect(JSON.stringify(otherVault)).toBe('{}');
    const scrubber = new PiiScrubber();
    const refs = otherVault.issueBlindTokens(origin, 'session', scrubber)!;
    expect(scrubber.reinjectOpaqueRef(refs.password, {
      sessionId: 'session', sourceOrigin: origin, targetField: 'password',
    })).toBe(password);
  });

  it('invalidates the file cache and outstanding references after replacement', () => {
    const otherVault = new CredentialVault(vaultPath);
    expect(vault.listEntries()).toHaveLength(3);
    const scrubber = new PiiScrubber();
    const refs = vault.issueBlindTokens(origin, 'session', scrubber)!;
    const extra = 'https://extra.test';
    otherVault.upsert({ ...credential, origin: extra });
    try {
      expect(vault.listEntries()).toHaveLength(4);
      expect(scrubber.reinjectOpaqueRef(refs.password, {
        sessionId: 'session', sourceOrigin: origin, targetField: 'password',
      })).toBeUndefined();
    } finally {
      otherVault.remove(extra);
    }
    expect(vault.listEntries()).toHaveLength(3);
  }, 30_000);

  it('keeps one entry per site and username, and issues tokens for the chosen entry', () => {
    const site = 'https://two-accounts.test';
    try {
      const first = vault.upsert({ ...credential, origin: site, username: 'ana', password: 'first-password' });
      const second = vault.upsert({ ...credential, origin: site, username: 'luis', password: 'second-password' });
      const updated = vault.upsert({ ...credential, origin: site, username: 'luis', password: 'third-password' });
      expect(updated.id).toBe(second.id);
      expect(vault.listEntries().filter(entry => entry.origin === site).map(entry => entry.id).sort()).toEqual([first.id, second.id].sort());
      const scrubber = new PiiScrubber();
      const refs = vault.issueBlindTokens(site, 'session', scrubber, second.id)!;
      expect(scrubber.reinjectOpaqueRef(refs.password, {
        sessionId: 'session', sourceOrigin: site, targetField: 'password',
      })).toBe('third-password');
    } finally {
      vault.remove(site);
    }
    expect(vault.listEntries()).toHaveLength(3);
  }, 30_000);

  it('matches a normalized origin and rejects subdomains, other ports and insecure HTTP', () => {
    const scrubber = new PiiScrubber();
    expect(vault.issueBlindTokens('https://EXAMPLE.test:443/login', 'session', scrubber)).toBeDefined();
    for (const other of ['https://sub.example.test', 'https://example.test:444']) {
      expect(vault.issueBlindTokens(other, 'session', scrubber)).toBeUndefined();
    }
    expect(() => vault.upsert({ ...credential, origin: 'http://example.test' })).toThrow('Invalid login origin');
    expect(normalizeLoginOrigin('http://localhost:8080/sign-in')).toBe('http://localhost:8080');
  });

  it('binds an opaque token to its session, origin and field, and consumes it once', () => {
    const scrubber = new PiiScrubber();
    const ref = vault.issueBlindTokens(origin, 'session', scrubber)!.password;
    const target = { sessionId: 'session', sourceOrigin: origin, targetField: 'password' };
    expect(scrubber.reinjectOpaqueRef(ref, { ...target, sessionId: 'other' })).toBeUndefined();
    expect(scrubber.reinjectOpaqueRef(ref, { ...target, sourceOrigin: 'https://other.test' })).toBeUndefined();
    expect(scrubber.reinjectOpaqueRef(ref, { ...target, targetOrigin: 'https://other.test' })).toBeUndefined();
    expect(scrubber.reinjectOpaqueRef(ref, { ...target, targetField: 'username' })).toBeUndefined();
    expect(scrubber.reinjectOpaqueRef(ref, target)).toBe(password);
    expect(scrubber.reinjectOpaqueRef(ref, target)).toBeUndefined();
  });
});
