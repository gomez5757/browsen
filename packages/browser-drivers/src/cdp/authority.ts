import { sameDocument } from '@browsen/core-protocol';
import { DriverError } from './transport.js';
import type { CdpTransport, DriverOperation, DriverScope, LiveTarget } from './transport.js';

export function checkTarget(transport: CdpTransport, scope: DriverScope): LiveTarget {
  const target = transport.liveTarget(scope);
  if (!target || target.state === 'closed') throw new DriverError('TAB_CLOSED', 'Tab is unavailable');
  if (target.origin !== scope.origin) throw new DriverError('POLICY_DENIED', 'Origin changed');
  if (!sameDocument(target.document, scope.document)) throw new DriverError('STALE_REF', 'Document changed');
  if (target.state === 'frozen') throw new DriverError('TAB_FROZEN', 'Tab is frozen');
  if (target.state === 'discarded') throw new DriverError('TAB_DISCARDED', 'Tab is discarded');
  return target;
}

export function requireAuthority(transport: CdpTransport, scope: DriverScope, operation: DriverOperation): LiveTarget {
  const target = checkTarget(transport, scope);
  if (target.mode === 'strict_read' && !(
    operation.kind === 'action' && operation.action.kind === 'snapshot'
  )) {
    throw new DriverError('POLICY_DENIED', 'Operation is unavailable in strict read mode');
  }
  const decision = transport.authorize(scope, operation);
  if (decision !== 'allow') throw new DriverError(decision, 'Operation paused by policy');
  return target;
}

export function evaluate<Result>(
  transport: CdpTransport, tabId: number, target: LiveTarget, expression: string, signal: AbortSignal,
): Promise<Result> {
  signal.throwIfAborted();
  return transport.send<{ result: { value?: Result }; exceptionDetails?: unknown }>(tabId, 'Runtime.evaluate', {
    expression,
    uniqueContextId: target.uniqueContextId,
    awaitPromise: true,
    returnByValue: true,
  }, signal).then(reply => {
    if (reply.exceptionDetails || reply.result.value === undefined) {
      throw new DriverError('INTERNAL_ERROR', 'Operation did not return a result');
    }
    return reply.result.value;
  });
}
