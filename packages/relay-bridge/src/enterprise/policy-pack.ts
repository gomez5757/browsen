import { createHash, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { open } from 'node:fs/promises';
import { z } from 'zod';

const managedSettings = z.strictObject({
  allowRemote: z.boolean(),
  allowInteractive: z.boolean(),
  allowRecipeSync: z.boolean(),
  allowDiagnostics: z.boolean(),
});
type ManagedSettings = z.infer<typeof managedSettings>;
const policy = z.strictObject({
  version: z.literal(1),
  organization: z.string().uuid(),
  revision: z.number().int().positive(),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
  settings: managedSettings,
});
export type PolicyPack = z.infer<typeof policy>;

const deny = Object.freeze({
  allowRemote: false, allowInteractive: false, allowRecipeSync: false, allowDiagnostics: false,
});
const signature = z.string().regex(/^[0-9a-f]{128}$/);
const wire = z.strictObject({ policy, signature });
const maxFileBytes = 16_384;

export function policySigningBytes(input: PolicyPack): Buffer {
  const { version, organization, revision, issuedAt, expiresAt, settings } = policy.parse(input);
  return Buffer.from(JSON.stringify(['browsen-enterprise-policy', version, organization, revision, issuedAt,
    expiresAt, settings.allowRemote, settings.allowInteractive, settings.allowRecipeSync, settings.allowDiagnostics]));
}

export interface PolicyCheckpoint {
  // Atomically persist the newest revision and digest for this organization.
  accept(revision: number, digest: string): boolean;
}

export class PolicyPackLoader {
  #active: PolicyPack | undefined;
  #generation = 0;

  constructor(
    private readonly organization: string,
    private readonly trustedKey: KeyObject,
    private readonly checkpoint: PolicyCheckpoint,
    private readonly clock: () => number = Date.now,
  ) {
    if (trustedKey.type !== 'public' || trustedKey.asymmetricKeyType !== 'ed25519') {
      throw new Error('Expected a pinned Ed25519 public key');
    }
  }

  // Give this loader the policy file installed by GPO or MDM in a managed location.
  async loadFile(path: string): Promise<boolean> {
    const generation = ++this.#generation;
    this.#active = undefined;
    try {
      const file = await open(path, 'r');
      let input: unknown;
      try {
        const { size } = await file.stat();
        if (size <= 0 || size > maxFileBytes) return false;
        const buffer = Buffer.alloc(size + 1);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        if (bytesRead !== size) return false;
        input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size)));
      } finally {
        await file.close();
      }
      return generation === this.#generation && this.load(input);
    } catch {
      if (generation === this.#generation) this.#active = undefined;
      return false;
    }
  }

  load(input: unknown): boolean {
    ++this.#generation;
    this.#active = undefined;
    try {
      const signed = wire.parse(input);
      const pack = signed.policy;
      const now = this.clock();
      if (pack.organization !== this.organization || pack.issuedAt > now || pack.expiresAt <= now) return false;
      const data = policySigningBytes(pack);
      if (!verify(null, data, this.trustedKey, Buffer.from(signed.signature, 'hex'))) return false;
      const digest = createHash('sha256').update(data).digest('hex');
      if (!this.checkpoint.accept(pack.revision, digest)) return false;
      this.#active = pack;
      return true;
    } catch {
      return false;
    }
  }

  effective<T extends object>(user: T): Omit<T, keyof ManagedSettings> & ManagedSettings {
    const now = this.clock();
    const active = this.#active;
    if (active && (active.issuedAt > now || active.expiresAt <= now)) this.#active = undefined;
    return { ...user, ...(this.#active?.settings ?? deny) };
  }
}
