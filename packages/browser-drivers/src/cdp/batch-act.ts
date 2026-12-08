import { createHash } from 'node:crypto';
import { BatchActionRequestSchema, BatchActionResultSchema, PrincipalSchema } from '@browsen/core-protocol';
import type { BatchActionRequest, BatchActionResult, BatchActionStep, Principal, StepResult } from '@browsen/core-protocol';
import { checkTarget, requireAuthority } from './authority.js';
import { DriverError } from './transport.js';
import type { CdpTransport, DriverScope, LiveTarget } from './transport.js';

export interface BatchEndpoint {
  /** One request to the trusted CDP endpoint. Use runBatch there, beside the live target and policy state. */
  batch(request: BatchActionRequest, principal: Principal, signal: AbortSignal): Promise<BatchActionResult>;
}

export type ActionDispatch = (
  scope: DriverScope, step: BatchActionStep, target: LiveTarget, signal: AbortSignal,
) => Promise<StepResult>;

const gatedActions = new Set(['payment', 'send', 'oauth', 'sensitive_change']);
const activeTabs = new WeakMap<CdpTransport, Set<number>>();
const receiptTtlMs = 10 * 60 * 1000;
const maxReceipts = 500;

interface BatchReceipt {
  principalKey: string;
  hash: string;
  result: Promise<{ result: BatchActionResult; dispatched: boolean }>;
  expiresAt: number;
}

// Each key has a single owner within the endpoint, including while its batch is running.
const receipts = new WeakMap<CdpTransport, Map<string, BatchReceipt>>();

function hashBatch({ grantId, timeoutMs, steps }: BatchActionRequest): string {
  const canonical = JSON.stringify({ grantId, timeoutMs, steps }, (_key, value: unknown) =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0))
      : value);
  return createHash('sha256').update(canonical).digest('hex');
}

function rejectedBatch(request: BatchActionRequest, error: DriverError): BatchActionResult {
  const [first, ...rest] = request.steps;
  return { requestId: request.requestId, steps: [
    failed(first!.stepId, error),
    ...rest.map(({ stepId }) => ({ stepId, outcome: 'pending' as const })),
  ] };
}

function failed(stepId: string, error: DriverError): StepResult {
  return error.code === 'UNKNOWN_RESULT' ? uncertain(stepId) : {
    stepId, outcome: 'failed', error: { code: error.code, message: error.message },
  };
}

function uncertain(stepId: string): StepResult {
  return {
    stepId, outcome: 'unknown_result',
    error: { code: 'UNKNOWN_RESULT', message: 'The action result could not be confirmed', retryable: false },
  };
}

/**
 * Trusted endpoint runner. Dispatch binds to the checked context, and resolves after its
 * navigation fence has updated liveTarget. It must reject if the result is uncertain.
 */
export async function runBatch(
  transport: CdpTransport, dispatch: ActionDispatch, input: BatchActionRequest,
  principal: Principal, signal: AbortSignal,
): Promise<BatchActionResult> {
  const request = BatchActionRequestSchema.parse(input);
  const caller = PrincipalSchema.parse(principal);
  const principalKey = JSON.stringify([caller.clientId, caller.deviceId]);
  const hash = hashBatch(request);
  let cache = receipts.get(transport);
  if (!cache) receipts.set(transport, cache = new Map());
  const now = Date.now();
  for (const [key, receipt] of cache) {
    if (receipt.expiresAt <= now) cache.delete(key);
  }
  const prior = cache.get(request.idempotencyKey);
  if (prior) {
    if (prior.principalKey !== principalKey || prior.hash !== hash) {
      return rejectedBatch(request, new DriverError('INVALID_REQUEST', 'IDEMPOTENCY_CONFLICT: key is already bound to another batch or principal'));
    }
    return { ...structuredClone((await prior.result).result), requestId: request.requestId };
  }
  const first = request.steps[0]!;
  const tabId = first.document.tabId;
  let active = activeTabs.get(transport);
  if (!active) activeTabs.set(transport, active = new Set());
  if (active.has(tabId)) {
    return rejectedBatch(request, new DriverError('RATE_LIMITED', 'An action batch is already active in this tab'));
  }
  if (cache.size >= maxReceipts) {
    return rejectedBatch(request, new DriverError('RATE_LIMITED', 'The batch receipt cache is full'));
  }
  active.add(tabId);
  const receipt: BatchReceipt = {
    principalKey, hash, expiresAt: Infinity,
    result: Promise.resolve().then(() => runSteps(transport, dispatch, request, caller, signal)),
  };
  cache.set(request.idempotencyKey, receipt);
  try {
    const { result, dispatched } = await receipt.result;
    if (!dispatched && result.steps.every(step => step.outcome === 'pending')) {
      cache.delete(request.idempotencyKey);
    }
    return structuredClone(result);
  } finally {
    receipt.expiresAt = Date.now() + receiptTtlMs;
    active.delete(tabId);
  }
}

async function runSteps(
  transport: CdpTransport, dispatch: ActionDispatch, request: BatchActionRequest,
  principal: Principal, signal: AbortSignal,
): Promise<{ result: BatchActionResult; dispatched: boolean }> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(request.timeoutMs)]);
  const steps: StepResult[] = [];
  let paused = false;
  let dispatched = false;
  for (const step of request.steps) {
    if (paused || deadline.aborted) {
      steps.push({ stepId: step.stepId, outcome: 'pending' });
      continue;
    }
    const scope = { principal, grantId: request.grantId, document: step.document, origin: step.origin };
    let started = false;
    try {
      const target = requireAuthority(transport, scope, {
        kind: 'action', action: step.action, ...(step.approvalId ? { approvalId: step.approvalId } : {}),
      });
      if (gatedActions.has(step.action.kind) && !step.approvalId) {
        throw new DriverError('APPROVAL_REQUIRED', 'Human approval is required');
      }
      if (step.action.kind === 'navigate' && new URL(step.action.url).origin !== scope.origin) {
        throw new DriverError('POLICY_DENIED', 'Navigation target is outside the authorized origin');
      }
      started = true;
      dispatched = true;
      const result = await dispatch(scope, step, target, deadline);
      if (result.stepId !== step.stepId) throw new Error('Unexpected step ID');
      steps.push(result);
      paused = result.outcome !== 'applied';
    } catch (error) {
      steps.push(started ? uncertain(step.stepId) : failed(step.stepId,
        error instanceof DriverError ? error : new DriverError('INTERNAL_ERROR', 'Action could not be authorized')));
      paused = true;
    }
    if (!paused) {
      try { checkTarget(transport, scope); } catch { paused = true; }
    }
  }
  return { result: { requestId: request.requestId, steps }, dispatched };
}

export async function batchAct(
  endpoint: BatchEndpoint, input: BatchActionRequest, principal: Principal, signal: AbortSignal,
): Promise<BatchActionResult> {
  const request = BatchActionRequestSchema.parse(input);
  if (signal.aborted) return { requestId: request.requestId, steps: request.steps.map(({ stepId }) => ({ stepId, outcome: 'pending' })) };
  try {
    const result = BatchActionResultSchema.parse(await endpoint.batch(request, principal, signal));
    if (result.requestId !== request.requestId || result.steps.length !== request.steps.length ||
        result.steps.some((step, index) => step.stepId !== request.steps[index]?.stepId)) {
      throw new Error('Unexpected batch response');
    }
    return result;
  } catch {
    // Without a receipt, any step may already have reached the endpoint.
    return { requestId: request.requestId, steps: request.steps.map(({ stepId }) => uncertain(stepId)) };
  }
}
