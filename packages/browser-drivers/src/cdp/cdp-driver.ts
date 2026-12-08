import type { ActionRequest, BatchActionRequest, BrowserDriver, CapabilitySet, CommandEnvelope, ElementRef,
  Principal, SequencedEvent, StepResult } from '@browsen/core-protocol';
import { requireAuthority } from './authority.js';
import { batchAct } from './batch-act.js';
import type { BatchEndpoint } from './batch-act.js';
import { fetchInSession } from './fetch-in-session.js';
import type { FetchSanitizer, SessionFetchOptions } from './fetch-in-session.js';
import { NetworkPeek } from './network-peek.js';
import { recordVideo, screenshot } from './screenshot.js';
import type { ScreenshotBackend, ScreenshotFormat, VideoBackend } from './screenshot.js';
import { SlimMode } from './slim-mode.js';
import type { SlimRuleBackend } from './slim-mode.js';
import { SpeculativeTabPool } from './tab-pool.js';
import type { BlankTabBackend } from './tab-pool.js';
import { DriverError } from './transport.js';
import type { CdpTransport, DriverScope } from './transport.js';
import { waitSettled } from './wait-settled.js';
import type { WaitOptions } from './wait-settled.js';

export interface CdpDriverOptions {
  transport: CdpTransport;
  batches: BatchEndpoint;
  sanitizeFetch: FetchSanitizer;
  screenshots: ScreenshotBackend;
  video?: VideoBackend;
  slimRules: SlimRuleBackend;
  trackerDomains?: readonly string[];
  blankTabs: BlankTabBackend;
}

export class CdpDriver implements BrowserDriver {
  readonly kind = 'cdp';
  readonly capabilities: CapabilitySet;

  readonly speculativeTabPool: SpeculativeTabPool;
  readonly #network = new NetworkPeek();
  readonly #slim: SlimMode;
  readonly #stopEvents: () => void;
  readonly #stopLifecycle: () => void;
  readonly #lifetime = new AbortController();
  readonly #slimLeases = new Map<number, { grantId: string }>();

  constructor(private readonly options: CdpDriverOptions) {
    this.capabilities = {
      security: [],
      features: ['wait-settled', 'batch-act', 'fetch-in-session', 'network-peek', 'slim-mode',
        'speculative-tab-pool', 'screenshot', ...(options.video ? ['video'] : [])],
    };
    this.#slim = new SlimMode(options.slimRules, options.trackerDomains);
    this.speculativeTabPool = new SpeculativeTabPool(options.blankTabs);
    this.#stopEvents = options.transport.onEvent(event => this.#network.observe(event));
    this.#stopLifecycle = options.transport.onLifecycle(event => {
      if (event.type === 'grant_revoked') {
        this.#network.releaseGrant(event.grantId);
        for (const [tabId, scope] of this.#slimLeases) {
          if (scope.grantId === event.grantId) void this.releaseSlimMode(tabId).catch(() => {});
        }
      }
      if (event.type === 'tab_state' && event.state === 'closed') {
        this.#network.releaseTab(event.document.tabId);
      }
      if (event.type === 'document_changed') this.#network.documentChanged(event.document);
      if (event.type === 'document_changed' || (event.type === 'tab_state' && event.state !== 'active')) {
        void this.releaseSlimMode(event.document.tabId).catch(() => {});
      }
    });
  }

  subscribe(listener: (event: SequencedEvent) => void): () => void {
    this.#lifetime.signal.throwIfAborted();
    return this.options.transport.onLifecycle(listener);
  }

  async execute(
    command: CommandEnvelope,
    { principal, ...step }: Omit<ActionRequest, 'grantId'> & { stepId: string; approvalId?: string },
    signal: AbortSignal,
  ): Promise<StepResult> {
    const { steps } = await this.batchAct({ ...command, steps: [step] }, principal, signal);
    return steps[0]!;
  }

  batchAct(request: BatchActionRequest, principal: Principal, signal: AbortSignal) {
    return batchAct(this.options.batches, request, principal, this.#signal(signal));
  }

  waitSettled(scope: DriverScope, options: WaitOptions, signal: AbortSignal) {
    return waitSettled(this.options.transport, this.#network, scope, options, this.#signal(signal));
  }

  fetchInSession(scope: DriverScope, options: SessionFetchOptions, signal: AbortSignal) {
    return fetchInSession(this.options.transport, this.options.sanitizeFetch, scope, options, this.#signal(signal));
  }

  observeNetwork(scope: DriverScope): void {
    this.#lifetime.signal.throwIfAborted();
    const target = requireAuthority(this.options.transport, scope, { kind: 'network' });
    this.#network.bind(scope, target.cdpFrameId);
  }

  networkPeek(scope: DriverScope) {
    this.observeNetwork(scope);
    return this.#network.entries(scope);
  }

  async slimMode<Result>(scope: DriverScope, operation: () => Promise<Result>, signal: AbortSignal): Promise<Result> {
    requireAuthority(this.options.transport, scope, { kind: 'slim' });
    const tabId = scope.document.tabId;
    if (this.#slimLeases.has(tabId)) throw new DriverError('INVALID_REQUEST', 'Slim mode is already leased for this tab');
    const lease = { grantId: scope.grantId };
    this.#slimLeases.set(tabId, lease);
    try {
      return await this.#slim.run(tabId, () => {
        requireAuthority(this.options.transport, scope, { kind: 'slim' });
        return operation();
      }, this.#signal(signal));
    } finally {
      // Keep the lease discoverable for retry if backend removal failed.
      if (this.#slimLeases.get(tabId) === lease) await this.releaseSlimMode(tabId);
    }
  }

  async releaseSlimMode(tabId: number): Promise<void> {
    const lease = this.#slimLeases.get(tabId);
    await this.#slim.release(tabId);
    if (this.#slimLeases.get(tabId) === lease) this.#slimLeases.delete(tabId);
  }

  screenshot(scope: DriverScope, element: ElementRef, signal: AbortSignal, format: ScreenshotFormat = 'webp') {
    return screenshot(this.options.transport, this.options.screenshots, scope, element, format, this.#signal(signal));
  }

  async recordVideo(scope: DriverScope, element: ElementRef, options: { frameCount: number; fps: number }, signal: AbortSignal) {
    if (!this.options.video) throw new DriverError('CAPABILITY_INCOMPATIBLE', 'Video capture is unavailable');
    return recordVideo(this.options.transport, this.options.video, scope, element, options, this.#signal(signal));
  }

  async close(): Promise<void> {
    this.#lifetime.abort(new DriverError('DISCONNECTED', 'Driver closed'));
    this.#stopEvents();
    this.#stopLifecycle();
    await Promise.all([this.speculativeTabPool.close(), ...[...this.#slimLeases.keys()].map(tabId => this.releaseSlimMode(tabId))]);
  }

  #signal(signal: AbortSignal): AbortSignal {
    return AbortSignal.any([signal, this.#lifetime.signal]);
  }
}
