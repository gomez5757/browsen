import { sameDocument, STALE_REF } from '@browsen/core-protocol/extension';
import type { DocumentRef, Grant } from '@browsen/core-protocol/extension';

export interface TabControl {
  saveOriginal(tabId: number, value: boolean): Promise<void>;
  forgetOriginal(tabId: number): Promise<void>;
  setAutoDiscardable(tabId: number, value: boolean): Promise<void>;
}

export class Lifecycle {
  private readonly grants = new Map<number, Grant>();
  private readonly originals = new Map<number, boolean>();
  private readonly restoring = new Map<number, Promise<boolean>>();
  private readonly preparing = new Map<number, { cancel: () => void; finished: Promise<boolean> }>();
  private readonly revokedTabs = new Set<number>();
  private readonly documents = new Map<number, Map<number, DocumentRef>>();
  private generation = crypto.getRandomValues(new Uint32Array(1))[0]! * 1048576;

  constructor(private readonly tabs: TabControl) {}

  grantFor(tabId: number): Grant | undefined {
    return this.grants.get(tabId);
  }

  grantedTabs(): number[] {
    return [...this.grants.keys()];
  }

  requiresConsent(tabId: number): boolean {
    return this.revokedTabs.has(tabId);
  }

  rememberOriginal(tabId: number, value: boolean): void {
    if (!this.originals.has(tabId)) this.originals.set(tabId, value);
  }

  restore(tabId: number, closed = false): Promise<boolean> {
    const pending = this.restoring.get(tabId);
    if (pending) return closed ? pending.then(() => this.restore(tabId, true)) : pending;
    const original = this.originals.get(tabId);
    if (original === undefined) return Promise.resolve(true);
    const work = (async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          if (!closed) await this.tabs.setAutoDiscardable(tabId, original);
          await this.tabs.forgetOriginal(tabId);
          this.originals.delete(tabId);
          return true;
        } catch { /* Retain the original for a later restoration attempt. */ }
      }
      return false;
    })().finally(() => this.restoring.delete(tabId));
    this.restoring.set(tabId, work);
    return work;
  }

  async grant(grant: Grant, original: boolean, humanConsent = false, valid = () => true): Promise<boolean> {
    const { tabId } = grant;
    if (this.grants.has(tabId) || this.originals.has(tabId) ||
        (this.requiresConsent(tabId) && !humanConsent) || !valid()) return false;
    this.rememberOriginal(tabId, original);
    let cancelled = false;
    const finished = (async () => {
      await this.tabs.saveOriginal(tabId, original);
      if (cancelled || !valid()) return false;
      await this.tabs.setAutoDiscardable(tabId, false);
      if (cancelled || !valid()) return false;
      this.grants.set(tabId, grant);
      this.revokedTabs.delete(tabId);
      return true;
    })().finally(() => this.preparing.delete(tabId));
    this.preparing.set(tabId, { cancel: () => { cancelled = true; }, finished });
    return finished;
  }

  async release(tabId: number, reason: 'canceled_by_user' | 'target_closed' | 'release'): Promise<void> {
    this.grants.delete(tabId);
    this.documents.delete(tabId);
    if (reason === 'canceled_by_user') this.revokedTabs.add(tabId);
    if (reason === 'target_closed') this.revokedTabs.delete(tabId);
    const pending = this.preparing.get(tabId);
    if (pending) {
      pending.cancel();
      await pending.finished.catch(() => undefined);
    }
    if (!(await this.restore(tabId, reason === 'target_closed'))) throw new Error('Tab restoration failed');
  }

  commit(tabId: number, frameId: number, documentId: string): DocumentRef | undefined {
    const grant = this.grantFor(tabId);
    if (!grant) return;
    let frames = this.documents.get(tabId);
    if (!frames || frameId === 0) {
      frames = new Map();
      this.documents.set(tabId, frames);
    }
    const document = { profileId: grant.profileId, tabId, frameId, documentId, generation: ++this.generation };
    frames.set(frameId, document);
    return document;
  }

  current(tabId: number, frameId: number): DocumentRef | undefined {
    return this.documents.get(tabId)?.get(frameId);
  }

  pageShow(tabId: number, frameId: number, documentId: string, persisted: boolean): DocumentRef | undefined {
    if (persisted && this.current(tabId, frameId)?.documentId === documentId) {
      return this.commit(tabId, frameId, documentId);
    }
  }

  checkReference(reference: DocumentRef): typeof STALE_REF | undefined {
    const current = this.current(reference.tabId, reference.frameId);
    return !current || !sameDocument(current, reference) ? STALE_REF : undefined;
  }
}
