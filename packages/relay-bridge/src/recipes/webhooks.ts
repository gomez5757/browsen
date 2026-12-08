import { createHmac, timingSafeEqual } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

export interface TriggerClaims {
  /** Atomically reserve a key, returning false if already seen. Retain it across retries. */
  claim(key: string): boolean;
}

interface SignedWebhook {
  idempotencyKey: string;
  signature: string;
  body: Uint8Array;
}

/** Sign UTF-8 JSON [triggerId, idempotencyKey, byteLength], LF, then the exact body bytes. */
export function validateWebhook(triggerId: string, request: SignedWebhook, secret: KeyObject,
  claims: TriggerClaims): 'accepted' | 'invalid' | 'duplicate' {
  const { idempotencyKey, signature, body } = request;
  if (!triggerId || !/^[\w.-]{1,128}$/.test(idempotencyKey) || !/^sha256=[0-9a-f]{64}$/.test(signature)) {
    return 'invalid';
  }
  const prefix = JSON.stringify([triggerId, idempotencyKey, body.byteLength]) + '\n';
  const expected = createHmac('sha256', secret).update(prefix).update(body).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'))) return 'invalid';
  return claims.claim(JSON.stringify(['webhook', triggerId, idempotencyKey])) ? 'accepted' : 'duplicate';
}

export interface ScheduledTrigger {
  id: string;
  dueAt: number;
  missedWhileSleeping: boolean;
  missedPolicy: 'skip' | 'reschedule';
  twoFactorExpiresAt?: number;
}

export interface HandoverAlert {
  type: 'handover';
  code: 'HANDOVER_REQUIRED';
  reason: '2fa_expired';
  triggerId: string;
}

export function validateScheduledTrigger(trigger: ScheduledTrigger, now: number, claims: TriggerClaims,
  emitHandover: (alert: HandoverAlert) => void):
  'run' | 'not_due' | 'skip' | 'reschedule' | 'handover' | 'duplicate' | 'invalid' {
  const { id, dueAt, missedWhileSleeping, missedPolicy, twoFactorExpiresAt } = trigger;
  if (!id || !Number.isSafeInteger(dueAt) || !Number.isSafeInteger(now) ||
      typeof missedWhileSleeping !== 'boolean' || (missedPolicy !== 'skip' && missedPolicy !== 'reschedule') ||
      (twoFactorExpiresAt !== undefined && !Number.isSafeInteger(twoFactorExpiresAt))) return 'invalid';
  if (now < dueAt) return 'not_due';
  if (!claims.claim(JSON.stringify(['schedule', id, dueAt]))) return 'duplicate';
  if (missedWhileSleeping) return missedPolicy;
  if (twoFactorExpiresAt !== undefined && now >= twoFactorExpiresAt) {
    emitHandover({ type: 'handover', code: 'HANDOVER_REQUIRED', reason: '2fa_expired', triggerId: id });
    return 'handover';
  }
  return 'run';
}
