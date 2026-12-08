import { normalizeLoginOrigin } from './vault.js';

export interface KeepAlivePowerSource {
  isSuspended(): boolean;
  subscribe(listener: (suspended: boolean) => void): () => void;
}

export type SessionRenewal = (signal: AbortSignal) => Promise<'active' | 'expired'>;

export interface SessionKeepAliveOptions {
  panicSignal: AbortSignal;
  power: KeepAlivePowerSource;
  onExpired(origin: string): void;
  intervalMs?: number;
}

interface Session {
  renew: SessionRenewal;
  running?: AbortController;
}

/** Own one manager per browser profile. Power notifications come from the trusted host. */
export class SessionKeepAlive {
  private readonly sessions = new Map<string, Session>();
  private readonly intervalMs: number;
  private timer: NodeJS.Timeout | undefined;
  private unsubscribePower: (() => void) | undefined;
  private stopped = false;

  constructor(private readonly options: SessionKeepAliveOptions) {
    this.intervalMs = options.intervalMs ?? 60_000;
    if (!Number.isInteger(this.intervalMs) || this.intervalMs < 1 || this.intervalMs > 2_147_483_647) {
      throw new Error('Invalid keep-alive interval');
    }
    if (options.panicSignal.aborted) {
      this.stopped = true;
      return;
    }
    this.unsubscribePower = options.power.subscribe(this.onPower);
    options.panicSignal.addEventListener('abort', this.stop, { once: true });
    if (options.panicSignal.aborted) this.stop();
  }

  track(origin: string, renew: SessionRenewal): void {
    const key = normalizeLoginOrigin(origin);
    if (this.stopped || this.sessions.has(key)) return;
    this.sessions.set(key, { renew });
    this.schedule();
  }

  untrack(origin: string): void {
    const key = normalizeLoginOrigin(origin);
    const session = this.sessions.get(key);
    this.sessions.delete(key);
    session?.running?.abort();
    if (!this.sessions.size) this.pause();
  }

  readonly stop = (): void => {
    if (this.stopped) return;
    this.stopped = true;
    this.pause();
    this.sessions.clear();
    this.options.panicSignal.removeEventListener('abort', this.stop);
    this.unsubscribePower?.();
    this.unsubscribePower = undefined;
  };

  private readonly onPower = (suspended: boolean): void => {
    if (suspended) this.pause();
    else this.schedule();
  };

  private pause(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const session of this.sessions.values()) session.running?.abort();
  }

  private schedule(): void {
    if (this.timer || this.stopped || !this.sessions.size || this.options.power.isSuspended()) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.stopped && !this.options.power.isSuspended()) {
        for (const [origin, session] of [...this.sessions]) {
          if (this.stopped || this.options.power.isSuspended()) break;
          if (this.sessions.get(origin) === session && !session.running) void this.check(origin, session);
        }
      }
      this.schedule();
    }, this.intervalMs);
    this.timer.unref();
  }

  private async check(origin: string, session: Session): Promise<void> {
    const controller = new AbortController();
    session.running = controller;
    try {
      const state = await session.renew(controller.signal);
      if (state === 'expired' && !controller.signal.aborted && !this.options.power.isSuspended()) {
        this.untrack(origin);
        this.options.onExpired(origin);
      }
    } catch {
      // A failed probe can be transient. Only a confirmed expiration triggers handover.
    } finally {
      delete session.running;
    }
  }
}
