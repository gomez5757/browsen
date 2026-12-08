import { performance } from 'node:perf_hooks';
import { redactSensitive } from '../pii/patterns.js';
import { sessionSecrets } from '../pii/scrubber.js';

export function replaceLiteral(text: string, search: string, replacement: string): string {
  return text.replaceAll(search, () => replacement);
}

// Pass complete log records and register any unlabeled secrets before recording them.
export function sanitizeOutput(value: string | Error, knownSecrets: readonly string[] = []): string {
  const secrets = [...knownSecrets, ...sessionSecrets()];
  return typeof value === 'string'
    ? redactSensitive(value, () => '[REDACTED]', secrets)
    : redactSensitive(value.message, () => '[REDACTED]', secrets);
}

export class ConsoleBuffer {
  private readonly entries: string[];
  private cursor = 0;
  private count = 0;

  constructor(private readonly capacity: number, private readonly knownSecrets: readonly string[] = []) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error('Invalid console capacity');
    this.entries = new Array<string>(capacity);
  }

  push(value: string | Error): void {
    this.entries[this.cursor] = sanitizeOutput(value, this.knownSecrets);
    this.cursor = (this.cursor + 1) % this.capacity;
    this.count = Math.min(this.count + 1, this.capacity);
  }

  snapshot(): string[] {
    return Array.from({ length: this.count }, (_, offset) =>
      this.entries[(this.cursor + this.capacity - this.count + offset) % this.capacity]!);
  }
}

export interface RecorderOptions {
  fps: number;
  maxPending: number;
  write: (frames: readonly string[]) => Promise<void>;
  knownSecrets?: readonly string[];
}

// Records sanitized text frames. The sink receives one asynchronous batch at a time.
export class BatchedRecorder {
  private pending: string[] = [];
  private flushing: Promise<void> | undefined;
  private lastFrame = -Infinity;
  private failed = false;
  private closed = false;
  private dropped = 0;

  constructor(private readonly options: RecorderOptions) {
    if (!Number.isFinite(options.fps) || options.fps <= 0 ||
        !Number.isSafeInteger(options.maxPending) || options.maxPending < 1) {
      throw new Error('Invalid recorder limits');
    }
  }

  get droppedFrames(): number {
    return this.dropped;
  }

  record(frame: string): boolean {
    const now = performance.now();
    if (this.closed || this.failed || now - this.lastFrame < 1000 / this.options.fps ||
        this.pending.length >= this.options.maxPending) {
      this.dropped++;
      return false;
    }
    this.lastFrame = now;
    this.pending.push(sanitizeOutput(frame, this.options.knownSecrets));
    this.flushing ??= Promise.resolve().then(() => this.flush());
    return true;
  }

  private async flush(): Promise<void> {
    while (this.pending.length) {
      const batch = this.pending;
      this.pending = [];
      try {
        await this.options.write(batch);
      } catch {
        this.failed = true;
        this.dropped += batch.length + this.pending.length;
        this.pending = [];
      }
    }
    this.flushing = undefined;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.flushing;
    if (this.failed) throw new Error('Recorder output failed');
  }
}
