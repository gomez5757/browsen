import {
  ActionRequestSchema, BatchActionStepSchema, CommandEnvelopeSchema, sameDocument, SnapshotNodeSchema,
} from '@browsen/core-protocol';
import type {
  ActionRequest, AuthorityMode, BrowserDriver, BrowsenErrorCode, CapabilitySet, CommandEnvelope,
  DocumentTarget, SequencedEvent, SnapshotNode, StepResult,
} from '@browsen/core-protocol';
import { DriverError } from '../cdp/transport.js';
import type { DriverScope } from '../cdp/transport.js';
import { BidiConnectionError, BidiMultiplexer, BidiProtocolError } from './multiplexer.js';
import type { BidiSocket } from './multiplexer.js';

interface FirefoxTarget extends DocumentTarget {
  mode: AuthorityMode;
  selected: boolean;
  state: 'active' | 'closed' | 'frozen' | 'discarded';
  /** Realm ID bound to this exact document, in a trusted sandbox. */
  realm?: string;
}

interface FirefoxAuthority {
  liveTarget(scope: DriverScope): FirefoxTarget | undefined;
  authorize(request: ActionRequest, approvalId?: string): 'allow' | BrowsenErrorCode;
  onLifecycle(listener: (event: SequencedEvent) => void): () => void;
}

export type FirefoxDriverOptions = FirefoxAuthority & (
  | {
      mode: 'webextension_limited';
      /** The trusted extension endpoint checks the selected tab and document while capturing. */
      captureSelected(scope: DriverScope, signal: AbortSignal): Promise<SnapshotNode>;
    }
  | {
      mode: 'bidi_dedicated';
      /** Caller supplies the initialized connection to its explicitly consented Firefox process. */
      session: BidiMultiplexer;
      consentGranted: true;
    }
);

export async function openFirefoxBidiSession(
  socket: BidiSocket, consentGranted: boolean, signal: AbortSignal,
): Promise<BidiMultiplexer> {
  if (consentGranted !== true) throw new Error('Firefox BiDi requires explicit launch consent');
  const session = new BidiMultiplexer(socket);
  try {
    await session.send('session.new', () => ({ capabilities: { alwaysMatch: { browserName: 'firefox' } } }), signal);
    return session;
  } catch (error) {
    session.close();
    throw error;
  }
}

const snapshot = `origin => {
  if (location.origin !== origin) return null;
  return JSON.stringify({
    role: 'document',
    children: ['main', 'h1,h2,h3,h4,h5,h6', 'table', 'ul,ol'].map((selector, index) => ({
      role: ['main', 'heading', 'table', 'list'][index],
      text: String(document.querySelectorAll(selector).length),
    })),
  });
}`;
const scroll = `(origin, x, y) => {
  if (location.origin !== origin) return false;
  window.scrollBy({ left: x, top: y, behavior: 'instant' });
  return true;
}`;

type DriverRequest = Parameters<BrowserDriver['execute']>[1];

export class BidiDriver implements BrowserDriver {
  readonly mode: FirefoxDriverOptions['mode'];
  readonly kind: BrowserDriver['kind'];
  readonly capabilities: CapabilitySet;

  constructor(private readonly options: FirefoxDriverOptions) {
    if (options.mode === 'bidi_dedicated' && options.consentGranted !== true) {
      throw new Error('Firefox BiDi requires explicit launch consent');
    }
    this.mode = options.mode;
    this.kind = this.mode === 'bidi_dedicated' ? 'bidi' : 'webextension';
    this.capabilities = { security: [], features: this.kind === 'bidi' ? ['snapshot', 'scroll'] : ['snapshot'] };
  }

  subscribe(listener: (event: SequencedEvent) => void): () => void {
    return this.options.onLifecycle(listener);
  }

  #requireTarget(request: ActionRequest, approvalId?: string): FirefoxTarget {
    const { principal, grantId, origin, document } = request;
    const target = this.options.liveTarget({ principal, grantId, origin, document });
    if (!target || target.state === 'closed') throw new DriverError('TAB_CLOSED', 'Firefox tab is unavailable');
    if (target.state === 'discarded') throw new DriverError('TAB_DISCARDED', 'Firefox tab is discarded');
    if (target.state === 'frozen') throw new DriverError('TAB_FROZEN', 'Firefox tab is frozen');
    if (!sameDocument(target.document, request.document)) throw new DriverError('STALE_REF', 'Firefox document changed');
    if (target.origin !== request.origin ||
        ((this.mode === 'webextension_limited' || target.mode === 'strict_read') && !target.selected) ||
        (request.action.kind === 'scroll' && (this.mode !== 'bidi_dedicated' || target.mode !== 'interactive'))) {
      throw new DriverError('POLICY_DENIED', 'Action is outside the Firefox grant');
    }
    const decision = this.options.authorize(request, approvalId);
    if (decision !== 'allow') throw new DriverError(decision, 'Action denied by the Firefox grant');
    return target;
  }

  async execute(command: CommandEnvelope, input: DriverRequest, signal: AbortSignal): Promise<StepResult> {
    const { stepId, approvalId, ...actionInput } = input;
    const failed = (code: Exclude<BrowsenErrorCode, 'UNKNOWN_RESULT'>, message: string): StepResult =>
      ({ stepId, outcome: 'failed', error: { code, message } });
    const parsed = ActionRequestSchema.safeParse({ ...actionInput, grantId: command.grantId });
    if (!parsed.success || !CommandEnvelopeSchema.safeParse(command).success ||
        !BatchActionStepSchema.safeParse({
          stepId, approvalId, origin: input.origin, document: input.document, action: input.action,
        }).success) {
      return failed('INVALID_REQUEST', 'Invalid Firefox action request');
    }
    const request = parsed.data;
    const action = request.action;
    if (!this.capabilities.features.includes(action.kind)) {
      return failed('CAPABILITY_INCOMPATIBLE', 'Action is unavailable in this Firefox mode');
    }
    const timeout = AbortSignal.timeout(command.timeoutMs);
    const deadline = AbortSignal.any([signal, timeout]);
    try {
      deadline.throwIfAborted();
      if (this.options.mode === 'webextension_limited') {
        this.#requireTarget(request, approvalId);
        const result = await this.options.captureSelected(request, deadline);
        deadline.throwIfAborted();
        this.#requireTarget(request, approvalId);
        return { stepId, outcome: 'applied', snapshot: SnapshotNodeSchema.parse(result) };
      }
      const result = await this.options.session.send('script.callFunction', () => {
        const { realm } = this.#requireTarget(request, approvalId);
        if (!realm) throw new DriverError('STALE_REF', 'Firefox document has no live BiDi realm');
        const args = action.kind === 'scroll' ? [request.origin, action.deltaX, action.deltaY] : [request.origin];
        return {
          functionDeclaration: action.kind === 'scroll' ? scroll : snapshot,
          target: { realm }, awaitPromise: false, resultOwnership: 'none',
          arguments: args.map(value => ({ type: typeof value, value })),
        };
      }, deadline) as { type?: string; result?: { type?: string; value?: unknown } } | undefined;
      if (action.kind === 'scroll' && result?.type === 'success' && result.result?.value === true) {
        return { stepId, outcome: 'applied' };
      }
      if (result?.type === 'success' && (result.result?.type === 'null' || result.result?.value === false)) {
        return failed('STALE_REF', 'Firefox origin changed');
      }
      if (action.kind === 'scroll') throw new BidiConnectionError(true, 'Firefox scroll could not be confirmed');
      if (result?.type !== 'success' || typeof result.result?.value !== 'string') {
        return failed('INTERNAL_ERROR', 'Firefox snapshot could not be read');
      }
      deadline.throwIfAborted();
      this.#requireTarget(request, approvalId);
      return { stepId, outcome: 'applied', snapshot: SnapshotNodeSchema.parse(JSON.parse(result.result.value)) };
    } catch (error) {
      if (error instanceof BidiProtocolError) {
        const code = error.code === 'invalid argument' ? 'INVALID_REQUEST'
          : error.code === 'no such frame' || error.code === 'no such realm' ? 'STALE_REF'
          : 'INTERNAL_ERROR';
        return failed(code, `BiDi ${error.code}: ${error.message}`.slice(0, 1024));
      }
      if ((action.kind === 'scroll' && error instanceof BidiConnectionError && error.dispatched) ||
          (error instanceof DriverError && error.code === 'UNKNOWN_RESULT')) {
        return { stepId, outcome: 'unknown_result', error: {
          code: 'UNKNOWN_RESULT', message: 'Firefox action could not be confirmed', retryable: false,
        } };
      }
      if (timeout.aborted) return failed('TIMEOUT', 'Firefox action timed out');
      if (signal.aborted || error instanceof BidiConnectionError) {
        return failed('DISCONNECTED', 'Firefox action was interrupted');
      }
      if (error instanceof DriverError && error.code !== 'UNKNOWN_RESULT') return failed(error.code, error.message);
      return failed('INTERNAL_ERROR', 'Firefox action could not be completed');
    }
  }
}
