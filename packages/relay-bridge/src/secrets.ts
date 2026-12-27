import { checkedTarget, checkedText, publishText } from './site-policy.js';
import { writeVerifiedFile } from './io/verified-file.js';
import { execFile } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { saveBitwardenLogin, type BitwardenRunner } from './auth/bitwarden.js';
import type { CredentialVault } from './auth/vault.js';
import { registerSessionSecret } from './pii/scrubber.js';

// Secrets that agents move without seeing: API keys copied from a page into a project .env file,
// keys from a .env file typed into a site, and new account passwords. The daemon holds every value;
// replies only carry names, lengths and the first characters.

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonRecord = { [key: string]: Json };

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const failWith = (code: string): never => { throw new Error(code); };

const NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
const BLOCKED_FOLDERS = new Set(['appdata', 'node_modules', '.git', '.ssh', '.aws', '.gnupg', '.azure', '.kube', '.docker',
  '.pki', '.config', '.password-store', '.mozilla', 'keychains', '.browsen', '.codex']);

export interface EnvTarget { name: string; envFile: string; label: string }

function insideGitRepo(folder: string): boolean {
  for (let dir = folder; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return true;
    if (dirname(dir) === dir) return false;
  }
}

// git is run directly, never through a shell; any failure counts as "not ignored".
function gitIgnores(folder: string, file: string): Promise<boolean> {
  return new Promise(done => {
    // A project's own git config must not start other programs from here.
    execFile('git', ['-c', 'core.fsmonitor=false', 'check-ignore', '-q', '--', file], { cwd: folder, windowsHide: true, timeout: 10_000, shell: false },
      error => done(!error));
  });
}

/** Checks a { name, envFile } target. Fails INVALID_SECRET_TARGET or ENV_NOT_IGNORED. */
export async function checkEnvTarget(raw: unknown, home = homedir()): Promise<EnvTarget> {
  const invalid = () => failWith('INVALID_SECRET_TARGET');
  if (!isRecord(raw) || Object.keys(raw).some(key => key !== 'name' && key !== 'envFile')) invalid();
  const { name, envFile } = raw as JsonRecord;
  if (typeof name !== 'string' || !NAME.test(name) || typeof envFile !== 'string' || envFile.length > 1024 ||
      !isAbsolute(envFile) || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(envFile)) ||
      /[\u0000-\u001f"*?<>|:]/.test(envFile.slice(process.platform === 'win32' ? 2 : 0)) ||
      envFile.split(/[\\/]/).some(part => part === '..' || /[. ]$/.test(part))) invalid();
  const file = resolve(envFile as string);
  const base = basename(file);
  if (!/^\.env(?:\.[\w.-]+)?$/.test(base)) invalid();
  try { checkedTarget(file); } catch { invalid(); }
  let folder = '';
  let root = '';
  try {
    folder = realpathSync.native(dirname(file));
    root = realpathSync.native(home);
  } catch { invalid(); }
  if (!statSync(folder).isDirectory() || /^\/(?:etc|proc|sys|dev|boot|root|private\/etc)(?:\/|$)/.test(folder) ||
      /^[a-z]:\\(?:windows|programdata)(?:\\|$)/i.test(folder)) invalid();
  const path = relative(root, folder);
  if (path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path) ||
      path.split(sep).some(part => BLOCKED_FOLDERS.has(part.toLowerCase()))) invalid();
  const target = join(folder, base);
  if (insideGitRepo(folder) && !await gitIgnores(folder, target)) failWith('ENV_NOT_IGNORED');
  return { name: name as string, envFile: target, label: `${name as string} -> ${basename(folder)}${sep}${base}` };
}

const quote = (value: string) => /[\s#"'\\]/.test(value) ? `"${value.replace(/[\\"]/g, char => `\\${char}`)}"` : value;
const keyLine = (name: string, rest = '') => new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=${rest}`);

/** Sets NAME=value in a .env file, keeping every other line and the line endings; written atomically. */
export function upsertEnv(file: string, name: string, value: string): void {
  const identity = checkedTarget(file).identity;
  publishText(file, updatedEnv(file, name, value), identity);
}

function updatedEnv(file: string, name: string, value: string) {
  if (!NAME.test(name) || /[\r\n\0]/.test(value)) failWith('INVALID_SECRET_TARGET');
  const text = checkedText(file);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const line = `${name}=${quote(value)}`;
  const key = keyLine(name);
  let found = false;
  let open: string | undefined;
  const lines = text.split(/\r?\n/).flatMap(current => {
    // The rest of a value that took several lines goes with it.
    if (open) { if (current.replace(/\\./g, '').includes(open)) open = undefined; return []; }
    if (!key.test(current)) return [current];
    const [, mark, rest] = /=\s*(["'])(.*)$/.exec(current) ?? [];
    if (mark && !rest!.replace(/\\./g, '').includes(mark) && text.slice(text.indexOf(current) + current.length).includes(mark)) open = mark;
    if (found) return [];
    found = true;
    return [line];
  });
  if (!found) lines.splice(lines.at(-1) === '' ? lines.length - 1 : lines.length, 0, line);
  return lines.join(eol);
}

// The general verified-file API intentionally excludes .env. Stage a private sibling
// through it, then publish only if the approved target and its parent still match.
async function saveEnv(target: EnvTarget, value: string, home?: string) {
  const { name, envFile } = await checkEnvTarget({ name: target.name, envFile: target.envFile }, home);
  const identity = checkedTarget(envFile).identity;
  const temporary = join(dirname(envFile), `.${randomUUID()}.tmp`);
  const data = Buffer.from(updatedEnv(envFile, name, value));
  try {
    await writeVerifiedFile(temporary, data, 4 * 1024 * 1024);
    if (identity !== checkedTarget(envFile).identity || !checkedTarget(temporary).stat) failWith('INVALID_SECRET_TARGET');
    renameSync(temporary, envFile);
  } finally {
    data.fill(0);
    rmSync(temporary, { force: true });
  }
}

/** Reads NAME from a .env file; undefined when the file or a non-empty value is missing. */
export function readEnvValue(file: string, name: string): string | undefined {
  let text: string;
  try { text = checkedText(file); } catch { return undefined; }
  const key = keyLine(name, '(.*)$');
  const lines = text.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const raw = key.exec(line)?.[1]?.trim();
    if (raw === undefined) continue;
    // A quoted value may take several lines, as a private key does.
    const whole = [raw, ...lines.slice(index + 1)].join('\n');
    const double = /^"((?:[^"\\]|\\.)*)"/.exec(whole);
    const single = /^'([^']*)'/.exec(whole);
    const value = double ? double[1]!.replace(/\\(.)/g, '$1') : single ? single[1]! : raw.replace(/\s+#.*$/, '');
    return value || undefined;
  }
  return undefined;
}

const CHARSETS = ['abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', '0123456789', '!@#$%*-_'];

/** A random password with at least one character of each class in use. */
export function generatePassword(length = 24, symbols = true): string {
  if (!Number.isInteger(length) || length < 12 || length > 64) failWith('INVALID_NEW_PASSWORD');
  const sets = symbols ? CHARSETS : CHARSETS.slice(0, 3);
  const all = sets.join('');
  const pick = (chars: string) => chars[randomInt(chars.length)]!;
  const chars = [...sets.map(pick), ...Array.from({ length: length - sets.length }, () => pick(all))];
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join('');
}

function newPasswordOptions(raw: unknown): { username: string; length: number; symbols: boolean } {
  if (!isRecord(raw) || Object.keys(raw).some(key => !['username', 'length', 'symbols'].includes(key))) failWith('INVALID_NEW_PASSWORD');
  const { username, length = 24, symbols = true } = raw as JsonRecord;
  if (typeof username !== 'string' || !username.trim() || username.length > 256 ||
      typeof length !== 'number' || typeof symbols !== 'boolean') failWith('INVALID_NEW_PASSWORD');
  return { username: (username as string).trim(), length: length as number, symbols: symbols as boolean };
}

export interface SecretRun {
  marked: Set<number>;
  saves: Map<number, EnvTarget>;
  /** fromEnv steps, so the site a key was typed on is remembered for that key. */
  fills?: Map<number, EnvTarget>;
  home?: string | undefined;
  account?: { step: number; username: string; password: string; stagedOrigin?: string; stagedId?: string; tabId?: number };
}
const SECRET_FIELDS = ['saveSecret', 'fromEnv', 'newPassword', 'samePassword'];

// The sites (origins) each .env key was typed on with the user's approval. Typing it anywhere else asks the
// user again at every permission level, so a page cannot talk an agent into sending the key to another site.
const sitesFile = (home = homedir()) => join(home, '.browsen', 'secret-sites.json');
const siteKey = (target: EnvTarget) => `${process.platform === 'win32' ? target.envFile.toLowerCase() : target.envFile}|${target.name}`;

function loadSecretSites(home?: string): { sites: Record<string, string[]>; damaged: boolean; path: string } {
  const path = sitesFile(home);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { sites: {}, damaged: false, path };
    return { sites: {}, damaged: true, path };
  }
  if (!text.trim()) return { sites: {}, damaged: true, path };
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) return { sites: {}, damaged: true, path };
    let damaged = false;
    const sites: Record<string, string[]> = {};
    for (const [key, list] of Object.entries(parsed)) {
      if (!Array.isArray(list)) {
        damaged = true;
        sites[key] = [];
      } else {
        const valid = list.filter((site): site is string => typeof site === 'string');
        if (valid.length !== list.length) damaged = true;
        sites[key] = valid;
      }
    }
    return { sites, damaged, path };
  } catch {
    return { sites: {}, damaged: true, path };
  }
}

/** Reports whether secret-sites.json exists and cannot be parsed as a valid object. */
export function secretSitesDamage(home?: string): { path: string; damaged: boolean } {
  const { path, damaged } = loadSecretSites(home);
  return { path, damaged };
}

export function readSecretSites(home?: string): Record<string, string[]> {
  const { sites, damaged, path } = loadSecretSites(home);
  if (damaged) {
    console.error(`[browsen] Damaged secret sites file: ${path}. Remembered secrets will not be redacted after restart.`);
  }
  return sites;
}
/** After a restart, hides again the keys typed on some site. Their values are only in their .env files. */
export function registerRememberedSecrets(home?: string): void {
  for (const key of Object.keys(readSecretSites(home))) {
    const cut = key.lastIndexOf('|');
    registerSessionSecret(readEnvValue(key.slice(0, cut), key.slice(cut + 1)) ?? '');
  }
}
function rememberSecretSites(home: string | undefined, added: [EnvTarget, string][]): void {
  if (!added.length) return;
  const { sites, damaged, path: file } = loadSecretSites(home);
  if (damaged) {
    console.error(`[browsen] Backing up damaged secret sites file to ${file}.damaged before saving new entries.`);
    try { copyFileSync(file, `${file}.damaged`); } catch { /* Best-effort backup when permissions restrict copying. */ }
  }
  for (const [target, origin] of added) {
    const list = sites[siteKey(target)] ??= [];
    if (!list.includes(origin)) list.push(origin);
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(sites, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, file);
  } finally { rmSync(temporary, { force: true }); }
}

// The last saved new password per tab, so a run cut short (for example by another extension's
// frame) can still repeat it in a later run on the same tab.
const recentPasswords = new Map<number, { password: string; origin: string; until: number }>();
export function rememberNewPassword(tabId: number, password: string, origin: string, now = Date.now()): void {
  for (const [id, entry] of recentPasswords) if (entry.until <= now) recentPasswords.delete(id);
  recentPasswords.set(tabId, { password, origin, until: now + 600_000 });
}
const recentPassword = (tabId: Json | undefined, now = Date.now()) => {
  const entry = typeof tabId === 'number' ? recentPasswords.get(tabId) : undefined;
  return entry && entry.until > now ? entry : undefined;
};

/**
 * Validates the secret fields of tab.run steps and turns them into daemon-marked steps. The marker sits
 * under __daemon, which agents can never set; the extension treats marked steps as delicate.
 */
export async function prepareSecretRun(args: Json, home?: string): Promise<{ args: Json; run?: SecretRun } | { error: string }> {
  if (!isRecord(args) || !Array.isArray(args.steps) ||
      !args.steps.some(step => isRecord(step) && SECRET_FIELDS.some(key => key in step))) return { args };
  const run: SecretRun = { marked: new Set(), saves: new Map(), fills: new Map(), home };
  try {
    const steps: Json[] = [];
    for (const [index, raw] of args.steps.entries()) {
      if (!isRecord(raw) || !SECRET_FIELDS.some(key => key in raw)) {
        steps.push(raw);
        continue;
      }
      const { saveSecret, fromEnv, newPassword, samePassword, ...step } = raw;
      if ([saveSecret, fromEnv, newPassword, samePassword].filter(field => field !== undefined).length !== 1) failWith('INVALID_SECRET_TARGET');
      run.marked.add(index);
      if (saveSecret !== undefined) {
        if (step.do !== 'read' && step.do !== 'click') failWith('INVALID_SECRET_TARGET');
        const target = await checkEnvTarget(saveSecret, home);
        run.saves.set(index, target);
        // First, where a long name cannot push it out of the question.
        const replaces = readEnvValue(target.envFile, target.name) === undefined ? '' : 'sustituye la que hay: ';
        steps.push({ ...step, __daemon: { secret: replaces + target.label, log: `Guardar clave ${target.name}` } });
        continue;
      }
      if (step.do !== 'fill' || step.value !== undefined) failWith('INVALID_SECRET_TARGET');
      if (fromEnv !== undefined) {
        const target = await checkEnvTarget(fromEnv, home);
        const value = readEnvValue(target.envFile, target.name) ?? failWith('SECRET_NOT_FOUND');
        registerSessionSecret(value);
        run.fills!.set(index, target);
        const sites = readSecretSites(home)[siteKey(target)] ?? [];
        steps.push({ ...step, value, __daemon: { secret: `${target.label.replace(' -> ', ' (')}) -> `, host: true, sites, log: `Escribir la clave ${target.name}` } });
      } else if (newPassword !== undefined) {
        if (run.account) failWith('INVALID_NEW_PASSWORD');
        const { username, length, symbols } = newPasswordOptions(newPassword);
        const password = generatePassword(length, symbols);
        registerSessionSecret(password);
        run.account = { step: index, username, password };
        steps.push({ ...step, value: password, __daemon: { password: true, log: 'Rellenar contraseña nueva' } });
      } else {
        if (samePassword !== true) failWith('INVALID_SECRET_TARGET');
        // Only the site that got the password may get it again; within one run the extension keeps that site itself.
        const recent = run.account ? undefined : recentPassword(args.tabId) ?? failWith('NO_NEW_PASSWORD');
        steps.push({ ...step, value: run.account?.password ?? recent!.password,
          __daemon: { password: true, ...(recent && { site: recent.origin }), log: 'Repetir contraseña nueva' } });
      }
    }
    return { args: { ...args, steps }, run };
  } catch (error) {
    return { error: error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : 'INVALID_SECRET_TARGET' };
  }
}

export interface SecretDeps {
  vault: Pick<CredentialVault, 'upsert'> & Partial<Pick<CredentialVault, 'discardPending'>> | null;
  bitwarden: BitwardenRunner;
}
export interface SecretAttach { secrets: Map<number, JsonRecord>; account?: JsonRecord }

/**
 * Runs on the raw extension result before scrubbing: saves captured keys and the new account, and removes
 * every value from the result. What the agent may see comes back separately and is attached after scrubbing.
 * Never throws.
 */
export async function finishSecretRun(result: Record<string, Json>, run: SecretRun | undefined, deps: SecretDeps):
  Promise<{ result: Record<string, Json>; attach?: SecretAttach }> {
  if (!run) return { result };
  const attach: SecretAttach = { secrets: new Map() };
  const errors = new Map<number, string>();
  let origin: string | undefined;
  const typedOn: [EnvTarget, string][] = [];
  for (const entry of Array.isArray(result.results) ? result.results : []) {
    if (!isRecord(entry) || typeof entry.step !== 'number' || entry.ok !== true) continue;
    const fill = run.fills?.get(entry.step);
    if (fill && typeof entry.origin === 'string' && /^https?:\/\/[^/]+$/.test(entry.origin)) typedOn.push([fill, entry.origin]);
    if (entry.step === run.account?.step && typeof entry.origin === 'string' && /^https?:\/\//.test(entry.origin) &&
        URL.canParse(entry.origin) && new URL(entry.origin).origin === entry.origin) origin = entry.origin;
    const target = run.saves.get(entry.step);
    if (!target) continue;
    const value = typeof entry.text === 'string' ? entry.text.trim() : '';
    registerSessionSecret(value);
    if (!value || /[\r\n]/.test(value)) {
      errors.set(entry.step, 'SECRET_EMPTY');
      continue;
    }
    try {
      await saveEnv(target, value, run.home);
      attach.secrets.set(entry.step, { name: target.name, envFile: target.envFile, length: value.length, starts: value.slice(0, 4) });
    } catch {
      errors.set(entry.step, 'SECRET_SAVE_FAILED');
    }
  }
  const clean = (list: Json | undefined, key: 'step' | 'index') => Array.isArray(list) ? list.map(entry => {
    if (!isRecord(entry) || typeof entry[key] !== 'number' || !run.marked.has(entry[key])) return entry;
    const { text: _text, value: _value, origin: _origin, ...rest } = entry;
    const error = errors.get(entry[key]);
    return error ? { ...rest, ok: false, error } : rest;
  }) : list;
  const cleaned: Record<string, Json> = { ...result };
  if (Array.isArray(result.results)) cleaned.results = clean(result.results, 'step')!;
  if (Array.isArray(result.steps)) cleaned.steps = clean(result.steps, 'index')!;
  if (errors.size) cleaned.ok = false;
  try { rememberSecretSites(run.home, typedOn); } catch { /* The next use asks again. */ }
  if (run.account && origin) {
    const { username, password, stagedOrigin, stagedId, tabId } = run.account;
    if (tabId !== undefined) rememberNewPassword(tabId, password, origin);
    attach.account = await saveAccount({ username, password, origin, ...(stagedId && { stagedId }) }, deps);
    if (stagedOrigin && stagedOrigin !== origin) discardStaged(run, deps.vault);
  } else if (run.account && !laterStepRan(result, run.account.step)) discardStaged(run, deps.vault);
  return { result: cleaned, attach };
}

// A step that ran after the failed fill may still have sent the form, so then the pending copy stays.
const laterStepRan = (result: Record<string, Json>, step: number) => (Array.isArray(result.results) ? result.results : [])
  .some(entry => isRecord(entry) && typeof entry.step === 'number' && entry.step > step && entry.ok === true);

/** Forgets a staged password the page never received. Never throws. */
export function discardStaged(run: SecretRun | undefined, vault: SecretDeps['vault']): void {
  const account = run?.account;
  if (!account?.stagedOrigin) return;
  try { if (account.stagedId) vault?.discardPending?.(account.stagedId); } catch { /* The next save replaces it. */ }
}

/** Saves the new account in the Browsen vault; false when there is no vault or the save failed. Never throws. */
export function saveAccountInVault(vault: SecretDeps['vault'], { origin, username, password, stagedId }:
  { origin: string; username: string; password: string; stagedId?: string }, pending = false): string | false {
  try {
    if (!vault || !/^https?:\/\//.test(origin)) return false;
    // Hints show only the first character, like accounts from other password managers.
    const entry = { origin, username, usernameHint: `${[...username][0]}…`, password, allowBackgroundLogin: true };
    return (pending ? vault.upsert(entry, true) : stagedId ? vault.upsert(entry, false, stagedId) : vault.upsert(entry)).id;
  } catch {
    return false;
  }
}

async function saveAccount(account: { origin: string; username: string; password: string; stagedId?: string },
  deps: SecretDeps): Promise<JsonRecord> {
  const { origin, username, password } = account;
  const savedIn: string[] = [];
  // Bitwarden still gets its copy when the vault fails.
  if (saveAccountInVault(deps.vault, account)) savedIn.push('browsen_vault');
  // Bitwarden never decides whether the vault copy exists.
  const failure = await saveBitwardenLogin({ origin, username, password }, deps.bitwarden);
  if (!failure) savedIn.push('bitwarden');
  return { username, savedIn, ...(failure && { bitwarden: failure }) };
}

/** Adds the agent-safe secret summaries after the reply has been scrubbed. */
export function attachSecrets(value: Json, attach: SecretAttach | undefined): Json {
  if (!attach || !isRecord(value)) return value;
  const results = Array.isArray(value.results) ? value.results.map(entry => {
    if (!isRecord(entry) || typeof entry.step !== 'number') return entry;
    const secret = attach.secrets.get(entry.step);
    return secret ? { ...entry, secret } : entry;
  }) : undefined;
  return { ...value, ...(results && { results }), ...(attach.account && { account: attach.account }) };
}
