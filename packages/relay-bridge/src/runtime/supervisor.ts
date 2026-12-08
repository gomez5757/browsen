import { execFile, fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface SessionIdentity {
  sessionId: string;
  clientId: string;
  profileId: string;
  tabId: number;
}

interface Work {
  id: number;
  input: unknown;
  deadlineAt: number;
  timer: NodeJS.Timeout;
  resolve(value: unknown): void;
  reject(error: Error): void;
}

interface Session {
  identity: SessionIdentity;
  child: ChildProcess;
  ready: boolean;
  stopping: boolean;
  queue: Work[];
  current: Work | undefined;
  timer: NodeJS.Timeout | undefined;
  exited: Promise<void>;
  finish(): void;
  shutdownTimer?: NodeJS.Timeout;
  escalationTimer?: NodeJS.Timeout;
}

const tabLocks = new Set<string>();
const shutdownTimeoutMs = 6_000;

export class SessionWorkerSupervisor {
  private readonly sessions = new Map<string, Session>();
  private sequence = 0;

  // The handler module is supplied by the trusted bridge at startup.
  constructor(private readonly handlerModule: URL) {
    if (handlerModule.protocol !== 'file:') throw new Error('Expected a local handler module');
  }

  open(identity: SessionIdentity): void {
    const key = JSON.stringify([identity.profileId, identity.tabId]);
    if (this.sessions.has(identity.sessionId) || tabLocks.has(key)) {
      throw new Error('Session or tab already has a worker');
    }
    const suffix = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
    const child = fork(fileURLToPath(new URL(`./worker-entry${suffix}`, import.meta.url)),
      [this.handlerModule.href], {
        execArgv: [],
        env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        serialization: 'advanced',
        windowsHide: true,
      });
    let finish!: () => void;
    const exited = new Promise<void>(resolve => { finish = resolve; });
    const session: Session = {
      identity: { ...identity }, child, ready: false, stopping: false, queue: [],
      current: undefined, timer: undefined, exited,
      finish: () => {
        if (this.sessions.get(session.identity.sessionId) !== session) return;
        clearTimeout(session.shutdownTimer);
        clearTimeout(session.escalationTimer);
        tabLocks.delete(key);
        this.sessions.delete(session.identity.sessionId);
        finish();
      },
    };
    this.sessions.set(identity.sessionId, session);
    tabLocks.add(key);
    session.timer = setTimeout(() => this.stop(session, 'Worker startup timed out'), 15_000);

    child.on('message', (message: { ready?: boolean; id?: number; ok?: boolean; value?: unknown }) => {
      if (session.stopping || !message || typeof message !== 'object') return;
      if (!session.ready && message.ready === true) {
        clearTimeout(session.timer);
        session.ready = true;
        this.dispatch(session);
        return;
      }
      const work = session.current;
      if (!work || work.id !== message.id) return;
      if (Date.now() >= work.deadlineAt) {
        this.stop(session, 'Worker task timed out');
        return;
      }
      clearTimeout(work.timer);
      session.current = undefined;
      if (message.ok === true) work.resolve(message.value);
      else work.reject(new Error('Worker task failed'));
      this.dispatch(session);
    });
    child.on('error', () => this.stop(session, 'Worker IPC failed'));
    child.on('disconnect', () => this.stop(session, 'Worker disconnected'));
    child.once('close', () => {
      this.stop(session, 'Worker exited');
      session.finish();
    });
  }

  run(identity: SessionIdentity, input: unknown, timeoutMs: number): Promise<unknown> {
    const session = this.find(identity);
    if (!session || session.stopping) {
      return Promise.reject(new Error('Worker session unavailable'));
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      return Promise.reject(new Error('Invalid worker timeout'));
    }
    if (session.queue.length >= 100) return Promise.reject(new Error('Worker queue full'));
    return new Promise((resolve, reject) => {
      const deadlineAt = Date.now() + timeoutMs;
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        if (session.current?.id === id) {
          this.stop(session, 'Worker task timed out');
          return;
        }
        const index = session.queue.findIndex(work => work.id === id);
        if (index < 0) return;
        session.queue.splice(index, 1);
        reject(new Error('Worker task timed out in queue'));
      }, timeoutMs);
      session.queue.push({ id, input, deadlineAt, timer, resolve, reject });
      this.dispatch(session);
    });
  }

  private find(identity: SessionIdentity): Session | undefined {
    const session = this.sessions.get(identity.sessionId);
    if (session?.identity.clientId === identity.clientId &&
        session.identity.profileId === identity.profileId && session.identity.tabId === identity.tabId) return session;
    return undefined;
  }

  private dispatch(session: Session): void {
    if (session.stopping || !session.ready || session.current) return;
    let work = session.queue.shift();
    while (work && work.deadlineAt <= Date.now()) {
      clearTimeout(work.timer);
      work.reject(new Error('Worker task timed out in queue'));
      work = session.queue.shift();
    }
    if (!work) return;
    session.current = work;
    try {
      session.child.send({ id: work.id, input: work.input }, error => {
        if (error) this.stop(session, 'Worker IPC failed');
      });
    } catch {
      this.stop(session, 'Worker IPC failed');
    }
  }

  private stop(session: Session, reason: string): void {
    if (session.stopping) return;
    session.stopping = true;
    clearTimeout(session.timer);
    clearTimeout(session.current?.timer);
    session.current?.reject(new Error(reason));
    session.current = undefined;
    for (const work of session.queue.splice(0)) {
      clearTimeout(work.timer);
      work.reject(new Error(reason));
    }

    const child = session.child;
    session.shutdownTimer = setTimeout(() => {
      if (child.connected) child.disconnect();
      child.unref();
      session.finish();
    }, shutdownTimeoutMs);
    const isRunning = () => child.pid !== undefined && child.exitCode === null && child.signalCode === null;
    const kill = (signal: NodeJS.Signals) => {
      if (isRunning()) child.kill(signal);
    };
    if (!isRunning()) return;
    if (process.platform === 'win32') {
      const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
      execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 },
        error => { if (error) kill('SIGKILL'); });
    } else {
      kill('SIGTERM');
      session.escalationTimer = setTimeout(() => kill('SIGKILL'), 500);
    }
  }

  async close(identity: SessionIdentity): Promise<void> {
    const session = this.find(identity);
    if (!session) return;
    this.stop(session, 'Worker session cancelled');
    await session.exited;
  }

  async cancelAll(): Promise<void> {
    const sessions = [...this.sessions.values()];
    for (const session of sessions) this.stop(session, 'Worker session cancelled');
    await Promise.all(sessions.map(session => session.exited));
  }
}
