import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { OriginSchema } from '@browsen/core-protocol';
import { z } from 'zod';
import type { PiiScrubber } from '../pii/scrubber.js';
import { createDpapiCodec } from '../security/dpapi.js';
import { decodeBase32, generateTotp, parseTotpUri } from './totp.js';
import type { TotpOptions } from './totp.js';

export function normalizeLoginOrigin(value: string): string {
  try {
    const url = new URL(value);
    if (!url.username && !url.password && OriginSchema.safeParse(url.origin).success &&
        (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === 'localhost'))) {
      return url.origin;
    }
  } catch {
    // Report a fixed error rather than including the input URL.
  }
  throw new Error('Invalid login origin');
}

function totpConfig(secret: string): { secret: string } & Required<TotpOptions> {
  if (secret.toLowerCase().startsWith('otpauth:')) return parseTotpUri(secret);
  decodeBase32(secret);
  return { secret, algorithm: 'SHA1', digits: 6, period: 30 };
}

const Credential = z.strictObject({
  origin: z.string(),
  username: z.string().min(1),
  usernameHint: z.string().default(''),
  password: z.string().min(1),
  totpSecret: z.string().min(1).optional(),
  allowBackgroundLogin: z.boolean().default(false),
});
const Entry = Credential.extend({ id: z.uuid(), updatedAt: z.iso.datetime() });
const State = z.strictObject({ version: z.literal(1), entries: z.array(Entry) });

export type VaultCredential = z.input<typeof Credential>;
type VaultEntry = z.output<typeof Entry>;
type VaultState = z.output<typeof State>;
export type VaultEntrySummary = Pick<VaultEntry, 'id' | 'origin' | 'usernameHint' | 'allowBackgroundLogin' | 'updatedAt'> &
  { hasTotp: boolean };
export type BlindLoginField = 'username' | 'password' | 'totp';
export type BlindLoginTokens = Readonly<Record<'username' | 'password', string> & { totp?: string }>;

function summary(entry: VaultEntry): VaultEntrySummary {
  const { id, origin, usernameHint, allowBackgroundLogin, updatedAt } = entry;
  return { id, origin, usernameHint, hasTotp: entry.totpSecret !== undefined, allowBackgroundLogin, updatedAt };
}

function fileVersion(path: string): string | undefined {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat && `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

// Like GrantStore, the vault file has one bridge process as its writer.
export class CredentialVault {
  readonly #path: string;
  readonly #codec: ReturnType<typeof createDpapiCodec>;
  #cached: { version: string; state: VaultState } | undefined;

  constructor(path: string) {
    this.#path = resolve(path);
    this.#codec = createDpapiCodec();
  }

  reload(): void {
    this.#cached = undefined;
    this.#read();
  }

  #read(): VaultState {
    const version = fileVersion(this.#path);
    if (this.#cached && this.#cached.version === version) return this.#cached.state;
    this.#cached = undefined;
    if (version === undefined) return { version: 1, entries: [] };
    try {
      const plaintext = this.#codec.unprotect(readFileSync(this.#path));
      try {
        const state = State.parse(JSON.parse(plaintext.toString('utf8')));
        for (const entry of state.entries) {
          if (entry.origin !== normalizeLoginOrigin(entry.origin)) throw new Error();
        }
        this.#cached = { version, state };
        return state;
      } finally {
        plaintext.fill(0);
      }
    } catch {
      throw new Error('Cannot read credential vault');
    }
  }

  #save(state: VaultState): void {
    const plaintext = Buffer.from(JSON.stringify(state));
    let encrypted: Buffer;
    try {
      encrypted = this.#codec.protect(plaintext);
    } finally {
      plaintext.fill(0);
    }
    mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 });
    const temporary = `${this.#path}.${randomUUID()}.tmp`;
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      try {
        writeFileSync(fd, encrypted);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, this.#path);
      this.#cached = undefined;
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  upsert(input: VaultCredential): VaultEntrySummary {
    const parsed = Credential.safeParse(input);
    if (!parsed.success) throw new Error('Invalid credential');
    const origin = normalizeLoginOrigin(parsed.data.origin);
    if (parsed.data.totpSecret !== undefined) totpConfig(parsed.data.totpSecret);
    const state = this.#read();
    // One entry per site and username: saving the same account again updates it.
    const same = (item: VaultEntry) => item.origin === origin && item.username === parsed.data.username;
    const previous = state.entries.find(same);
    const entry = {
      ...parsed.data, origin, id: previous?.id ?? randomUUID(), updatedAt: new Date().toISOString(),
    };
    this.#save({ version: 1, entries: [...state.entries.filter(item => !same(item)), entry] });
    return summary(entry);
  }

  remove(origin: string): void {
    const key = normalizeLoginOrigin(origin);
    const state = this.#read();
    const entries = state.entries.filter(entry => entry.origin !== key);
    if (entries.length !== state.entries.length) this.#save({ version: 1, entries });
  }

  listEntries(): VaultEntrySummary[] {
    return this.#read().entries.map(summary);
  }

  issueBlindTokens(origin: string, sessionId: string, scrubber: PiiScrubber, id?: string): BlindLoginTokens | undefined {
    const key = normalizeLoginOrigin(origin);
    const entry = this.#read().entries.find(item => item.origin === key && item.allowBackgroundLogin &&
      (id === undefined || item.id === id));
    if (!entry) return undefined;

    const expiresAt = Date.now() + 120_000;
    const issued: string[] = [];
    const bind = (targetField: BlindLoginField, resolveValue: () => string): string => {
      const ref = scrubber.registerOpaqueValue(() => {
        if (this.#read().entries.find(item => item.id === entry.id) !== entry) {
          return undefined;
        }
        return resolveValue();
      }, { sessionId, sourceOrigin: key, targetField }, expiresAt);
      issued.push(ref);
      return ref;
    };

    try {
      const username = bind('username', () => entry.username);
      const password = bind('password', () => entry.password);
      const seed = entry.totpSecret;
      if (!seed) return { username, password };
      const config = totpConfig(seed);
      return { username, password, totp: bind('totp', () => generateTotp(config.secret, Date.now(), config)) };
    } catch (error) {
      for (const ref of issued) scrubber.revokeOpaqueRef(ref);
      throw error;
    }
  }
}
