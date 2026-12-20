import { createHmac, createSecretKey } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { recordRecipe, RecordedRecipeSchema } from '../src/recipes/recorder.js';
import { validateScheduledTrigger, validateWebhook } from '../src/recipes/webhooks.js';

function claims() {
  const seen = new Set<string>();
  return { claim: (key: string) => {
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  } };
}

it('rejects altered signatures, bodies and keys before claiming a signed webhook', () => {
  const secret = createSecretKey(Buffer.from('fixture-secret'));
  const store = claims();
  const body = Buffer.from('{"portal":"España"}');
  const idempotencyKey = 'delivery-1';
  const signature = 'sha256=' + createHmac('sha256', secret)
    .update(JSON.stringify(['trigger', idempotencyKey, body.byteLength]) + '\n').update(body).digest('hex');
  const request = { body, idempotencyKey, signature };
  expect(validateWebhook('trigger', { ...request, signature: 'sha256=' + '0'.repeat(64) }, secret, store)).toBe('invalid');
  expect(validateWebhook('trigger', { ...request, body: Buffer.from('{}') }, secret, store)).toBe('invalid');
  expect(validateWebhook('trigger', { ...request, idempotencyKey: 'other' }, secret, store)).toBe('invalid');
  expect(validateWebhook('other', request, secret, store)).toBe('invalid');
  expect(validateWebhook('trigger', request, secret, store)).toBe('accepted');
  expect(validateWebhook('trigger', request, secret, store)).toBe('duplicate');
});

it('handles missed schedules and runs each occurrence once', () => {
  const store = claims();
  const trigger = { id: 'ledger', dueAt: 100, missedWhileSleeping: false, missedPolicy: 'skip' } as const;
  expect(validateScheduledTrigger(trigger, 99, store)).toBe('not_due');
  expect(validateScheduledTrigger({ ...trigger, missedWhileSleeping: true }, 101, store)).toBe('skip');
  expect(validateScheduledTrigger({ ...trigger, dueAt: 101, missedWhileSleeping: true,
    missedPolicy: 'reschedule' }, 102, store)).toBe('reschedule');
  expect(validateScheduledTrigger({ ...trigger, dueAt: 105 }, 105, store)).toBe('run');
  expect(validateScheduledTrigger({ ...trigger, dueAt: 105 }, 106, store)).toBe('duplicate');
});

const recorded = {
  origin: 'https://portal-a.test',
  fill: {
    outcome: 'human', stepId: 'fill', origin: 'https://portal-a.test',
    action: { kind: 'fill', selector: '#filter', text: '{{fecha}} {{cliente}}' },
  },
  snapshot: { outcome: 'applied', origin: 'https://portal-a.test', action: { kind: 'snapshot' } },
  params: { fecha: 'date', cliente: 'text' },
} as const;

it('records a closed, hashed recipe that drops uncertain steps and refuses scripts or edits', () => {
  const { fill, snapshot, params, origin } = recorded;
  const steps = [fill, ...Array.from({ length: 9 }, (_, index) => ({ ...snapshot, stepId: 'read-' + index }))];
  const recipe = recordRecipe('ledger-filter', [...steps, { ...fill, outcome: 'uncertain' }], params);
  expect(recipe.sha256).toBe(recordRecipe('ledger-filter', steps, { cliente: 'text', fecha: 'date' }).sha256);
  expect(recipe.recipe.permissions).toEqual([{ origin, actions: ['fill', 'snapshot'] }]);
  expect(RecordedRecipeSchema.safeParse({ ...recipe, recipe: { ...recipe.recipe, id: 'modified' } }).success).toBe(false);
  expect(() => recordRecipe('script', [{ ...fill, action: { ...fill.action, script: 'eval()' } } as typeof fill], params))
    .toThrow();
});
