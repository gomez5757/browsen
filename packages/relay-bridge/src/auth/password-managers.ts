import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { createHash } from 'node:crypto';
import type { PiiScrubber } from '../pii/scrubber.js';
import { bitwardenEnv } from './bitwarden.js';
import { generateTotp, parseTotpUri } from './totp.js';
import { CredentialVault, normalizeLoginOrigin } from './vault.js';
import type { BlindLoginField, BlindLoginTokens } from './vault.js';

const programs = {
  bitwarden: 'bw',
  onepassword: 'op',
  keepassxc: 'keepassxc-cli',
  dashlane: 'dcli',
  proton_pass: 'pass-cli',
} as const;
type ExternalProvider = keyof typeof programs;
type Program = typeof programs[ExternalProvider];
export type ProviderId = 'browsen_vault' | ExternalProvider;
export type CommandRunner = (program: Program, args: readonly string[], options: {
  signal: AbortSignal;
}) => Promise<string>;

const names: Record<ProviderId, string> = {
  browsen_vault: 'Bóveda de Browsen', bitwarden: 'Bitwarden', onepassword: '1Password',
  keepassxc: 'KeePassXC', dashlane: 'Dashlane', proton_pass: 'Proton Pass',
};
const unlock: Record<ProviderId, string> = {
  browsen_vault: process.platform === 'win32' ? 'Abre Browsen desde la cuenta de Windows que creó la bóveda.' : 'Hace falta el llavero del sistema abierto; sin él no se pueden guardar contraseñas.',
  bitwarden: 'Inicia sesión con bw login y desbloquea la bóveda con bw unlock en esta terminal.',
  onepassword: 'Desbloquea 1Password y activa la integración con su herramienta de terminal.',
  keepassxc: 'Configura la ruta de la base en BROWSEN_KEEPASSXC_DATABASE y, si usa un archivo de clave, en BROWSEN_KEEPASSXC_KEY_FILE.',
  dashlane: 'Inicia sesión en Dashlane desde esta terminal con dcli sync.',
  proton_pass: 'Inicia sesión en Proton Pass desde esta terminal con pass-cli login.',
};
type ProviderStatus = 'ready' | 'locked' | 'not_installed';
export interface PasswordManagerStatus {
  id: ProviderId;
  name: string;
  status: ProviderStatus;
  guidance: string;
}

type Vault = Pick<CredentialVault, 'listEntries' | 'issueBlindTokens' | 'isUsername'> & Partial<Pick<CredentialVault, 'probe'>>;
interface KeePassDatabase { path: string; keyFile?: string }
interface ProviderOptions { vault?: Vault | null; keepassxc?: KeePassDatabase }
interface HubOptions extends ProviderOptions { runner?: CommandRunner; isPanicActive?: () => boolean }


function keepassOptions(database?: KeePassDatabase): string[] | undefined {
  const path = database?.path ?? process.env.BROWSEN_KEEPASSXC_DATABASE;
  const keyFile = database ? database.keyFile : process.env.BROWSEN_KEEPASSXC_KEY_FILE;
  if (!path || !isAbsolute(path) || (keyFile !== undefined && !isAbsolute(keyFile))) return undefined;
  return ['--no-password', ...(keyFile ? ['--key-file', keyFile] : []), path];
}

function executable(program: Program): string | undefined {
  if (process.platform !== 'win32') return program;
  const dirs = (process.env.PATH ?? '').split(delimiter).map(path => path.replace(/^"(.*)"$/, '$1'));
  if (program === 'keepassxc-cli' && process.env.ProgramFiles) dirs.push(join(process.env.ProgramFiles, 'KeePassXC'));
  return dirs.filter(isAbsolute).map(dir => join(dir, program + '.exe')).find(existsSync);
}

const defaultRunner: CommandRunner = (program, args, { signal }) => new Promise((resolve, reject) => {
  const file = executable(program);
  if (!file) {
    reject(Object.assign(new Error('Password manager unavailable'), { code: 'ENOENT' }));
    return;
  }
  const child = execFile(file, [...args], {
    // bw uses the session stored by `browsen bitwarden`, if any.
    ...(program === 'bw' && { env: bitwardenEnv() }), signal, timeout: 8_000, killSignal: 'SIGKILL', windowsHide: true,
    encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, shell: false,
  }, (error, stdout) => {
    if (error) reject(Object.assign(new Error('Password manager command failed'), { code: error.code }));
    else resolve(stdout);
  });
  child.stdin?.end();
});

// Strip command output and arguments from failures before they can reach a caller.
type Query = (provider: ExternalProvider, args: readonly string[]) => Promise<string>;
function createQuery(runner: CommandRunner, signal?: AbortSignal, isPanicActive?: () => boolean): Query {
  return async (provider, args) => {
    signal?.throwIfAborted();
    if (isPanicActive?.()) throw new Error('PANIC_ACTIVE');
    const deadline = AbortSignal.timeout(8_000);
    const commandSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const stdout = await runner(programs[provider], args, { signal: commandSignal });
    commandSignal.throwIfAborted();
    if (isPanicActive?.()) throw new Error('PANIC_ACTIVE');
    return stdout;
  };
}

type JsonObject = Record<string, unknown>;
const object = (value: unknown): JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const str = (value: unknown): string => typeof value === 'string' ? value : '';
const json = (value: string): unknown => JSON.parse(value.trim().replace(/^\uFEFF/, ''));
const idValue = (value: unknown): string => /^[a-z\d][a-z\d_.=+-]{0,255}$/i.test(str(value)) ? str(value) : '';
const otpCode = (value: string): string | undefined => /^\d{6,8}$/.test(value.trim()) ? value.trim() : undefined;
const dashlaneProbe = ['password', '-o', 'json', 'id=00000000-0000-0000-0000-000000000000'];

async function isReady(id: ExternalProvider, query: Query, keepassxc?: KeePassDatabase): Promise<boolean> {
  switch (id) {
    case 'bitwarden': return object(json(await query(id, ['status']))).status === 'unlocked';
    case 'onepassword': return Array.isArray(json(await query(id, ['vault', 'list', '--format', 'json'])));
    case 'keepassxc': {
      const args = keepassOptions(keepassxc);
      if (!args) return false;
      await query(id, ['db-info', '-q', ...args]);
      return true;
    }
    case 'dashlane': return Array.isArray(json(await query(id, dashlaneProbe)));
    case 'proton_pass': return Array.isArray(object(json(await query(id, ['vault', 'list', '--output', 'json']))).vaults);
  }
}

function statusFor(id: ProviderId, status: ProviderStatus): PasswordManagerStatus {
  const name = names[id];
  const guidance = status === 'ready' ? 'Listo para usar.' : status === 'locked' ? unlock[id] :
    id === 'browsen_vault' ? 'La bóveda de Browsen está disponible en Windows.' :
      `Instala la herramienta de terminal de ${name} (${programs[id]}).`;
  return { id, name, status, guidance };
}

export async function detectPasswordManagers(
  runner: CommandRunner = defaultRunner,
  { vault = CredentialVault.default(), keepassxc }: ProviderOptions = {},
  signal?: AbortSignal,
): Promise<PasswordManagerStatus[]> {
  signal?.throwIfAborted();
  let local: ProviderStatus = 'not_installed';
  if (vault) {
    try {
      vault.listEntries();
      vault.probe?.();
      local = 'ready';
    } catch {
      local = 'locked';
    }
  }
  const query = createQuery(runner, signal);
  const external = await Promise.all((Object.keys(programs) as ExternalProvider[]).map(async id => {
    try {
      await query(id, ['--version']);
    } catch (error) {
      return statusFor(id, object(error).code === 'ENOENT' ? 'not_installed' : 'locked');
    }
    try {
      return statusFor(id, await isReady(id, query, keepassxc) ? 'ready' : 'locked');
    } catch {
      return statusFor(id, 'locked');
    }
  }));
  signal?.throwIfAborted();
  return [statusFor('browsen_vault', local), ...external];
}

export interface PasswordManagerAccount {
  id: string;
  label: string;
  usernameHint: string;
  provider: ProviderId;
}
export type PasswordManagerResult =
  | { status: 'ready'; tokens: BlindLoginTokens }
  | { status: 'account_selection_required'; accounts: PasswordManagerAccount[] }
  | { status: 'not_found' | 'invalid_origin' | 'PANIC_ACTIVE' };

interface Credentials {
  password: string;
  totp?: (() => string | undefined) | undefined;
}
interface Candidate {
  provider: ProviderId;
  key: string;
  title: string;
  username: string;
  localHint?: string;
  load?(signal?: AbortSignal): Promise<Credentials | undefined>;
}

function matchesOrigin(origin: string, ...urls: unknown[]): boolean {
  return urls.some(raw => {
    if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw) || /[\u0000-\u0020\\]/.test(raw)) return false;
    try {
      return normalizeLoginOrigin(raw) === origin;
    } catch {
      return false;
    }
  });
}

function localTotp(value: unknown): Credentials['totp'] {
  const raw = str(value);
  if (!raw) return undefined;
  try {
    const config = /^otpauth:/i.test(raw) ? parseTotpUri(raw) : undefined;
    const secret = config?.secret ?? raw;
    generateTotp(secret, Date.now(), config);
    return () => generateTotp(secret, Date.now(), config);
  } catch {
    return undefined;
  }
}

async function tryOtp(read: () => Promise<string>): Promise<Credentials['totp']> {
  try {
    const code = otpCode(await read());
    const expiresAt = Date.now() + 30_000;
    return code ? () => Date.now() < expiresAt ? code : undefined : undefined;
  } catch {
    return undefined;
  }
}

async function bitwarden(origin: string, query: Query): Promise<Candidate[]> {
  const items = list(json(await query('bitwarden', ['list', 'items', '--url', origin])));
  return items.flatMap(raw => {
    const item = object(raw);
    const login = object(item.login);
    const key = idValue(item.id);
    const username = str(login.username);
    const password = str(login.password);
    if (!key || !username || !password || !matchesOrigin(origin, ...list(login.uris).map(uri => object(uri).uri))) return [];
    const seed = str(login.totp);
    return [{ provider: 'bitwarden', key, title: str(item.name), username, load: async () => ({
      password, totp: seed ? await tryOtp(() => query('bitwarden', ['get', 'totp', key])) : undefined,
    }) }];
  });
}

async function onePassword(origin: string, query: Query): Promise<Candidate[]> {
  const urls = (item: JsonObject) => list(item.urls).map(url => object(url).href);
  const items = list(json(await query('onepassword', ['item', 'list', '--format', 'json'])));
  const candidates: Candidate[] = [];
  for (const raw of items) {
    const item = object(raw);
    const key = idValue(item.id);
    if (!key || !matchesOrigin(origin, ...urls(item))) continue;
    const vaultId = idValue(object(item.vault).id);
    const args = ['item', 'get', key, ...(vaultId ? ['--vault', vaultId] : [])];
    const detail = object(json(await query('onepassword', [...args, '--format', 'json', '--reveal'])));
    if (detail.id !== key || !matchesOrigin(origin, ...urls(detail))) continue;
    const fields = list(detail.fields).map(object);
    const field = (purpose: string) => str(fields.find(field => field.purpose === purpose)?.value);
    const username = field('USERNAME');
    const password = field('PASSWORD');
    if (!username || !password) continue;
    const hasOtp = fields.some(field => field.type === 'OTP');
    candidates.push({ provider: 'onepassword', key: `${vaultId}/${key}`, title: str(item.title), username,
      load: async () => ({ password, totp: hasOtp ? await tryOtp(() => query('onepassword', [...args, '--otp'])) : undefined }),
    });
  }
  return candidates;
}

async function keepass(origin: string, query: Query, database?: KeePassDatabase): Promise<Candidate[]> {
  const args = keepassOptions(database);
  if (!args) return [];
  const candidates: Candidate[] = [];
  const hits = await query('keepassxc', ['search', '-q', ...args, `url:${new URL(origin).hostname}`]);
  for (const key of new Set(hits.trimEnd().split(/\r?\n/))) {
    if (!/^[\p{L}\p{N} /_.()@-]{1,512}$/u.test(key) || key.startsWith('-')) continue;
    const show = (...flags: string[]) => query('keepassxc', ['show', '-q', ...flags, ...args, key]);
    const attribute = async (name: string) => (await show('-s', '-a', name)).replace(/\r?\n$/, '');
    if (!matchesOrigin(origin, await attribute('URL'))) continue;
    const username = await attribute('Username');
    if (!username) continue;
    candidates.push({ provider: 'keepassxc', key, title: key.split('/').at(-1) ?? '', username, load: async () => {
      // Verify the entry again in case the database was edited after the search.
      if (!matchesOrigin(origin, await attribute('URL')) || await attribute('Username') !== username) return undefined;
      const password = await attribute('Password');
      if (!matchesOrigin(origin, await attribute('URL'))) return undefined;
      return { password, totp: await tryOtp(() => show('--totp')) };
    } });
  }
  return candidates;
}

async function dashlane(origin: string, query: Query): Promise<Candidate[]> {
  const items = list(json(await query('dashlane', ['password', '-o', 'json', `url=${new URL(origin).hostname}`])));
  return items.flatMap(raw => {
    const item = object(raw);
    const key = str(item.id);
    const username = str(item.login) || str(item.email);
    const password = str(item.password);
    if (!key || !username || !password || !matchesOrigin(origin, item.url)) return [];
    const seed = item.otpUrl || item.otpSecret;
    return [{ provider: 'dashlane', key, title: str(item.title), username,
      load: async () => ({ password, totp: localTotp(seed) }),
    }];
  });
}

async function proton(origin: string, query: Query): Promise<Candidate[]> {
  const vaults = list(object(json(await query('proton_pass', ['vault', 'list', '--output', 'json']))).vaults);
  const candidates: Candidate[] = [];
  for (const share of new Set(vaults.map(vault => idValue(object(vault).share_id)).filter(Boolean))) {
    const items = list(object(json(await query('proton_pass',
      ['item', 'list', '--output', 'json', '--share-id', share, '--filter-type', 'login', '--filter-state', 'active']))).items);
    for (const raw of items) {
      const item = object(raw);
      const key = idValue(item.id);
      if (!key || item.share_id !== share || item.item_type !== 'login') continue;
      const detail = object(json(await query('proton_pass',
        ['item', 'view', '--share-id', share, '--item-id', key, '--output', 'json'])));
      const entry = object(detail.item);
      if (entry.id !== key || entry.share_id !== share) continue;
      const content = object(entry.content);
      const login = object(object(content.content).Login);
      const username = str(login.username) || str(login.email);
      const password = str(login.password);
      if (!username || !password || !matchesOrigin(origin, ...list(login.urls))) continue;
      const seed = login.totp_uri;
      candidates.push({ provider: 'proton_pass', key: `${share}/${key}`, title: str(content.title), username,
        load: async () => ({ password, totp: localTotp(seed) }),
      });
    }
  }
  return candidates;
}

function issueBlindFillTokens(
  username: string, credentials: Credentials, origin: string, sessionId: string,
  scrubber: PiiScrubber, panic: () => boolean,
): BlindLoginTokens {
  const expiresAt = Date.now() + 120_000;
  const issued: string[] = [];
  const bind = (targetField: BlindLoginField, get: () => string | undefined): string => {
    const ref = scrubber.registerOpaqueValue(() => panic() ? undefined : get(),
      { sourceOrigin: origin, targetField, sessionId }, expiresAt);
    issued.push(ref);
    return ref;
  };
  try {
    const tokens = { username: bind('username', () => username), password: bind('password', () => credentials.password) };
    return credentials.totp ? { ...tokens, totp: bind('totp', credentials.totp) } : tokens;
  } catch (error) {
    for (const ref of issued) scrubber.revokeOpaqueRef(ref);
    throw error;
  }
}

const fold = (value: string) => value.trim().normalize('NFC').toLowerCase();
const accountId = ({ provider, key }: Candidate) =>
  createHash('sha256').update(JSON.stringify([provider, key])).digest('base64url');

function accountSummary(candidate: Candidate): PasswordManagerAccount {
  const { provider, title, username, localHint } = candidate;
  const clean = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 120);
  const hint = clean(localHint ?? (username ? `${[...username][0]}…` : ''));
  return { provider, id: accountId(candidate), label: clean(title) || names[provider], usernameHint: hint };
}

export class PasswordManagerHub {
  readonly #runner: CommandRunner;
  readonly #vault: Vault | undefined;
  readonly #keepassxc: KeePassDatabase | undefined;
  readonly #isPanicActive: () => boolean;

  constructor({ runner = defaultRunner, vault = CredentialVault.default(), keepassxc, isPanicActive = () => false }: HubOptions = {}) {
    this.#runner = runner;
    this.#vault = vault ?? undefined;
    this.#keepassxc = keepassxc;
    this.#isPanicActive = isPanicActive;
  }

  async resolve({ origin: input, sessionId, scrubber, accountHint, signal, vault = this.#vault }: {
    origin: string; sessionId: string; scrubber: PiiScrubber; accountHint?: string; signal?: AbortSignal; vault?: Vault;
  }): Promise<PasswordManagerResult> {
    const panic = () => signal?.aborted === true || this.#isPanicActive();
    const halted = { status: 'PANIC_ACTIVE' } as const;
    if (panic()) return halted;
    let origin: string;
    try {
      origin = normalizeLoginOrigin(input);
      if (input !== origin || /[\s\\]/.test(input)) return { status: 'invalid_origin' };
    } catch {
      return { status: 'invalid_origin' };
    }
    const query = createQuery(this.#runner, signal, this.#isPanicActive);
    const local = this.#localCandidates(vault, origin);
    const sources = await Promise.allSettled([
      bitwarden(origin, query), onePassword(origin, query), keepass(origin, query, this.#keepassxc),
      dashlane(origin, query), proton(origin, query),
    ]);
    if (panic()) return halted;
    const all = [...local, ...sources.flatMap(result => result.status === 'fulfilled' ? result.value : [])];
    const candidates = [...new Map(all.map(candidate => [accountId(candidate), candidate])).values()];
    const hint = fold(accountHint ?? '');
    const matches = hint ? candidates.filter(candidate =>
      accountId(candidate) === accountHint || fold(candidate.title) === hint || fold(candidate.username) === hint ||
      fold(candidate.localHint ?? '') === hint ||
      // The vault shows only a first letter: ask it whether the whole name is this one.
      (candidate.provider === 'browsen_vault' && vault?.isUsername(candidate.key, hint))) : [];
    const [only] = candidates.length === 1 ? candidates : [];
    // The vault may keep no name to compare; a name that is known and differs is another account.
    const selected = matches.length === 1 ? matches[0] : only && (!hint || (!only.username && !only.localHint)) ? only : undefined;
    if (!selected) {
      return candidates.length ? { status: 'account_selection_required', accounts: candidates.map(accountSummary) }
        : { status: 'not_found' };
    }
    try {
      const credentials = await selected.load?.();
      if (panic()) return halted;
      const tokens = selected.provider === 'browsen_vault' ? vault?.issueBlindTokens(origin, sessionId, scrubber, selected.key) :
        credentials?.password ? issueBlindFillTokens(selected.username, credentials, origin, sessionId, scrubber, panic) : undefined;
      if (panic()) {
        if (tokens) for (const ref of Object.values(tokens)) scrubber.revokeOpaqueRef(ref);
        return halted;
      }
      return tokens ? { status: 'ready', tokens } : { status: 'not_found' };
    } catch {
      return panic() ? halted : { status: 'not_found' };
    }
  }

  #localCandidates(vault: Vault | undefined, origin: string): Candidate[] {
    try {
      return vault?.listEntries().filter(entry => entry.origin === origin && entry.allowBackgroundLogin)
        .map(entry => ({ provider: 'browsen_vault', key: entry.id, title: names.browsen_vault,
          username: '', localHint: entry.usernameHint })) ?? [];
    } catch {
      return [];
    }
  }
}
