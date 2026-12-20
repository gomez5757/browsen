import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { createDpapiCodec, type SecretCodec } from '../security/dpapi.js';

/**
 * Finds Bitwarden on PATH without a shell, like the other password manager tools: bw.exe (winget, scoop,
 * the standalone download) or an npm install, whose bw.cmd cannot run without a shell, so its script runs
 * with this Node instead.
 */
export function bitwardenCommand(): { file: string; prefix: string[] } | undefined {
  if (process.platform !== 'win32') return { file: 'bw', prefix: [] };
  const dirs = (process.env.PATH ?? '').split(delimiter).map(path => path.replace(/^"(.*)"$/, '$1')).filter(isAbsolute);
  for (const dir of dirs) {
    const exe = join(dir, 'bw.exe');
    if (existsSync(exe)) return { file: exe, prefix: [] };
    const script = join(dir, 'node_modules', '@bitwarden', 'cli', 'build', 'bw.js');
    if (existsSync(join(dir, 'bw.cmd')) && existsSync(script)) return { file: process.execPath, prefix: [script] };
  }
}

/** The Bitwarden session key from `browsen bitwarden`, kept DPAPI-protected so it survives restarts. */
export class BitwardenSession {
  readonly #path: string;
  readonly #codec: SecretCodec;
  #cached: string | null | undefined;

  constructor(path: string, codec: SecretCodec = createDpapiCodec()) {
    this.#path = path;
    this.#codec = codec;
  }

  get(): string | undefined {
    if (this.#cached === undefined) {
      try {
        this.#cached = existsSync(this.#path) ? this.#codec.unprotect(readFileSync(this.#path)).toString('utf8') || null : null;
      } catch {
        this.#cached = null;
      }
    }
    return this.#cached ?? undefined;
  }

  set(key: string): void {
    const encrypted = this.#codec.protect(Buffer.from(key, 'utf8'));
    mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 });
    const temporary = `${this.#path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, encrypted, { flag: 'wx', mode: 0o600 });
      renameSync(temporary, this.#path);
    } finally {
      rmSync(temporary, { force: true });
    }
    this.#cached = key;
  }

  forget(): void {
    rmSync(this.#path, { force: true });
    this.#cached = null;
  }
}

let shared: BitwardenSession | null | undefined;
export function defaultBitwardenSession(): BitwardenSession | null {
  if (shared === undefined) {
    shared = process.platform === 'win32' && process.env.LOCALAPPDATA
      ? new BitwardenSession(join(process.env.LOCALAPPDATA, 'Browsen', 'bitwarden.session')) : null;
  }
  return shared;
}

/** Environment for every bw call: the stored session, never passed as an argument. */
export function bitwardenEnv(session = defaultBitwardenSession()): NodeJS.ProcessEnv {
  const key = session?.get();
  return key ? { ...process.env, BW_SESSION: key } : process.env;
}

/** Runs bw with arguments that never hold secrets; secret input goes through stdin. */
export type BitwardenRunner = (args: readonly string[], input?: string) => Promise<string>;

export function bitwardenRunner(session = defaultBitwardenSession()): BitwardenRunner {
  return (args, input) => new Promise((resolve, reject) => {
    const command = bitwardenCommand();
    if (!command) {
      reject(Object.assign(new Error('Bitwarden unavailable'), { code: 'ENOENT' }));
      return;
    }
    const child = execFile(command.file, [...command.prefix, ...args], {
      env: bitwardenEnv(session), timeout: 30_000, killSignal: 'SIGKILL', windowsHide: true,
      encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, shell: false,
    }, (error, stdout) => error ? reject(new Error('Bitwarden command failed')) : resolve(stdout));
    child.stdin?.end(input ?? '');
  });
}

export type BitwardenFailure = 'BITWARDEN_LOCKED' | 'BITWARDEN_NOT_LOGGED_IN' | 'BITWARDEN_FAILED';
export interface NewLogin { origin: string; username: string; password: string }

/** Creates a login item. Returns undefined on success or a failure code; never throws. */
export async function saveBitwardenLogin(login: NewLogin, run: BitwardenRunner, today = new Date()): Promise<BitwardenFailure | undefined> {
  try {
    const status = (JSON.parse((await run(['status'])).trim()) as { status?: unknown }).status;
    if (status === 'unauthenticated') return 'BITWARDEN_NOT_LOGGED_IN';
    if (status !== 'unlocked') return 'BITWARDEN_LOCKED';
    const day = [today.getFullYear(), today.getMonth() + 1, today.getDate()].map(part => String(part).padStart(2, '0')).join('-');
    const item = {
      organizationId: null, collectionIds: null, folderId: null, type: 1, name: new URL(login.origin).host,
      notes: `Creada por Browsen el ${day}`, favorite: false, fields: [], reprompt: 0,
      login: { uris: [{ match: null, uri: login.origin }], username: login.username, password: login.password, totp: null },
      secureNote: null, card: null, identity: null,
    };
    const encoded = (await run(['encode'], JSON.stringify(item))).trim();
    if (!/^[A-Za-z0-9+/=]+$/.test(encoded)) return 'BITWARDEN_FAILED';
    await run(['create', 'item'], encoded);
    return undefined;
  } catch {
    return 'BITWARDEN_FAILED';
  }
}
