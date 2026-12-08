import { createHmac, createSecretKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { parseTypedValue } from '../src/data/typed-values.js';
import { IntentLocatorCache } from '../src/recipes/locator-cache.js';
import { recordRecipe, RecordedRecipeSchema } from '../src/recipes/recorder.js';
import { runRecipe } from '../src/recipes/runner.js';
import type { RecipeDriver } from '../src/recipes/runner.js';
import { validateScheduledTrigger, validateWebhook } from '../src/recipes/webhooks.js';
import { reconcile } from '../src/reconcile/engine.js';
import type { ReconcileSource } from '../src/reconcile/engine.js';
import { checkPortalContract } from '../src/reconcile/portal-contract.js';

const origin = 'https://portal-a.test';
const document = { profileId: 'profile', tabId: 14, documentId: 'ledger', frameId: 0, generation: 1 };
const target = { origin, document };

function ledger(file: string, side: 'a' | 'b'): ReconcileSource {
  const html = readFileSync(new URL('../../../bench-fixtures/pages/' + file, import.meta.url), 'utf8');
  const headers = [...html.matchAll(/<th\b[^>]*>([^<]*)<\/th>/g)].map(match => match[1]!);
  const contract = checkPortalContract(headers);
  expect(contract.compatible).toBe(true);
  const { reference, amount, currency } = contract.columns;
  const body = /<tbody>([\s\S]*?)<\/tbody>/.exec(html)![1]!;
  const rows = [...body.matchAll(/<tr>(.*?)<\/tr>/g)].map((match, index) => {
    const cells = [...match[1]!.matchAll(/<td>([^<]*)<\/td>/g)].map(cell => cell[1]!);
    const rawKey = cells[reference!]!;
    const money = parseTypedValue(cells[amount!] + ' ' + cells[currency!], { locale: 'en' });
    if (money.type !== 'money') throw new Error('Invalid fixture amount');
    return { reference: { raw: rawKey, type: 'id' as const, value: rawKey }, amount: money,
      row: index + 1, selector: 'table tbody tr:nth-child(' + (index + 1) + ')' };
  });
  return { origin: 'https://portal-' + side + '.test', tableSelector: 'table', coverage: 'complete', rows,
    document: { ...document, tabId: side === 'a' ? 14 : 15 } };
}

const sourceA = ledger('14-reconcile-portal-a.html', 'a');
const sourceB = ledger('15-reconcile-portal-b.html', 'b');

describe('cross-tab reconciliation', () => {
  it('reconciles the two portals and links their exact evidence', () => {
    const result = reconcile(sourceA, sourceB);
    expect(result.verdict).toBe('differences');
    expect(result.matches.map(item => item.key)).toEqual(['00123', '00045']);
    expect(result.missingInA).toEqual([]);
    expect(result.missingInB.map(item => item.key)).toEqual(['MISS-01']);
    expect(result.duplicatesA).toMatchObject([{ key: 'DUP-01', sourceA: [{ row: 3 }, { row: 4 }] }]);
    expect(result.duplicatesB).toEqual([]);
    expect(result.amountMismatches).toMatchObject([{
      key: 'DIFF-01', amountA: { value: '10000', currency: 'EUR' }, amountB: { value: '10100', currency: 'EUR' },
    }]);
    expect(result.evidenceLinks.find(item => item.key === '00123')).toMatchObject({
      sourceA: [{ document: { tabId: 14 }, row: 1, selector: 'table tbody tr:nth-child(1)' }],
      sourceB: [{ document: { tabId: 15 }, row: 3, selector: 'table tbody tr:nth-child(3)' }],
    });
    const reversed = reconcile(sourceB, sourceA);
    expect(reversed.missingInA.map(item => item.key)).toEqual(['MISS-01']);
    expect(reversed.duplicatesB.map(item => item.key)).toEqual(['DUP-01']);
  });

  it.each(['partial', 'unknown'] as const)('refuses an all-match verdict on %s coverage', coverage => {
    expect(reconcile(sourceB, sourceB).verdict).toBe('all_match');
    expect(reconcile(sourceB, { ...sourceB, coverage }).verdict).toBe('incomplete_evidence');
    expect(reconcile({ ...sourceB, coverage }, sourceB).verdict).toBe('incomplete_evidence');
    expect(reconcile(sourceA, { ...sourceB, coverage }).missingInB).toEqual([]);
  });

  it('compares exact monetary strings, currencies and reference keys', () => {
    const a = sourceA.rows[0]!;
    const row = { ...a, amount: { ...a.amount, value: '90071992547409921', currency: 'EUR' } };
    const left = { ...sourceA, rows: [row] };
    const right = { ...sourceB, rows: [{ ...row, amount: { ...row.amount, value: '90071992547409922' } }] };
    expect(reconcile(left, right).amountMismatches).toHaveLength(1);
    expect(reconcile(left, { ...right, rows: [{ ...row, amount: { ...row.amount, currency: 'USD' } }] })
      .amountMismatches).toHaveLength(1);
    const differentKey = { ...row, reference: { ...row.reference, raw: '123', value: '123' } };
    expect(reconcile(left, { ...right, rows: [differentKey] }).matches).toEqual([]);
  });

  it('remembers a reviewed pair until a source cell changes', () => {
    const first = reconcile(sourceA, sourceB);
    const saved = { ...first.nextConfig, reviewedExceptions: [first.amountMismatches[0]!.exception] };
    const repeat = reconcile(sourceA, { ...sourceB, document: { ...sourceB.document, generation: 2 } }, saved);
    expect(repeat.amountMismatches[0]!.reviewed).toBe(true);
    expect(repeat.verdict).toBe('differences');
    const changed = { ...sourceB, rows: sourceB.rows.map(row => row.reference.value === 'DIFF-01'
      ? { ...row, amount: { ...row.amount, value: '10200', raw: '102.00 EUR' } } : row) };
    const next = reconcile(sourceA, changed, repeat.nextConfig);
    expect(next.amountMismatches[0]!.reviewed).toBe(false);
    expect(next.nextConfig.reviewedExceptions).toEqual([]);
    expect(reconcile(sourceA, sourceB, next.nextConfig).amountMismatches[0]!.reviewed).toBe(false);
    expect(() => reconcile(sourceB, sourceA, saved)).toThrow('saved reconciliation');
  });

  it('flags missing and ambiguous portal columns and accepts explicit labels', () => {
    expect(checkPortalContract(['Reference', 'Amount', 'Amount'])).toMatchObject({
      compatible: false, missing: ['currency'], ambiguous: ['amount'],
    });
    expect(checkPortalContract(['Referencia', 'Importe', 'Divisa'], {
      reference: 'Referencia', amount: 'Importe', currency: 'Divisa',
    })).toMatchObject({ compatible: true, columns: { reference: 0, amount: 1, currency: 2 } });
  });
});

const fill = {
  outcome: 'human', stepId: 'fill', origin,
  action: { kind: 'fill', selector: '#filter', text: '{{fecha}} {{cliente}}' },
} as const;
const snapshot = { outcome: 'applied', origin, action: { kind: 'snapshot' } } as const;
const params = { fecha: 'date', cliente: 'text' } as const;
const values = { fecha: '2026-11-29', cliente: '$& {{fecha}}' };
const element = { document, ref: '@e1' };
const ordinary = { impact: 'ordinary', element } as const;

function recipeDriver() {
  return {
    target: vi.fn<RecipeDriver['target']>().mockResolvedValue(target),
    locate: vi.fn<RecipeDriver['locate']>().mockResolvedValue([ordinary]),
    repair: vi.fn<NonNullable<RecipeDriver['repair']>>().mockResolvedValue([]),
    executeAuthorized: vi.fn<RecipeDriver['executeAuthorized']>().mockResolvedValue('applied'),
    requestApproval: vi.fn<RecipeDriver['requestApproval']>().mockResolvedValue(undefined),
  };
}

describe('deterministic recipes', () => {
  it('records a closed, hashed recipe and executes ten authorized steps with zero LLM calls', async () => {
    const steps = [fill, ...Array.from({ length: 9 }, (_, index) => ({ ...snapshot, stepId: 'read-' + index }))];
    const recipe = recordRecipe('ledger-filter', [...steps, { ...fill, outcome: 'uncertain' }], params);
    expect(recipe.sha256).toBe(recordRecipe('ledger-filter', steps, { cliente: 'text', fecha: 'date' }).sha256);
    expect(recipe.recipe.permissions).toEqual([{ origin, actions: ['fill', 'snapshot'] }]);
    expect(RecordedRecipeSchema.safeParse({ ...recipe, recipe: { ...recipe.recipe, id: 'modified' } }).success).toBe(false);
    expect(() => recordRecipe('script', [{ ...fill, action: { ...fill.action, script: 'eval()' } } as typeof fill], params))
      .toThrow();
    const driver = recipeDriver();
    await expect(runRecipe(recipe, { ...values, fecha: '2026-02-30' }, driver)).rejects.toThrow();
    expect(driver.target).not.toHaveBeenCalled();
    const result = await runRecipe(JSON.parse(JSON.stringify(recipe)), values, driver);
    expect(result).toEqual({ status: 'completed', llmCalls: 0, appliedSteps: steps.map(step => step.stepId) });
    expect(driver.executeAuthorized).toHaveBeenCalledTimes(10);
    expect(driver.executeAuthorized).toHaveBeenNthCalledWith(1, target, {
      kind: 'fill', element, text: '2026-11-29 $& {{fecha}}',
    });
  });

  it.each(['ambiguous', 'amount', 'recipient', 'payment', 'unknown'] as const)(
    'pauses and requests approval for an %s repair', async impact => {
      const driver = recipeDriver();
      driver.locate.mockResolvedValue([]);
      driver.repair.mockResolvedValue(impact === 'ambiguous'
        ? [ordinary, { ...ordinary, element: { ...element, ref: '@e2' } }] : [{ element, impact }]);
      const result = await runRecipe(recordRecipe('replay', [fill], params), values, driver);
      expect(result).toMatchObject({
        status: 'paused', llmCalls: 0, appliedSteps: [],
        approval: { stepId: 'fill', reason: impact === 'ambiguous' ? 'ambiguous' : 'sensitive' },
      });
      expect(driver.repair).toHaveBeenCalledTimes(1);
      expect(driver.requestApproval).toHaveBeenCalledTimes(1);
      expect(driver.executeAuthorized).not.toHaveBeenCalled();
    },
  );

  it('dispatches one unambiguous ordinary repair and stops on uncertain execution', async () => {
    const driver = recipeDriver();
    driver.locate.mockResolvedValue([]);
    driver.repair.mockResolvedValue([ordinary]);
    driver.executeAuthorized.mockRejectedValue(new Error('disconnected'));
    const recipe = recordRecipe('replay', [fill, { ...snapshot, stepId: 'read' }], params);
    await expect(runRecipe(recipe, values, driver)).resolves.toMatchObject({
      llmCalls: 0, status: 'uncertain', stepId: 'fill', appliedSteps: [],
    });
    expect(driver.repair).toHaveBeenCalledTimes(1);
    expect(driver.executeAuthorized).toHaveBeenCalledTimes(1);
  });
});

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

it('handles missed schedules and emits a deduplicated handover at 2FA expiry', () => {
  const alert = vi.fn();
  const store = claims();
  const trigger = { id: 'ledger', dueAt: 100, missedWhileSleeping: false, missedPolicy: 'skip' } as const;
  expect(validateScheduledTrigger(trigger, 99, store, alert)).toBe('not_due');
  expect(validateScheduledTrigger({ ...trigger, missedWhileSleeping: true }, 101, store, alert)).toBe('skip');
  expect(validateScheduledTrigger({ ...trigger, dueAt: 101, missedWhileSleeping: true,
    missedPolicy: 'reschedule' }, 102, store, alert)).toBe('reschedule');
  const expired = { ...trigger, dueAt: 103, twoFactorExpiresAt: 103 };
  expect(validateScheduledTrigger(expired, 103, store, alert)).toBe('handover');
  expect(validateScheduledTrigger(expired, 104, store, alert)).toBe('duplicate');
  expect(alert).toHaveBeenCalledExactlyOnceWith({
    type: 'handover', code: 'HANDOVER_REQUIRED', reason: '2fa_expired', triggerId: 'ledger',
  });
  expect(validateScheduledTrigger({ ...trigger, dueAt: 105 }, 105, store, alert)).toBe('run');
});

it('scopes locator reuse by origin, normalized route, intent and policy, and invalidates stale structure', () => {
  const cache = new IntentLocatorCache();
  const key = { origin, route: '/archive/../ledger?month=11', intent: 'filter', policyVersion: 'v1' };
  cache.set(key, '#filter', 'form > input[name=filter]');
  const normalized = { ...key, route: origin + '/ledger?month=11' };
  expect(cache.get(normalized, 'form > input[name=filter]')).toBe('#filter');
  expect(cache.get({ ...key, origin: sourceB.origin }, 'form > input[name=filter]')).toBeUndefined();
  expect(cache.get({ ...key, policyVersion: 'v2' }, 'form > input[name=filter]')).toBeUndefined();
  expect(cache.get({ ...key, intent: 'submit' }, 'form > input[name=filter]')).toBeUndefined();
  expect(cache.get(key, 'form > button')).toBeUndefined();
  expect(cache.get(key, 'form > input[name=filter]')).toBeUndefined();
  cache.set(key, '#filter', 'form > input[name=filter]');
  cache.invalidateDocument(origin, normalized.route);
  expect(cache.get(key, 'form > input[name=filter]')).toBeUndefined();
});
