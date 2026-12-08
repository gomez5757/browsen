import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  CredentialVault, detectPasswordManagers, generateTotp, PasswordManagerHub, PiiScrubber, runSilentLoginCascade,
} from '../src/index.js';
import type { CommandRunner, LoginPage, ProviderId } from '../src/index.js';

const origin = 'https://portal.example.test';
const sessionId = 'portal-test';
const password = 'synthetic-password-80913';
const username = 'acme@example.test';
const seed = 'JBSWY3DPEHPK3PXP';
const code = '193851';
const uri = `otpauth://totp/Test?secret=${seed}`;
const database = { path: join(tmpdir(), 'browsen-fixture.kdbx'), keyFile: join(tmpdir(), 'browsen-fixture.key') };
const missing = Object.assign(new Error('missing'), { code: 'ENOENT' });
const bw = (id: string, url = origin, name = 'Acme', user = username) => ({
  id, name, login: { username: user, password, totp: seed, uris: [{ uri: url }] },
});

function fixture(provider: ProviderId, entries = [bw('test-id')]): CommandRunner {
  return async (program, args) => {
    switch (provider) {
      case 'bitwarden':
        if (program !== 'bw') throw missing;
        return args[0] === 'list' ? JSON.stringify(entries) : code;
      case 'onepassword':
        if (program !== 'op') throw missing;
        if (args[1] === 'list') return JSON.stringify([{ id: 'test-id', title: 'Acme', urls: [{ href: origin }] }]);
        if (args.includes('--otp')) return code;
        return JSON.stringify({ id: 'test-id', urls: [{ href: origin }], fields: [
          { purpose: 'USERNAME', value: username }, { purpose: 'PASSWORD', value: password },
          { type: 'OTP', value: uri },
        ] });
      case 'keepassxc':
        if (program !== 'keepassxc-cli') throw missing;
        if (args[0] === 'search') return 'Group/Acme\n';
        if (args.includes('--totp')) return code;
        if (args.includes('URL')) return origin;
        if (args.includes('Username')) return username;
        return password;
      case 'dashlane':
        if (program !== 'dcli') throw missing;
        return JSON.stringify([{ id: 'test-id', title: 'Acme', url: origin, login: username, password, otpUrl: uri }]);
      case 'proton_pass':
        if (program !== 'pass-cli') throw missing;
        if (args[0] === 'vault') return JSON.stringify({ vaults: [{ share_id: 'share-id' }] });
        if (args[1] === 'list') return JSON.stringify({ items: [{ id: 'test-id', share_id: 'share-id', item_type: 'login', title: 'Acme' }] });
        return JSON.stringify({ item: { id: 'test-id', share_id: 'share-id', content: {
          title: 'Acme', content: { Login: { username, password, urls: [origin], totp_uri: uri } },
        } } });
      default: throw missing;
    }
  };
}

const providers = [
  ['bitwarden', 'bw', '{"status":"unlocked"}'],
  ['onepassword', 'op', '[]'],
  ['keepassxc', 'keepassxc-cli', ''],
  ['dashlane', 'dcli', '[]'],
  ['proton_pass', 'pass-cli', '{"vaults":[]}'],
] as const;

for (const [id, command, ready] of providers) {
  it.each(['ready', 'locked', 'not_installed'] as const)('detecta ' + id + ' como %s', async status => {
    const runner: CommandRunner = async (program, args) => {
      if (program !== command || status === 'not_installed') throw missing;
      if (args.includes('--version')) return '1.0';
      if (status === 'locked') throw new Error('sin acceso');
      return ready;
    };
    expect(await detectPasswordManagers(runner, { keepassxc: database })).toContainEqual({
      id, name: expect.any(String), status, guidance: expect.any(String),
    });
  });

  it('emite referencias de un solo uso para ' + id, async () => {
    const scrubber = new PiiScrubber();
    const hub = new PasswordManagerHub({ runner: fixture(id), keepassxc: database });
    const result = await hub.resolve({ origin, sessionId, scrubber });
    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error('faltan referencias');
    for (const value of [password, username, code, seed]) expect(JSON.stringify(result)).not.toContain(value);
    const binding = { sessionId, sourceOrigin: origin, targetField: 'password' };
    expect(scrubber.reinjectOpaqueRef(result.tokens.password, { ...binding, sessionId: 'otra' })).toBeUndefined();
    expect(scrubber.reinjectOpaqueRef(result.tokens.password, { ...binding, targetField: 'totp' })).toBeUndefined();
    expect(scrubber.reinjectOpaqueRef(result.tokens.password, binding)).toBe(password);
    expect(scrubber.reinjectOpaqueRef(result.tokens.password, binding)).toBeUndefined();
    const before = Date.now();
    const totp = scrubber.reinjectOpaqueRef(result.tokens.totp!, { ...binding, targetField: 'totp' });
    const expected = id === 'dashlane' || id === 'proton_pass' ? [generateTotp(seed, before), generateTotp(seed, Date.now())] : [code];
    expect(expected).toContain(totp);
  });
}

it('detecta y utiliza la bóveda DPAPI sin saltarse el permiso de acceso', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'browsen-providers-'));
  try {
    const vault = new CredentialVault(join(folder, 'credentials.dpapi'));
    const runner: CommandRunner = async () => { throw missing; };
    expect((await detectPasswordManagers(runner, { vault }))[0]?.status).toBe('ready');
    const lockedVault = { listEntries() { throw new Error('locked'); }, issueBlindTokens: vault.issueBlindTokens.bind(vault) };
    expect((await detectPasswordManagers(runner, { vault: lockedVault }))[0]?.status).toBe('locked');
    expect((await detectPasswordManagers(runner, { vault: null }))[0]?.status).toBe('not_installed');
    const scrubber = new PiiScrubber();
    const hub = new PasswordManagerHub({ vault, runner });
    vault.upsert({ origin, username, password, totpSecret: seed });
    expect(await hub.resolve({ origin, sessionId, scrubber })).toEqual({ status: 'not_found' });
    vault.upsert({ origin, username, password, totpSecret: seed, allowBackgroundLogin: true });
    const result = await hub.resolve({ origin, sessionId, scrubber });
    if (result.status !== 'ready') throw new Error('faltan referencias');
    for (const value of [password, username, seed]) expect(JSON.stringify(result)).not.toContain(value);
    const binding = { sessionId, sourceOrigin: origin, targetField: 'password' };
    expect(scrubber.reinjectOpaqueRef(result.tokens.password, binding)).toBe(password);
    expect(scrubber.reinjectOpaqueRef(result.tokens.totp!, { ...binding, targetField: 'totp' })).toMatch(/^\d{6}$/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}, 30_000);

const accounts = [bw('acme'), bw('beta', origin, 'Beta', 'beta@example.test')];
it.each([undefined, 'acm'])('pide elegir la cuenta si la pista es %s', async accountHint => {
  const runner = vi.fn(fixture('bitwarden', accounts));
  const result = await new PasswordManagerHub({ runner }).resolve({
    origin, sessionId, scrubber: new PiiScrubber(), ...(accountHint ? { accountHint } : {}),
  });
  expect(result).toMatchObject({ status: 'account_selection_required', accounts: [
    { label: 'Acme', provider: 'bitwarden' }, { label: 'Beta', provider: 'bitwarden' },
  ] });
  for (const value of [password, seed, code, username]) expect(JSON.stringify(result)).not.toContain(value);
  expect(runner).not.toHaveBeenCalledWith('bw', ['get', 'totp', 'acme'], expect.anything());
});

it.each(['acme', 'ACME@EXAMPLE.TEST'])('elige una coincidencia exacta con %s', async accountHint => {
  const runner = vi.fn(fixture('bitwarden', accounts));
  const result = await new PasswordManagerHub({ runner }).resolve({ origin, sessionId, scrubber: new PiiScrubber(), accountHint });
  expect(result.status).toBe('ready');
  expect(runner).toHaveBeenCalledWith('bw', ['get', 'totp', 'acme'], expect.anything());
});

it.each([
  'https://portal.example.test.evil.test', 'https://example.test',
  'https://sub.portal.example.test', 'https://portal.example.test:8443',
  'http://portal.example.test', 'https://portal.example.test@evil.test',
  'https://attacker@portal.example.test',
])('rechaza una credencial de %s', async url => {
  const hub = new PasswordManagerHub({ runner: fixture('bitwarden', [bw('test-id', url)]) });
  expect(await hub.resolve({ origin, sessionId, scrubber: new PiiScrubber() })).toEqual({ status: 'not_found' });
});

it('acepta HTTP en localhost con el mismo puerto', async () => {
  const local = 'http://localhost:8080';
  const hub = new PasswordManagerHub({ runner: fixture('bitwarden', [bw('test-id', local)]) });
  expect((await hub.resolve({ origin: local, sessionId, scrubber: new PiiScrubber() })).status).toBe('ready');
});

it.each(['--session', 'id&whoami', 'id"next', 'id\nnext'])('rechaza un identificador de argumento inseguro (%j)', async id => {
  const runner = vi.fn(fixture('bitwarden', [bw(id)]));
  const result = await new PasswordManagerHub({ runner }).resolve({ origin, sessionId, scrubber: new PiiScrubber() });
  expect(result.status).toBe('not_found');
  expect(runner.mock.calls.some(([, args]) => args.includes(id))).toBe(false);
});

it('la parada de emergencia impide lanzar comandos', async () => {
  const runner = vi.fn(fixture('bitwarden'));
  const hub = new PasswordManagerHub({ runner, isPanicActive: () => true });
  expect(await hub.resolve({ origin, sessionId, scrubber: new PiiScrubber() })).toEqual({ status: 'PANIC_ACTIVE' });
  expect(runner).not.toHaveBeenCalled();
});

it('la parada durante la consulta impide emitir referencias', async () => {
  const panic = new AbortController();
  const runner: CommandRunner = async program => {
    if (program !== 'bw') throw missing;
    panic.abort();
    return JSON.stringify(accounts);
  };
  const hub = new PasswordManagerHub({ runner });
  expect(await hub.resolve({ origin, sessionId, scrubber: new PiiScrubber(), signal: panic.signal }))
    .toEqual({ status: 'PANIC_ACTIVE' });
});

it('aborta los sondeos de estado y no lanza más comandos tras cancelar', async () => {
  const controller = new AbortController();
  const runner = vi.fn<CommandRunner>((_program, _args, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const detecting = detectPasswordManagers(runner, { vault: null }, controller.signal);
  const rejected = expect(detecting).rejects.toMatchObject({ name: 'AbortError' });
  controller.abort();
  await rejected;
  expect(runner.mock.calls).toHaveLength(5);
  expect(runner.mock.calls.every(([, args, { signal }]) => args[0] === '--version' && signal.aborted)).toBe(true);
});

it.each(['inspect', 'submit'])('acota un %s que ignora la cancelación', async operation => {
  const deadline = new AbortController();
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms =>
    ms === 20_000 ? deadline.signal : nativeTimeout(ms));
  const scrubber = new PiiScrubber();
  const hub = new PasswordManagerHub({ runner: fixture('bitwarden', [bw('test-id')]) });
  const resolve = vi.spyOn(hub, 'resolve');
  const form = { kind: 'login_form' as const, origin, documentId: 'login-document', submitOrigin: origin };
  const hung = new Promise<never>(() => {});
  const inspect = vi.fn(async () => operation === 'inspect' ? hung : form);
  const submit = vi.fn<import('../src/index.js').SilentLoginDriver['submit']>(() => hung);
  try {
    const login = runSilentLoginCascade({
      origin, sessionId, scrubber, panicSignal: new AbortController().signal, passwordManagers: hub,
      isBlocked: () => false, driver: { inspect, submit, observe: () => () => {} },
    });
    await expect.poll(() => operation === 'inspect' ? inspect.mock.calls.length : submit.mock.calls.length).toBe(1);
    deadline.abort();
    if (operation === 'submit') {
      const issued = await resolve.mock.results[0]!.value;
      expect(issued?.status).toBe('ready');
      if (issued?.status !== 'ready') throw new Error('Expected login references');
      expect(submit.mock.calls[0]![1]('password', form)).toBeUndefined();
      expect(scrubber.reinjectOpaqueRef(issued.tokens.password, { sessionId, sourceOrigin: origin, targetField: 'password' }))
        .toBeUndefined();
    }
    expect(await login).toMatchObject({ status: 'handover_required', reason: 'login_failed' });
  } finally {
    timeout.mockRestore();
  }
});

it('la cascada pide elegir y luego usa las referencias de la cuenta indicada', async () => {
  const form = { origin, documentId: 'login-document', submitOrigin: origin };
  let kind: LoginPage['kind'] = 'login_form';
  const submit = vi.fn<import('../src/index.js').SilentLoginDriver['submit']>(async (target, take) => {
    if (target.kind === 'login_form') {
      expect(take('username', target)).toBe(username);
      expect(take('password', target)).toBe(password);
      kind = 'totp_form';
    } else {
      expect(take('totp', target)).toBe(code);
      kind = 'authenticated';
    }
  });
  const options = {
    origin, sessionId, scrubber: new PiiScrubber(), panicSignal: new AbortController().signal,
    passwordManagers: new PasswordManagerHub({ runner: fixture('bitwarden', accounts) }),
    isBlocked: () => false,
    driver: { inspect: async (): Promise<LoginPage> => ({ ...form, kind }), observe: () => () => {}, submit },
  };
  expect((await runSilentLoginCascade(options)).status).toBe('account_selection_required');
  expect(submit).not.toHaveBeenCalled();
  expect(await runSilentLoginCascade({ ...options, accountHint: 'acme' })).toEqual({ status: 'authenticated' });
  expect(submit).toHaveBeenCalledTimes(2);
});
