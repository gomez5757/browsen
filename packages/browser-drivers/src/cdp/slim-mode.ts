import { randomUUID } from 'node:crypto';

export interface SlimRuleSet {
  resourceTypes: readonly ('media' | 'font')[];
  trackerDomains: readonly string[];
}

export interface SlimRuleBackend {
  /** Installs only tab-scoped session rules owned by leaseId. */
  install(tabId: number, leaseId: string, rules: SlimRuleSet): Promise<void>;
  /** Idempotently removes those rules, including after a partially failed install. */
  remove(tabId: number, leaseId: string): Promise<void>;
}

interface SessionRule {
  id: number;
  action: { type: 'block' };
  condition: { tabIds: number[]; resourceTypes?: Array<'media' | 'font'>; requestDomains?: string[] };
}

/** Adapts chrome.declarativeNetRequest with extension-owned, globally reserved rule IDs. */
export class DeclarativeSlimRules implements SlimRuleBackend {
  readonly #installed = new Map<string, number[]>();

  constructor(
    private readonly updateSessionRules: (options: { addRules?: SessionRule[]; removeRuleIds?: number[] }) => Promise<void>,
    private readonly reserveRuleIds: (count: number) => readonly number[],
  ) {}

  async install(tabId: number, leaseId: string, rules: SlimRuleSet): Promise<void> {
    const conditions: SessionRule['condition'][] = [{ tabIds: [tabId], resourceTypes: [...rules.resourceTypes] }];
    if (rules.trackerDomains.length) conditions.push({ tabIds: [tabId], requestDomains: [...rules.trackerDomains] });
    const ids = [...this.reserveRuleIds(conditions.length)];
    if (ids.length !== conditions.length || new Set(ids).size !== ids.length ||
        ids.some(id => !Number.isSafeInteger(id) || id < 1)) {
      throw new Error('Invalid reservation for slim mode rules');
    }
    this.#installed.set(leaseId, ids);
    await this.updateSessionRules({
      addRules: conditions.map((condition, index) => ({ id: ids[index]!, action: { type: 'block' }, condition })),
    });
  }

  async remove(_tabId: number, leaseId: string): Promise<void> {
    const ids = this.#installed.get(leaseId);
    if (!ids) return;
    await this.updateSessionRules({ removeRuleIds: ids });
    this.#installed.delete(leaseId);
  }
}

export class SlimMode {
  readonly #leases = new Map<number, () => Promise<void>>();

  constructor(private readonly backend: SlimRuleBackend, private readonly trackerDomains: readonly string[] = []) {}

  async run<Result>(tabId: number, operation: () => Promise<Result>, signal: AbortSignal): Promise<Result> {
    signal.throwIfAborted();
    if (this.#leases.has(tabId)) throw new Error('Slim mode is already leased for this tab');
    const leaseId = randomUUID();
    const installation = Promise.resolve().then(() => this.backend.install(tabId, leaseId, {
      resourceTypes: ['media', 'font'], trackerDomains: [...this.trackerDomains],
    }));
    let cleanup: Promise<void> | undefined;
    const release = () => cleanup ??= installation.catch(() => {}).then(async () => {
      try {
        await this.backend.remove(tabId, leaseId);
        this.#leases.delete(tabId);
      } catch (error) {
        cleanup = undefined;
        throw error;
      }
    });
    this.#leases.set(tabId, release);
    const onAbort = () => { void release().catch(() => {}); };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      await installation;
      signal.throwIfAborted();
      const result = await operation();
      signal.throwIfAborted();
      return result;
    } finally {
      signal.removeEventListener('abort', onAbort);
      await release();
    }
  }

  async release(tabId: number): Promise<void> {
    await this.#leases.get(tabId)?.();
  }
}
