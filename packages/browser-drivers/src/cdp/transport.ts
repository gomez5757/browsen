import type { ActionRequest, BrowsenErrorCode, DocumentTarget, Principal, SequencedEvent } from '@browsen/core-protocol';

export interface DriverScope extends DocumentTarget {
  principal: Principal;
  grantId: string;
}

export interface LiveTarget extends DocumentTarget {
  mode: 'strict_read' | 'interactive' | 'advanced_diagnostic';
  /** Runtime.executionContextCreated uniqueId of the document's isolated world. */
  uniqueContextId: string;
  cdpFrameId: string;
  state: 'active' | 'frozen' | 'discarded' | 'closed';
}

export type DriverOperation =
  | { kind: 'action'; action: ActionRequest['action']; approvalId?: string }
  | { kind: 'fetch'; url: string; method: string }
  | { kind: 'wait' | 'network' | 'slim' | 'screenshot' | 'video' };

export interface CdpEvent {
  tabId: number;
  sessionId?: string;
  method: string;
  params: Record<string, unknown>;
}

export interface CdpTransport {
  /** Rejects promptly on abort. A dispatched command can still have taken effect. */
  send<Result>(tabId: number, method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<Result>;
  /** Delivers ordered CDP events. Network.enable must be active before a document is bound. */
  onEvent(listener: (event: CdpEvent) => void): () => void;
  onLifecycle(listener: (event: SequencedEvent) => void): () => void;
  liveTarget(scope: DriverScope): LiveTarget | undefined;
  /** Consults live grants and policy, including approval verification for this exact action. */
  authorize(scope: DriverScope, operation: DriverOperation): 'allow' | BrowsenErrorCode;
}

export class DriverError extends Error {
  constructor(readonly code: BrowsenErrorCode, message: string) {
    super(message);
    this.name = 'DriverError';
  }
}
