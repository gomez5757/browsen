export interface BlankTab {
  tabId: number;
}

export interface BlankTabBackend {
  /** Creates about:blank in a fresh disposable context. No account state is copied from the active profile. */
  createIsolatedBlank(): Promise<BlankTab>;
  /** Idempotently closes the tab and disposes of its storage context. */
  dispose(tab: BlankTab): Promise<void>;
}

export class SpeculativeTabPool {
  #spare: BlankTab | undefined;
  #closed = false;
  #queue: Promise<void> = Promise.resolve();

  constructor(private readonly backend: BlankTabBackend) {}

  #enqueue<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = this.#queue.then(operation);
    this.#queue = result.then(() => {}, () => {});
    return result;
  }

  warm(): Promise<void> {
    return this.#enqueue(async () => {
      if (this.#closed || this.#spare) return;
      this.#spare = await this.backend.createIsolatedBlank();
    });
  }

  /** Transfers ownership and disposal responsibility to the caller. */
  take(): Promise<BlankTab | undefined> {
    return this.#enqueue(async () => {
      if (this.#closed) return;
      const tab = this.#spare;
      this.#spare = undefined;
      return tab;
    });
  }

  close(): Promise<void> {
    this.#closed = true;
    return this.#enqueue(async () => {
      if (!this.#spare) return;
      await this.backend.dispose(this.#spare);
      this.#spare = undefined;
    });
  }
}
