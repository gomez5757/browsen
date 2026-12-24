import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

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

// Legacy callers used the same path to share a session. It is now only an
// in-process namespace, never opened or written.
const sessions = new Map<string, string>();
export class BitwardenSession {
  #key: string | undefined;

  constructor(private readonly legacyPath?: string, _legacyCodec?: unknown) {}

  get() { return this.legacyPath ? sessions.get(this.legacyPath) : this.#key; }
  set(key: string) {
    if (this.legacyPath) sessions.set(this.legacyPath, key);
    else this.#key = key;
  }
  forget() {
    if (this.legacyPath) sessions.delete(this.legacyPath);
    this.#key = undefined;
  }
}

const shared = new BitwardenSession();
export function defaultBitwardenSession() { return shared; }

export function bitwardenEnv(session: BitwardenSession | null = shared): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.BW_SESSION;
  const key = session?.get();
  if (key) env.BW_SESSION = key;
  return env;
}

/** Runs bw with arguments that never hold secrets; secret input goes through stdin. */
export type BitwardenRunner = (args: readonly string[], input?: string) => Promise<string>;

export function bitwardenRunner(session: BitwardenSession | null = defaultBitwardenSession()): BitwardenRunner {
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
