import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { SecretCodec as LegacyCodec } from './security/dpapi.js';
import type { SecretCodec } from './security/codec.js';

export interface SessionMetadata {
  id: string;
  origin: string;
  createdAt: string;
  expiresAt: string;
}

const lifetime = 7 * 24 * 60 * 60 * 1000;
const maxBytes = 5 * 1024 * 1024;
const maxSessions = 50;
const headerBytes = 4096;
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

export function createSessionStore({ dir, codec, now = Date.now, ownerId }: {
  dir: string; codec: SecretCodec | LegacyCodec; now?: () => number; ownerId?: string;
}) {
  const path = (id: string) => join(dir, `${id}.session`);
  let saves = Promise.resolve();

  async function remove(id: string): Promise<boolean> {
    if (!idPattern.test(id)) return false;
    return unlink(path(id)).then(() => true, error => {
      if (missing(error)) return false;
      throw error;
    });
  }

  async function read<T>(id: string, decrypt: (contents: Buffer, context: string) => T): Promise<{ metadata: SessionMetadata; payload: T }>;
  async function read(id: string): Promise<{ metadata: SessionMetadata }>;
  async function read<T>(id: string, decrypt?: (contents: Buffer, context: string) => T) {
    if (!idPattern.test(id)) throw new Error('SESSION_NOT_FOUND');
    const file = await open(path(id), 'r').catch(error => {
      if (missing(error)) throw new Error('SESSION_NOT_FOUND');
      throw error;
    });
    try {
      const header = Buffer.alloc(headerBytes);
      const { bytesRead } = await file.read(header, 0, header.length, null);
      const end = header.subarray(0, bytesRead).indexOf(10);
      if (end < 0) throw new Error('SESSION_INVALID_FILE');
      let parsed;
      try { parsed = JSON.parse(header.toString('utf8', 0, end)); } catch { /* Checked below. */ }
      if (!parsed || typeof parsed !== 'object') throw new Error('SESSION_INVALID_FILE');
      const { origin, createdAt, expiresAt, ownerId: owner } = parsed;
      if (Date.parse(expiresAt) <= now()) throw new Error('SESSION_EXPIRED');
      if (owner !== ownerId) throw new Error('SESSION_NOT_FOUND');
      const metadata = { id, origin, createdAt, expiresAt };
      if (!decrypt) return { metadata };
      // Reading the header advanced the file position. Keep the ciphertext bytes already read.
      const contents = Buffer.concat([header.subarray(end + 1, bytesRead), await file.readFile()]);
      return { metadata, payload: decrypt(contents, `session:${id}:${header.toString('utf8', 0, end + 1)}`) };
    } finally {
      await file.close();
    }
  }

  async function list(): Promise<SessionMetadata[]> {
    const files = await readdir(dir).catch(error => {
      if (missing(error)) return [];
      throw error;
    });
    const sessions: SessionMetadata[] = [];
    for (const name of files) {
      if (!name.endsWith('.session')) continue;
      const id = name.slice(0, -8);
      if (!idPattern.test(id)) continue;
      try {
        sessions.push((await read(id)).metadata);
      } catch (error) {
        if (error instanceof Error && error.message === 'SESSION_EXPIRED') await remove(id);
        // Found by the tester on 2026-12-24: one damaged file kept every agent from listing and saving. It goes when it would have expired.
        else if (error instanceof Error && error.message === 'SESSION_INVALID_FILE') {
          if ((await stat(path(id)).catch(() => undefined))?.mtimeMs! + lifetime <= now()) await remove(id);
        } else if (!(error instanceof Error && error.message === 'SESSION_NOT_FOUND')) throw error;
      }
    }
    return sessions.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  return {
    async save(origin: string, payload: unknown): Promise<SessionMetadata> {
      const url = URL.canParse(origin) ? new URL(origin) : undefined;
      if (!url || url.origin !== origin || !['https:', 'http:'].includes(url.protocol)) throw new Error('SESSION_INVALID_ORIGIN');
      const plain = Buffer.from(JSON.stringify(payload) ?? 'null');
      if (plain.length > maxBytes) throw new Error('SESSION_TOO_LARGE');
      const saved = saves.then(async () => {
        if ((await list()).length >= maxSessions) throw new Error('SESSION_LIMIT_REACHED');
        const id = randomUUID();
        const time = now();
        const createdAt = new Date(time).toISOString();
        const expiresAt = new Date(time + lifetime).toISOString();
        const header = Buffer.from(JSON.stringify({ origin, createdAt, expiresAt, ownerId }) + '\n');
        if (header.length > headerBytes) throw new Error('SESSION_INVALID_ORIGIN');
        const contents = Buffer.concat([header, 'seal' in codec ? codec.seal(plain, `session:${id}:${header.toString()}`) : codec.protect(plain)]);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const temporary = join(dir, `.${id}.tmp`);
        try {
          const file = await open(temporary, 'wx', 0o600);
          try { await file.writeFile(contents); await file.sync(); } finally { await file.close(); }
          await rename(temporary, path(id));
        } finally {
          await unlink(temporary).catch(() => undefined);
        }
        return { id, origin, createdAt, expiresAt };
      });
      saves = saved.then(() => undefined, () => undefined);
      return saved.finally(() => plain.fill(0));
    },
    list,
    load<T = unknown>(id: string): Promise<{ metadata: SessionMetadata; payload: T }> {
      return read(id, (contents, context) => {
        let plain;
        try { plain = 'unseal' in codec ? codec.unseal(contents, context) : codec.unprotect(contents); }
        catch (error) {
          // A locked keyring says so itself. Anything else is a file cut short or changed.
          if (error instanceof Error && /^(?:VAULT_LOCKED|Keychain|Invalid key|DPAPI requires)/.test(error.message)) throw error;
          throw new Error('SESSION_INVALID_FILE');
        }
        try { return JSON.parse(plain.toString('utf8')) as T; }
        catch { throw new Error('SESSION_INVALID_FILE'); }
        finally { plain.fill(0); }
      });
    },
    async delete(id: string) {
      try { await read(id); }
      catch (error) {
        if (error instanceof Error && ['SESSION_NOT_FOUND', 'SESSION_EXPIRED'].includes(error.message)) return false;
        if (!(error instanceof Error && error.message === 'SESSION_INVALID_FILE')) throw error;
      }
      return remove(id);
    },
  };
}
