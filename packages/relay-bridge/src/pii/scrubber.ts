import { randomUUID } from 'node:crypto';
import { OriginSchema } from '@browsen/core-protocol';
import { redactSensitive } from './patterns.js';

// Secrets the daemon itself captured, read or generated. They stay redacted in every later
// reply and log line of this daemon process. Very short values would wreck unrelated text.
const sessionSecretValues = new Set<string>();

export function registerSessionSecret(value: string): void {
  if (value.length >= 4 && sessionSecretValues.size < 10_000) sessionSecretValues.add(value);
}

export function sessionSecrets(): readonly string[] {
  return [...sessionSecretValues];
}

/** Replaces only the registered session secrets, leaving every other value as it is. */
export function redactSessionSecrets(text: string): string {
  let out = text;
  for (const secret of sessionSecretValues) out = out.replaceAll(secret, '[REDACTED]');
  return out;
}

export interface PiiDestination {
  sessionId: string;
  sourceOrigin: string;
  targetOrigin?: string;
  targetField: string;
}

interface PiiBinding extends PiiDestination {
  expiresAt: number;
  value: string | (() => string | undefined);
}

export class PiiScrubber {
  readonly #refs = new Map<string, PiiBinding>();

  private prepareBinding(destination: PiiDestination, expiresAt: number): void {
    const now = Date.now();
    if (!destination.sessionId || !destination.targetField ||
        !OriginSchema.safeParse(destination.sourceOrigin).success ||
        !OriginSchema.safeParse(destination.targetOrigin ?? destination.sourceOrigin).success ||
        !Number.isSafeInteger(expiresAt) || expiresAt <= now) throw new Error('Invalid PII binding');

    for (const [ref, binding] of this.#refs) {
      if (binding.expiresAt <= now) this.#refs.delete(ref);
    }
  }

  private bind(value: PiiBinding['value'], destination: PiiDestination, expiresAt: number): string | undefined {
    if (this.#refs.size >= 10_000) return undefined;
    const ref = `browsen_pii_${randomUUID()}`;
    this.#refs.set(ref, { ...destination, expiresAt, value });
    return ref;
  }

  scrub(text: string, destination: PiiDestination, expiresAt: number): string {
    this.prepareBinding(destination, expiresAt);
    return redactSensitive(text, value => this.bind(value, destination, expiresAt) ?? '[REDACTED]');
  }

  // Trusted local producers can bind secrets that text redaction cannot recognize.
  registerOpaqueValue(value: PiiBinding['value'], destination: PiiDestination, expiresAt: number): string {
    this.prepareBinding(destination, expiresAt);
    const ref = this.bind(value, destination, expiresAt);
    if (!ref) throw new Error('PII reference capacity exceeded');
    return ref;
  }

  revokeOpaqueRef(ref: string): void {
    this.#refs.delete(ref);
  }

  // Trusted local filler only. The result is the original secret.
  reinjectOpaqueRef(ref: string, destination: PiiDestination): string | undefined {
    const binding = this.#refs.get(ref);
    if (!binding) return undefined;
    if (binding.expiresAt <= Date.now()) {
      this.#refs.delete(ref);
      return undefined;
    }
    if (binding.sessionId !== destination.sessionId || binding.sourceOrigin !== destination.sourceOrigin ||
        (binding.targetOrigin ?? binding.sourceOrigin) !== (destination.targetOrigin ?? destination.sourceOrigin) ||
        binding.targetField !== destination.targetField) return undefined;
    this.#refs.delete(ref);
    return typeof binding.value === 'function' ? binding.value() : binding.value;
  }

  clearSession(sessionId: string): void {
    for (const [ref, binding] of this.#refs) {
      if (binding.sessionId === sessionId) this.#refs.delete(ref);
    }
  }
}
