import { mkdtempSync, readFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CredentialVault, decodeBase32, generateTotp, normalizeLoginOrigin, parseTotpUri, PiiScrubber,
  runSilentLoginCascade, SessionKeepAlive,
} from '../src/index.js';
import type { BlindLoginField, LoginPage, SilentLoginDriver, SilentLoginOptions, TotpAlgorithm } from '../src/index.js';
import { PasswordManagerHub } from '../src/auth/password-managers.js';

const origin = 'https://example.test';
const username = 'test-user';
const password = 'fixture-password-unique-to-this-test';
const seed = 'JBSWY3DPEHPK3PXP';
const credential = { origin, username, usernameHint: 't…', password, allowBackgroundLogin: true, totpSecret: seed };
const algorithms = ['SHA1', 'SHA256', 'SHA512'] as const satisfies readonly TotpAlgorithm[];
const secrets = [20, 32, 64].map(length =>
  Buffer.from('1234567890'.repeat(7).slice(0, length)));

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

describe('DPAPI vault and login cascade', () => {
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

  function setup(start: LoginPage['kind'], next: LoginPage['kind'][] = [], at = origin) {
    let page = start;
    const listeners = new Set<() => void>();
    const filled = new Map<BlindLoginField, string>();
    const change = (kind: LoginPage['kind']) => {
      page = kind;
      for (const listener of listeners) listener();
    };
    const driver = {
      inspect: vi.fn<SilentLoginDriver['inspect']>(async () => ({
        kind: page, origin: at, documentId: page, submitOrigin: at,
      })),
      observe: vi.fn<SilentLoginDriver['observe']>(listener => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      }),
      submit: vi.fn<SilentLoginDriver['submit']>(async (form, take) => {
        const fields = form.kind === 'login_form' ? ['username', 'password'] as const : ['totp'] as const;
        for (const field of fields) {
          const value = take(field, form);
          if (value !== undefined) filled.set(field, value);
        }
        change(next.shift() ?? 'unknown');
      }),
    };
    const panic = new AbortController();
    const options = {
      origin: at, driver, vault, sessionId: 'session', scrubber: new PiiScrubber(),
      panicSignal: panic.signal, isBlocked: vi.fn(() => false), onResumed: vi.fn(),
    } satisfies SilentLoginOptions;
    return { options, driver, panic, filled, change, listeners };
  }

  it('reuses an authenticated page without touching the vault', async () => {
    const { options, driver } = setup('authenticated');
    const issue = vi.spyOn(vault, 'issueBlindTokens');
    expect(await runSilentLoginCascade(options)).toEqual({ status: 'already_authenticated' });
    expect(issue).not.toHaveBeenCalled();
    expect(driver.submit).not.toHaveBeenCalled();
    expect(driver.observe).not.toHaveBeenCalled();
  });

  it('fills a password-only login through the trusted callback', async () => {
    const { options, filled, driver } = setup('login_form', ['authenticated'], 'https://password-only.test');
    expect(await runSilentLoginCascade(options)).toEqual({ status: 'authenticated' });
    expect(filled).toEqual(new Map([['username', username], ['password', password]]));
    expect(driver.submit).toHaveBeenCalledTimes(1);
  });

  it('generates TOTP at the second form and returns only the login status', async () => {
    let time = 59_000;
    vi.spyOn(Date, 'now').mockImplementation(() => time);
    const { options, filled, driver } = setup('login_form', ['totp_form', 'authenticated']);
    const submit = driver.submit.getMockImplementation()!;
    driver.submit.mockImplementation(async (...args) => {
      if (args[0].kind === 'totp_form') time = 60_000;
      await submit(...args);
    });
    const result = await runSilentLoginCascade(options);
    expect(filled.get('password')).toBe(password);
    const code = generateTotp(seed, 60_000);
    expect(filled.get('totp')).toBe(code);
    expect(driver.submit).toHaveBeenCalledTimes(2);
    for (const value of [username, password, seed, code]) expect(JSON.stringify(result)).not.toContain(value);
    expect(result).toEqual({ status: 'authenticated' });
  });

  it.each(['captcha', 'passkey', 'sms_or_push'] as const)(
    'hands off %s without filling and resumes when the user authenticates', async wall => {
      const { options, change, driver, listeners } = setup(wall);
      const issue = vi.spyOn(vault, 'issueBlindTokens');
      const result = await runSilentLoginCascade(options);
      expect(result).toMatchObject({ status: 'handover_required', reason: wall,
        message: { es: expect.any(String), en: expect.any(String) } });
      expect(driver.submit).not.toHaveBeenCalled();
      expect(issue).not.toHaveBeenCalled();
      expect(options.onResumed).not.toHaveBeenCalled();
      change('authenticated');
      await vi.waitFor(() => expect(options.onResumed).toHaveBeenCalledTimes(1));
      expect(listeners.size).toBe(0);
    },
  );

  it('stops at a wall shown after password submission', async () => {
    const { options, driver } = setup('login_form', ['sms_or_push']);
    expect(await runSilentLoginCascade(options)).toMatchObject({ reason: 'sms_or_push' });
    expect(driver.submit).toHaveBeenCalledTimes(1);
  });

  it.each(['https://opt-out.test', 'https://missing.test'])('hands off when %s lacks an opted-in credential', async at => {
    const { options, driver } = setup('login_form', [], at);
    expect(await runSilentLoginCascade(options)).toMatchObject({ reason: 'missing_credentials' });
    expect(driver.submit).not.toHaveBeenCalled();
  });

  it('hands off when TOTP is missing', async () => {
    const { options, driver } = setup('login_form', ['totp_form'], 'https://password-only.test');
    expect(await runSilentLoginCascade(options)).toMatchObject({ reason: 'missing_totp' });
    expect(driver.submit).toHaveBeenCalledTimes(1);
  });

  it('hands off cleanly on failure without surfacing driver errors', async () => {
    const { options, driver } = setup('login_form');
    driver.submit.mockRejectedValueOnce(new Error(password));
    const result = await runSilentLoginCascade(options);
    expect(result).toMatchObject({ reason: 'login_failed' });
    expect(JSON.stringify(result)).not.toContain(password);
  });

  it('blocks login before reading the vault when Panic Stop is active', async () => {
    const { options, panic, driver } = setup('login_form');
    const issue = vi.spyOn(vault, 'issueBlindTokens');
    panic.abort();
    expect(await runSilentLoginCascade(options)).toMatchObject({ reason: 'panic_stop' });
    expect(driver.inspect).not.toHaveBeenCalled();
    expect(issue).not.toHaveBeenCalled();
  });

  it('blocks use of the vault at a policy-blocked origin', async () => {
    const { options, driver } = setup('login_form');
    const issue = vi.spyOn(vault, 'issueBlindTokens');
    options.isBlocked.mockReturnValue(true);
    expect(await runSilentLoginCascade(options)).toMatchObject({ reason: 'blocked_origin' });
    expect(driver.submit).not.toHaveBeenCalled();
    expect(issue).not.toHaveBeenCalled();
  });

  it('denies credential reads after Panic Stop or a live target mismatch', async () => {
    const { options, driver, panic } = setup('login_form');
    const passwordManagers = new PasswordManagerHub({ vault: null });
    const resolve = vi.spyOn(passwordManagers, 'resolve').mockImplementation(async input => {
      const tokens = vault.issueBlindTokens(input.origin, input.sessionId, input.scrubber);
      return tokens ? { status: 'ready', tokens } : { status: 'not_found' };
    });
    const reads: unknown[] = [];
    driver.submit.mockImplementationOnce(async (form, take) => {
      reads.push(
        take('totp', form),
        take('password', { ...form, origin: 'https://other.test' }),
        take('password', { ...form, documentId: 'navigated' }),
        take('password', { ...form, submitOrigin: 'https://other.test' }),
      );
      panic.abort();
      reads.push(take('password', form));
    });
    const result = await runSilentLoginCascade({ ...options, passwordManagers });
    expect(resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ origin, sessionId: options.sessionId }));
    expect(driver.submit).toHaveBeenCalledTimes(1);
    expect(reads).toEqual(Array(5).fill(undefined));
    expect(result).toMatchObject({ reason: 'panic_stop' });
  });

  it('rejects a login form that submits to another origin', async () => {
    const { options, driver } = setup('login_form');
    driver.inspect.mockResolvedValue({
      kind: 'login_form', origin, submitOrigin: 'https://other.test', documentId: 'document',
    });
    expect(await runSilentLoginCascade(options)).toMatchObject({ reason: 'login_failed' });
    expect(driver.submit).not.toHaveBeenCalled();
  });

  it('registers keep-alive for an authenticated session', async () => {
    const { options } = setup('authenticated');
    const { manager, panic } = keepAliveSetup();
    vi.useFakeTimers();
    try {
      const renew = vi.fn(async () => 'active' as const);
      await runSilentLoginCascade({ ...options, panicSignal: panic.signal, keepAlive: { manager, renew } });
      await vi.advanceTimersByTimeAsync(100);
      expect(renew).toHaveBeenCalledWith(origin, expect.any(AbortSignal));
    } finally {
      manager.stop();
      vi.useRealTimers();
    }
  });
});

function keepAliveSetup() {
  let suspended = false;
  const listeners = new Set<(state: boolean) => void>();
  const panic = new AbortController();
  const onExpired = vi.fn();
  const manager = new SessionKeepAlive({
    panicSignal: panic.signal, onExpired, intervalMs: 100,
    power: {
      isSuspended: () => suspended,
      subscribe: listener => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
  });
  const setSuspended = (state: boolean) => {
    suspended = state;
    for (const listener of listeners) listener(state);
  };
  return { manager, onExpired, panic, setSuspended, listeners };
}

describe('session keep-alive', () => {
  afterEach(() => vi.useRealTimers());

  it('notifies confirmed expiration once, at the correct origin', async () => {
    vi.useFakeTimers();
    const { manager, onExpired } = keepAliveSetup();
    try {
      const active = vi.fn(async () => 'active' as const);
      manager.track(origin, async () => 'expired');
      manager.track('https://other.test', active);
      await vi.advanceTimersByTimeAsync(300);
      expect(onExpired).toHaveBeenCalledExactlyOnceWith(origin);
      expect(active).toHaveBeenCalledTimes(3);
    } finally {
      manager.stop();
    }
  });

  it('pauses on host suspend and resumes on wake', async () => {
    vi.useFakeTimers();
    const { manager, setSuspended } = keepAliveSetup();
    const renew = vi.fn(async () => 'active' as const);
    try {
      manager.track(origin, renew);
      setSuspended(true);
      await vi.advanceTimersByTimeAsync(500);
      expect(renew).not.toHaveBeenCalled();
      setSuspended(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(renew).toHaveBeenCalledTimes(1);
    } finally {
      manager.stop();
    }
  });

  it('aborts in-flight work and stops scheduling on Panic Stop', async () => {
    vi.useFakeTimers();
    const { manager, panic, onExpired, listeners } = keepAliveSetup();
    let signal: AbortSignal | undefined;
    let complete: ((state: 'expired') => void) | undefined;
    const renew = vi.fn((current: AbortSignal) => {
      signal = current;
      return new Promise<'expired'>(resolve => { complete = resolve; });
    });
    try {
      manager.track(origin, renew);
      await vi.advanceTimersByTimeAsync(100);
      panic.abort();
      expect(signal?.aborted).toBe(true);
      complete?.('expired');
      await vi.advanceTimersByTimeAsync(500);
      expect(renew).toHaveBeenCalledTimes(1);
      expect(onExpired).not.toHaveBeenCalled();
      expect(listeners.size).toBe(0);
    } finally {
      manager.stop();
    }
  });
});
