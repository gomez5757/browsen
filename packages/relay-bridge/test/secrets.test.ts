import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ActivityLog, localLogDay } from '../src/activity-log.js';
import { BitwardenSession, bitwardenEnv, saveBitwardenLogin, type BitwardenRunner } from '../src/auth/bitwarden.js';
import { registerSessionSecret, redactSessionSecrets, trackScopedSecrets } from '../src/pii/scrubber.js';
import { createDpapiCodec } from '../src/security/dpapi.js';
import { sanitizeOutput } from '../src/security/log-sanitizer.js';
import {
  attachSecrets, checkEnvTarget, finishSecretRun, generatePassword, prepareSecretRun, readEnvValue, readSecretSites, rememberNewPassword, secretSitesDamage, upsertEnv,
} from '../src/secrets.js';

const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), 'browsen-secrets-')));
const home = join(sandbox, 'home');
const project = join(home, 'proyecto');
mkdirSync(project, { recursive: true });
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

const target = (name: string, envFile: string) => ({ name, envFile });

describe('.env targets', () => {
  it('accepts .env and .env.* files in an existing folder inside home', async () => {
    await expect(checkEnvTarget(target('OPENAI_API_KEY', join(project, '.env')), home)).resolves.toEqual({
      name: 'OPENAI_API_KEY', envFile: join(project, '.env'), label: `OPENAI_API_KEY -> proyecto${sep}.env`,
    });
    await expect(checkEnvTarget(target('KEY', join(project, '.env.local')), home)).resolves.toMatchObject({ envFile: join(project, '.env.local') });
  });

  it.each([
    ['a lowercase name', target('openai_key', join(project, '.env'))],
    ['a name starting with a digit', target('1KEY', join(project, '.env'))],
    ['a relative path', target('KEY', 'proyecto\\.env')],
    ['another file name', target('KEY', join(project, 'secrets.txt'))],
    ['an alternate data stream', target('KEY', join(project, '.env.:hidden'))],
    ['a missing folder', target('KEY', join(home, 'nope', '.env'))],
    ['a folder outside home', target('KEY', join(sandbox, '.env'))],
    ['a parent escape', target('KEY', `${home}\\..\\.env`)],
    ['AppData', target('KEY', join(home, 'AppData', 'Roaming', '.env'))],
    ['node_modules', target('KEY', join(home, 'otro', 'node_modules', '.env'))],
    ['a .git folder', target('KEY', join(home, 'otro', '.git', '.env'))],
    ['extra fields', { ...target('KEY', join(project, '.env')), mode: 'append' }],
    ['a non-object', 'KEY'],
  ])('rejects %s with INVALID_SECRET_TARGET', async (_label, raw) => {
    for (const folder of ['AppData\\Roaming', 'otro\\node_modules', 'otro\\.git']) mkdirSync(join(home, folder), { recursive: true });
    await expect(checkEnvTarget(raw, home)).rejects.toThrow('INVALID_SECRET_TARGET');
  });

  it('requires git to ignore the file inside a work tree', async () => {
    const repo = join(home, 'repo');
    mkdirSync(join(repo, 'app'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await expect(checkEnvTarget(target('KEY', join(repo, 'app', '.env')), home)).rejects.toThrow('ENV_NOT_IGNORED');
    writeFileSync(join(repo, '.gitignore'), '.env\n');
    await expect(checkEnvTarget(target('KEY', join(repo, 'app', '.env')), home)).resolves.toMatchObject({ name: 'KEY' });
  });
});

describe('.env files', () => {
  it('replaces the key in place, keeps other lines and CRLF endings, and leaves no temporary file', () => {
    const file = join(project, '.env.crlf');
    writeFileSync(file, '# comentario\r\nOTHER=1\r\nAPI_KEY=old\r\nexport API_KEY=dup\r\nLAST=2\r\n');
    upsertEnv(file, 'API_KEY', 'sk-new');
    expect(readFileSync(file, 'utf8')).toBe('# comentario\r\nOTHER=1\r\nAPI_KEY=sk-new\r\nLAST=2\r\n');
    upsertEnv(file, 'NEW_KEY', 'v');
    expect(readFileSync(file, 'utf8')).toBe('# comentario\r\nOTHER=1\r\nAPI_KEY=sk-new\r\nLAST=2\r\nNEW_KEY=v\r\n');
    expect(readdirSync(project).filter(name => name.endsWith('.tmp'))).toEqual([]);
  });

  it('creates a missing file and quotes values that need it, reading them back unchanged', () => {
    const file = join(project, '.env.new');
    const value = 'a b#"c\'\\d';
    upsertEnv(file, 'QUOTED', value);
    upsertEnv(file, 'PLAIN', 'sk-abc');
    expect(readFileSync(file, 'utf8')).toBe('QUOTED="a b#\\"c\'\\\\d"\nPLAIN=sk-abc\n');
    expect(readEnvValue(file, 'QUOTED')).toBe(value);
    expect(readEnvValue(file, 'PLAIN')).toBe('sk-abc');
    expect(readEnvValue(file, 'MISSING')).toBeUndefined();
    expect(readEnvValue(join(project, '.env.none'), 'PLAIN')).toBeUndefined();
  });
});

describe('passwords', () => {
  it('generates 12-64 characters with every class, using symbols only when asked', () => {
    expect(generatePassword()).toHaveLength(24);
    for (let i = 0; i < 200; i++) {
      const length = 12 + (i % 53);
      const password = generatePassword(length);
      expect(password).toHaveLength(length);
      expect(password).toMatch(/^[a-zA-Z0-9!@#$%*_-]+$/);
      for (const charset of [/[a-z]/, /[A-Z]/, /\d/, /[!@#$%*_-]/]) expect(password).toMatch(charset);
      expect(generatePassword(12, false)).toMatch(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)[a-zA-Z0-9]{12}$/);
    }
    expect(() => generatePassword(11)).toThrow('INVALID_NEW_PASSWORD');
    expect(() => generatePassword(65)).toThrow('INVALID_NEW_PASSWORD');
  });
});

describe('secret runs', () => {
  const envFile = join(project, '.env');

  it('leaves runs without secret fields untouched', async () => {
    const args = { tabId: 1, steps: [{ do: 'fill', ref: 'e1', value: 'x' }] };
    expect(await prepareSecretRun(args, home)).toEqual({ args });
  });

  it.each([
    ['saveSecret on fill', { do: 'fill', ref: 'e1', saveSecret: target('KEY', envFile) }, 'INVALID_SECRET_TARGET'],
    ['fromEnv with value', { do: 'fill', ref: 'e1', value: 'x', fromEnv: target('KEY', envFile) }, 'INVALID_SECRET_TARGET'],
    ['fromEnv on click', { do: 'click', ref: 'e1', fromEnv: target('KEY', envFile) }, 'INVALID_SECRET_TARGET'],
    ['samePassword first', { do: 'fill', ref: 'e1', samePassword: true }, 'NO_NEW_PASSWORD'],
    ['a short password', { do: 'fill', ref: 'e1', newPassword: { username: 'ana', length: 8 } }, 'INVALID_NEW_PASSWORD'],
    ['a missing key', { do: 'fill', ref: 'e1', fromEnv: target('ABSENT_KEY', envFile) }, 'SECRET_NOT_FOUND'],
  ])('fails %s before running', async (_label, step, error) => {
    expect(await prepareSecretRun({ tabId: 1, steps: [step] }, home)).toEqual({ error });
  });

  it('marks steps, fills the same new password twice and injects .env values', async () => {
    upsertEnv(envFile, 'STRIPE_KEY', 'sk_test_injected');
    const prepared = await prepareSecretRun({ tabId: 1, steps: [
      { do: 'read', ref: 'e1', saveSecret: target('OPENAI_API_KEY', envFile) },
      { do: 'fill', ref: 'e2', newPassword: { username: 'ana', length: 30 } },
      { do: 'fill', ref: 'e3', samePassword: true },
      { do: 'fill', ref: 'e4', fromEnv: target('STRIPE_KEY', envFile) },
    ] }, home);
    if (!('args' in prepared)) throw new Error(prepared.error);
    const steps = (prepared.args as { steps: Record<string, unknown>[] }).steps;
    const password = steps[1]!.value as string;
    expect(password).toHaveLength(30);
    expect(steps).toEqual([
      { do: 'read', ref: 'e1', __daemon: { secret: `OPENAI_API_KEY -> proyecto${sep}.env`, log: 'Guardar clave OPENAI_API_KEY' } },
      { do: 'fill', ref: 'e2', value: password, __daemon: { password: true, log: 'Rellenar contraseña nueva' } },
      { do: 'fill', ref: 'e3', value: password, __daemon: { password: true, log: 'Repetir contraseña nueva' } },
      { do: 'fill', ref: 'e4', value: 'sk_test_injected', __daemon: { secret: expect.stringMatching(/^STRIPE_KEY \(.+\) -> $/), host: true, sites: [], log: 'Escribir la clave STRIPE_KEY' } },
    ]);
    expect(prepared.run?.account).toEqual({ step: 1, username: 'ana', password });
    expect(redactSessionSecrets(`x ${password} sk_test_injected`)).toBe('x [REDACTED] [REDACTED]');
  });

  it('says that a saved key takes the place of another, found by the tester on 2026-12-25', async () => {
    upsertEnv(envFile, 'ALREADY_THERE', 'sk_old');
    const prepared = await prepareSecretRun({ tabId: 1, steps: [{ do: 'read', ref: 'e1', saveSecret: target('ALREADY_THERE', envFile) }] }, home);
    expect(prepared).toMatchObject({ args: { steps: [{ __daemon: { secret: `sustituye la que hay: ALREADY_THERE -> proyecto${sep}.env` } }] } });
  });

  it('repeats a saved new password in a later run on the same tab only, for 10 minutes', async () => {
    const now = Date.now();
    rememberNewPassword(41, 'Saved-Pass-0123456789', 'https://site.test', now);
    const repeat = (tabId: number) => prepareSecretRun({ tabId, steps: [{ do: 'fill', ref: 'e3', samePassword: true }] }, home);
    expect(await repeat(41)).toMatchObject({ args: { steps: [{ value: 'Saved-Pass-0123456789', __daemon: { password: true, site: 'https://site.test' } }] } });
    expect(await repeat(42)).toEqual({ error: 'NO_NEW_PASSWORD' });
    rememberNewPassword(41, 'Saved-Pass-0123456789', 'https://site.test', now - 600_001);
    expect(await repeat(41)).toEqual({ error: 'NO_NEW_PASSWORD' });
  });

  function bitwardenMock(status = 'unlocked', fail = false) {
    const calls: { args: readonly string[]; input: string | undefined }[] = [];
    const run: BitwardenRunner = async (args, input) => {
      calls.push({ args, input });
      if (fail) throw new Error('down');
      if (args[0] === 'status') return JSON.stringify({ status });
      if (args[0] === 'encode') return Buffer.from(input ?? '').toString('base64');
      return '{}';
    };
    return { run, calls };
  }

  it('saves a captured key to .env and keeps its value out of the reply and later output', async () => {
    const key = 'sk-proj-CAPTURED0123456789';
    const prepared = await prepareSecretRun({ tabId: 1, steps: [{ do: 'click', ref: 'e1', saveSecret: target('CAPTURED_KEY', envFile) }] }, home);
    if (!('run' in prepared)) throw new Error('not prepared');
    const raw = { ok: true, results: [{ step: 0, do: 'click', ok: true, text: ` ${key}\n` }], steps: [{ index: 0, do: 'click', ok: true }],
      tree: { text: `[e1] button "Copiar" ${key}` } };
    const { result, attach } = await finishSecretRun(raw, prepared.run, { vault: null, bitwarden: bitwardenMock().run });
    expect(readEnvValue(envFile, 'CAPTURED_KEY')).toBe(key);
    const scrubbed = JSON.parse(sanitizeOutput(JSON.stringify(result)));
    const reply = attachSecrets(scrubbed, attach);
    expect(reply).toMatchObject({ ok: true, results: [{ step: 0, ok: true, secret: { name: 'CAPTURED_KEY', envFile, length: key.length, starts: 'sk-p' } }] });
    expect(JSON.stringify(reply)).not.toContain(key);
    expect(sanitizeOutput(`error near ${key}`)).toBe('error near [REDACTED]');
  });

  it('remembers the site a .env key was typed on and sends that list with the next use', async () => {
    upsertEnv(envFile, 'BOUND_KEY', 'bound-value');
    const fill = { tabId: 1, steps: [{ do: 'fill', ref: 'e1', fromEnv: target('BOUND_KEY', envFile) }] };
    const first = await prepareSecretRun(fill, home);
    if (!('run' in first)) throw new Error('not prepared');
    expect((first.args as { steps: { __daemon: { sites: string[] } }[] }).steps[0]!.__daemon.sites).toEqual([]);
    const raw = { ok: true, results: [{ step: 0, do: 'fill', ok: true, filled: true, origin: 'https://dashboard.example' }] };
    const { result } = await finishSecretRun(raw, first.run, { vault: null, bitwarden: bitwardenMock().run });
    expect(result).toEqual({ ok: true, results: [{ step: 0, do: 'fill', ok: true, filled: true }] });
    const second = await prepareSecretRun(fill, home);
    expect((second as { args: { steps: { __daemon: { sites: string[] } }[] } }).args.steps[0]!.__daemon.sites)
      .toEqual(['https://dashboard.example']);
    // A failed step teaches nothing.
    const failed = { ok: false, results: [{ step: 0, do: 'fill', ok: false, error: 'APPROVAL_DENIED', origin: 'https://evil.example' }] };
    await finishSecretRun(failed, first.run, { vault: null, bitwarden: bitwardenMock().run });
    const third = await prepareSecretRun(fill, home);
    expect((third as { args: { steps: { __daemon: { sites: string[] } }[] } }).args.steps[0]!.__daemon.sites)
      .toEqual(['https://dashboard.example']);
  });

  it('reports an empty or multi-line capture and still removes the text', async () => {
    const prepared = await prepareSecretRun({ tabId: 1, steps: [
      { do: 'read', ref: 'e1', saveSecret: target('EMPTY_KEY', envFile) },
      { do: 'read', ref: 'e2', saveSecret: target('LINES_KEY', envFile) },
    ], continueOnError: true }, home);
    if (!('run' in prepared)) throw new Error('not prepared');
    const raw = { ok: true, results: [{ step: 0, do: 'read', ok: true, text: '  ' }, { step: 1, do: 'read', ok: true, text: 'line-one\nline-two' }],
      steps: [{ index: 0, do: 'read', ok: true, value: '  ' }, { index: 1, do: 'read', ok: true, value: 'line-one\nline-two' }] };
    const { result } = await finishSecretRun(raw, prepared.run, { vault: null, bitwarden: bitwardenMock().run });
    expect(result).toEqual({ ok: false,
      results: [{ step: 0, do: 'read', ok: false, error: 'SECRET_EMPTY' }, { step: 1, do: 'read', ok: false, error: 'SECRET_EMPTY' }],
      steps: [{ index: 0, do: 'read', ok: false, error: 'SECRET_EMPTY' }, { index: 1, do: 'read', ok: false, error: 'SECRET_EMPTY' }] });
    expect(readEnvValue(envFile, 'LINES_KEY')).toBeUndefined();
  });

  async function accountRun(bitwarden: BitwardenRunner, vault: { upsert: ReturnType<typeof vi.fn> } | null, fillOk = true) {
    const prepared = await prepareSecretRun({ tabId: 1, steps: [
      { do: 'fill', ref: 'e1', newPassword: { username: 'ana@site.test' } }, { do: 'fill', ref: 'e2', samePassword: true },
      { do: 'click', ref: 'e3' },
    ], continueOnError: true }, home);
    if (!('run' in prepared)) throw new Error('not prepared');
    const password = prepared.run!.account!.password;
    const raw = { ok: false, results: [
      { step: 0, do: 'fill', ok: fillOk, filled: true, origin: 'https://site.test' },
      { step: 1, do: 'fill', ok: true, filled: true, origin: 'https://site.test' },
      { step: 2, do: 'click', ok: false, error: 'REF_STALE' },
    ] };
    const { result, attach } = await finishSecretRun(raw, prepared.run, { vault: vault as never, bitwarden });
    return { password, reply: attachSecrets(result, attach) as Record<string, unknown> };
  }

  it('saves a new account in the vault and Bitwarden without passing the password as an argument', async () => {
    const vault = { upsert: vi.fn(() => ({ id: 'saved' })) };
    const bitwarden = bitwardenMock();
    const { password, reply } = await accountRun(bitwarden.run, vault);
    expect(reply.account).toEqual({ username: 'ana@site.test', savedIn: ['browsen_vault', 'bitwarden'] });
    expect(JSON.stringify(reply)).not.toContain(password);
    expect(JSON.stringify(reply)).not.toContain('origin');
    expect(vault.upsert).toHaveBeenCalledExactlyOnceWith({ origin: 'https://site.test', username: 'ana@site.test',
      usernameHint: 'a…', password, allowBackgroundLogin: true });
    expect(bitwarden.calls.map(call => call.args)).toEqual([['status'], ['encode'], ['create', 'item']]);
    for (const call of bitwarden.calls) expect(call.args.join(' ')).not.toContain(password);
    const item = JSON.parse(bitwarden.calls[1]!.input!);
    expect(item).toMatchObject({ type: 1, name: 'site.test', notes: expect.stringMatching(/^Creada por Browsen el \d{4}-\d{2}-\d{2}$/),
      login: { username: 'ana@site.test', password, uris: [{ uri: 'https://site.test' }] } });
    expect(bitwarden.calls[2]!.input).toBe(Buffer.from(bitwarden.calls[1]!.input!).toString('base64'));
  });

  it.each([
    ['locked', bitwardenMock('locked').run, 'BITWARDEN_LOCKED'],
    ['logged out', bitwardenMock('unauthenticated').run, 'BITWARDEN_NOT_LOGGED_IN'],
    ['failing', bitwardenMock('unlocked', true).run, 'BITWARDEN_FAILED'],
  ])('keeps the vault copy when Bitwarden is %s', async (_label, run, failure) => {
    const vault = { upsert: vi.fn(() => ({ id: 'saved' })) };
    const { reply } = await accountRun(run, vault);
    expect(reply.account).toEqual({ username: 'ana@site.test', savedIn: ['browsen_vault'], bitwarden: failure });
    expect(vault.upsert).toHaveBeenCalledOnce();
  });

  it('still saves to Bitwarden when the vault fails, and saves nothing when the fill failed', async () => {
    const broken = { upsert: vi.fn(() => { throw new Error('DPAPI operation failed'); }) };
    expect((await accountRun(bitwardenMock().run, broken)).reply.account).toEqual({ username: 'ana@site.test', savedIn: ['bitwarden'] });
    const vault = { upsert: vi.fn(() => ({ id: 'saved' })) };
    const bitwarden = bitwardenMock();
    expect((await accountRun(bitwarden.run, vault, false)).reply).not.toHaveProperty('account');
    expect(vault.upsert).not.toHaveBeenCalled();
    expect(bitwarden.calls).toEqual([]);
  });
});

describe('Bitwarden session', () => {
  it('stores, reads and forgets the session key, and hands it to bw only through the environment', () => {
    const path = join(sandbox, 'Browsen', 'bitwarden.session');
    const session = new BitwardenSession(path, createDpapiCodec({ testMode: true }));
    expect(session.get()).toBeUndefined();
    session.set('session-key-123');
    expect(new BitwardenSession(path, createDpapiCodec({ testMode: true })).get()).toBe('session-key-123');
    expect(bitwardenEnv(session).BW_SESSION).toBe('session-key-123');
    session.forget();
    expect(session.get()).toBeUndefined();
    expect(bitwardenEnv(session).BW_SESSION).toBe(process.env.BW_SESSION);
  });

  it('never throws when bw prints something unexpected', async () => {
    await expect(saveBitwardenLogin({ origin: 'https://a.test', username: 'u', password: 'p4ssword' }, async () => 'not json'))
      .resolves.toBe('BITWARDEN_FAILED');
  });
});

describe('activity log', () => {
  it('records secret steps only by their key name', () => {
    const dir = join(sandbox, 'registro');
    const value = 'sk-live-LOGGED987654321';
    registerSessionSecret(value);
    new ActivityLog(dir).append({ tool: 'browsen_run', input: {}, startedAt: new Date(),
      result: { ok: true, result: { ok: true } }, activity: { evidence: [], steps: [
        { do: 'read', ref: 'e3', __daemon: { secret: `OPENAI_API_KEY -> proyecto${sep}.env`, log: 'Guardar clave OPENAI_API_KEY' } },
        { do: 'fill', ref: 'e4', value, __daemon: { password: true, log: 'Rellenar contraseña nueva' } },
        { do: 'fill', ref: 'e5', __daemon: { log: 'anything the agent wants' } },
      ] } });
    const text = readFileSync(join(dir, `${localLogDay()}.jsonl`), 'utf8');
    expect(JSON.parse(text).summary).toBe('Ejecutar pasos · Guardar clave OPENAI_API_KEY, Rellenar contraseña nueva, Rellenar un campo');
    expect(text).not.toContain(value);
  });

  it('does not track values too short to redact safely', () => {
    registerSessionSecret('abc');
    expect(sanitizeOutput('abc')).toBe('abc');
  });

  // Found by the final tester on 2026-12-18: a batch row value "1" turned every tab address into http://127.0.0.[REDACTED]:47901.
  it('does not redact batch row values too short to redact safely', () => {
    const release = trackScopedSecrets(new Set(['1', 'mock-row-value']));
    try {
      expect(sanitizeOutput('http://127.0.0.1:47901/status/1 mock-row-value')).toBe('http://127.0.0.1:47901/status/1 [REDACTED]');
    } finally { release(); }
  });
});

it('redacts a row value in form encoding', () => {
  const release = trackScopedSecrets(new Set(['mock row value']));
  try { expect(sanitizeOutput('mock+row+value')).toBe('[REDACTED]'); } finally { release(); }
});

describe('damaged secret-sites.json', () => {
  it('detects damaged secret-sites.json, warns on read, and backs up to .damaged before saving', async () => {
    const isolatedHome = join(sandbox, 'damaged-home');
    const isolatedProject = join(isolatedHome, 'app');
    const browsenDir = join(isolatedHome, '.browsen');
    mkdirSync(isolatedProject, { recursive: true });
    mkdirSync(browsenDir, { recursive: true });
    const envPath = join(isolatedProject, '.env');
    writeFileSync(envPath, 'API_KEY=sk-live-damaged-test-123456\n');
    const sitesPath = join(browsenDir, 'secret-sites.json');
    writeFileSync(sitesPath, '{corrupt json');

    expect(secretSitesDamage(isolatedHome)).toEqual({ path: sitesPath, damaged: true });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(readSecretSites(isolatedHome)).toEqual({});
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('Damaged secret sites file'));

      const prepared = await prepareSecretRun({ tabId: 1, steps: [
        { do: 'fill', ref: 'e1', fromEnv: target('API_KEY', envPath) },
      ] }, isolatedHome);
      if (!('run' in prepared)) throw new Error('not prepared');
      await finishSecretRun(
        { ok: true, results: [{ step: 0, do: 'fill', ok: true, filled: true, origin: 'https://api.example' }] },
        prepared.run,
        { vault: null, bitwarden: async () => '' },
      );

      expect(readFileSync(`${sitesPath}.damaged`, 'utf8')).toBe('{corrupt json');
      expect(secretSitesDamage(isolatedHome).damaged).toBe(false);
      expect(Object.values(readSecretSites(isolatedHome))).toEqual([['https://api.example']]);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('marks non-array or non-string entries as damaged and tolerates backup copy errors', async () => {
    const isolatedHome = join(sandbox, 'damaged-struct-home');
    const isolatedProject = join(isolatedHome, 'app');
    const browsenDir = join(isolatedHome, '.browsen');
    mkdirSync(isolatedProject, { recursive: true });
    mkdirSync(browsenDir, { recursive: true });
    const envPath = join(isolatedProject, '.env');
    writeFileSync(envPath, 'API_KEY=sk-live-struct-test-123456\n');
    const sitesPath = join(browsenDir, 'secret-sites.json');

    writeFileSync(sitesPath, JSON.stringify({ 'a|MI_CLAVE': 'http://tienda.test' }));
    expect(secretSitesDamage(isolatedHome)).toEqual({ path: sitesPath, damaged: true });

    writeFileSync(sitesPath, JSON.stringify({ 'a|MI_CLAVE': [123] }));
    expect(secretSitesDamage(isolatedHome)).toEqual({ path: sitesPath, damaged: true });

    // Force copyFileSync to fail by placing a directory at the .damaged backup path.
    mkdirSync(`${sitesPath}.damaged`, { recursive: true });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const prepared = await prepareSecretRun({ tabId: 1, steps: [
        { do: 'fill', ref: 'e1', fromEnv: target('API_KEY', envPath) },
      ] }, isolatedHome);
      if (!('run' in prepared)) throw new Error('not prepared');
      await finishSecretRun(
        { ok: true, results: [{ step: 0, do: 'fill', ok: true, filled: true, origin: 'https://api.example' }] },
        prepared.run,
        { vault: null, bitwarden: async () => '' },
      );
      expect(secretSitesDamage(isolatedHome).damaged).toBe(false);
      expect(Object.values(readSecretSites(isolatedHome))).toContainEqual(['https://api.example']);
    } finally {
      errSpy.mockRestore();
    }
  });
});
