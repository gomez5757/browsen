import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { GrantSchema } from '@browsen/core-protocol';
import type { Grant } from '@browsen/core-protocol';
import { z } from 'zod';
import { createDpapiCodec } from './dpapi.js';
import type { SecretCodec } from './dpapi.js';

const State = z.strictObject({
  version: z.literal(1),
  active: z.array(GrantSchema),
  revoked: z.array(z.string().min(1)),
});

type GrantState = z.infer<typeof State>;

function fileVersion(path: string): string | undefined {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat && `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

// Use one bridge process as the owner of a store file.
export class GrantStore {
  private readonly path: string;
  private readonly codec: SecretCodec;
  private cached: { version: string; state: GrantState } | undefined;

  constructor(path: string, codec = createDpapiCodec()) {
    this.path = resolve(path);
    this.codec = codec;
  }

  /** Discard the in-memory copy and read the current file again. */
  reload(): void {
    this.cached = undefined;
    this.read();
  }

  private read(): GrantState {
    const version = fileVersion(this.path);
    if (this.cached && this.cached.version === version) return this.cached.state;
    this.cached = undefined;
    if (version === undefined) return { version: 1, active: [], revoked: [] };
    let bytes: Buffer;
    try {
      bytes = readFileSync(this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return { version: 1, active: [], revoked: [] };
    }
    try {
      const state = State.parse(JSON.parse(this.codec.unprotect(bytes).toString('utf8')));
      this.cached = { version, state };
      return state;
    } catch {
      throw new Error('Cannot read grant store');
    }
  }

  private save(state: GrantState): void {
    this.cached = undefined;
    const data = this.codec.protect(Buffer.from(JSON.stringify(state)));
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      try {
        writeFileSync(fd, data);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, this.path);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  get(id: string): Grant | undefined {
    const { active, revoked } = this.read();
    if (revoked.includes(id)) return;
    const grant = active.find(grant => grant.id === id);
    return grant && { ...grant };
  }

  isRevoked(id: string): boolean {
    return this.read().revoked.includes(id);
  }

  add(input: Grant): void {
    const grant = GrantSchema.parse(input);
    const state = this.read();
    if (state.revoked.includes(grant.id) || state.active.some(active => active.id === grant.id)) {
      throw new Error('Grant ID has already been used');
    }
    this.save({ ...state, active: [...state.active, grant] });
  }

  revoke(id: string): void {
    const state = this.read();
    if (state.revoked.includes(id)) return;
    this.save({ ...state, active: state.active.filter(grant => grant.id !== id), revoked: [...state.revoked, id] });
  }

  revokeAll(): void {
    const state = this.read();
    if (!state.active.length) return;
    const revoked = [...new Set([...state.revoked, ...state.active.map(grant => grant.id)])];
    this.save({ ...state, active: [], revoked });
  }
}
