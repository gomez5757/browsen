export class BidiConnectionError extends Error {
  constructor(readonly dispatched: boolean, message: string) {
    super(message);
  }
}

export class BidiProtocolError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'BidiProtocolError';
  }
}

export interface BidiSocket {
  send(frame: string): void;
  close(): void;
  addEventListener(type: 'message' | 'close' | 'error', listener: (event: Event) => void): void;
  removeEventListener(type: 'message' | 'close' | 'error', listener: (event: Event) => void): void;
}

type Parameters = Record<string, unknown>;
type Pending = {
  signal: AbortSignal;
  abort: () => void;
  prepare: () => Parameters;
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  id?: number;
};

const owners = new WeakSet<BidiSocket>();

/** Serializes commands across the entire Firefox WebSocket, including across contexts. */
export class BidiMultiplexer {
  readonly #queue: Pending[] = [];
  #active: Pending | undefined;
  #nextId = 1;
  #closed = false;

  constructor(private readonly socket: BidiSocket) {
    if (owners.has(socket)) throw new Error('BiDi socket already has an owner');
    owners.add(socket);
    socket.addEventListener('message', this.#message);
    socket.addEventListener('close', this.#disconnect);
    socket.addEventListener('error', this.#disconnect);
  }

  send(method: string, prepare: () => Parameters, signal: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.#closed) throw new BidiConnectionError(false, 'BiDi connection closed');
      signal.throwIfAborted();
      const pending: Pending = { method, prepare, signal, resolve, reject, abort: () => {
        if (this.#active === pending) {
          // The browser may still be executing this command. Close instead of advancing.
          if (pending.id !== undefined) this.close();
        } else {
          const index = this.#queue.indexOf(pending);
          if (index >= 0) this.#queue.splice(index, 1);
          this.#reject(pending, signal.reason);
        }
      } };
      this.#queue.push(pending);
      signal.addEventListener('abort', pending.abort, { once: true });
      this.#drain();
    });
  }

  #reject(pending: Pending, error: unknown): void {
    pending.signal.removeEventListener('abort', pending.abort);
    pending.reject(error);
  }

  #drain(): void {
    while (!this.#closed && !this.#active && this.#queue.length) {
      const pending = this.#queue.shift()!;
      this.#active = pending;
      let frame: string;
      try {
        const params = pending.prepare();
        pending.signal.throwIfAborted();
        const id = this.#nextId++;
        frame = JSON.stringify({ id, method: pending.method, params });
        pending.signal.throwIfAborted();
        if (this.#closed) return;
        pending.id = id;
      } catch (error) {
        this.#active = undefined;
        this.#reject(pending, error);
        continue;
      }
      try {
        this.socket.send(frame);
      } catch {
        this.close();
      }
    }
  }

  readonly #message = (event: Event): void => {
    const data: unknown = (event as MessageEvent).data;
    if (typeof data !== 'string') return this.close();
    let reply: Record<string, unknown>;
    try {
      reply = JSON.parse(data);
      if (!reply || typeof reply !== 'object') return this.close();
    } catch {
      return this.close();
    }
    if (reply.type === 'event') return;
    const active = this.#active;
    if (active?.id === undefined || reply.id !== active.id) return;
    if (reply.type !== 'success' && reply.type !== 'error') return this.close();
    active.signal.removeEventListener('abort', active.abort);
    this.#active = undefined;
    if (reply.type === 'success') active.resolve(reply.result);
    else this.#reject(active, new BidiProtocolError(
      typeof reply.error === 'string' ? reply.error : 'unknown error',
      typeof reply.message === 'string' ? reply.message : 'Firefox rejected the BiDi command',
    ));
    this.#drain();
  };

  readonly #disconnect = (): void => this.close();

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.socket.removeEventListener('message', this.#message);
    this.socket.removeEventListener('close', this.#disconnect);
    this.socket.removeEventListener('error', this.#disconnect);
    if (this.#active) {
      this.#reject(this.#active, new BidiConnectionError(this.#active.id !== undefined, 'BiDi connection closed'));
      this.#active = undefined;
    }
    for (const pending of this.#queue.splice(0)) {
      this.#reject(pending, new BidiConnectionError(false, 'BiDi connection closed before dispatch'));
    }
    this.socket.close();
  }
}
