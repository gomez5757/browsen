import type { BridgePeer } from '@browsen/native-host';
import {
  ViewerClientMessageSchema,
  type ExtensionViewerPayload,
  type ViewerAccess,
  type ViewerTab,
} from '@browsen/core-protocol';

export interface ViewerExtensionHandle {
  readonly peer: BridgePeer;
  readonly browser: string;
  readonly profile?: string;
  readonly connectionId: string;
  readonly panicId: string;
  readonly viewerSupported: boolean;
  sendViewer(payload: Record<string, unknown>): Promise<void>;
}

interface ExtensionState {
  handle: ViewerExtensionHandle;
  access: ViewerAccess;
  level: string;
  tabs: ViewerTab[];
}

interface ViewerClient {
  peer: BridgePeer;
  closed: boolean;
  sending: boolean;
  controlQueue: object[];
  pendingFrame: Extract<ExtensionViewerPayload, { kind: 'frame' }> | undefined;
  watched?: {
    ext: ViewerExtensionHandle;
    tabId: number;
  } | undefined;
}

const MAX_CONTROL_QUEUE = 64;

export interface ViewerHubDeps {
  isPanicActive(): boolean;
  activatePanic(): void;
  /** What the person does from the viewer goes to the log too. */
  log?(action: string, browser: string, url: string | undefined, error: string | undefined, startedAt: Date): void;
}

/** "localhost:3000" is a page of this computer: with https it never loads. */
const withScheme = (url: string) => /^(?:localhost|127\.\d+\.\d+\.\d+)(?=[:/]|$)/i.test(url.trim()) ? `http://${url.trim()}` : url;

/**
 * Isolated routing hub between the single local viewer client (Orca plugin worker)
 * and connected browser extensions. Frames never enter the general daemon queue,
 * never touch disk or logs, and never reach CLI/MCP peers.
 */
export class ViewerHub {
  private readonly extensions = new Map<BridgePeer, ExtensionState>();
  private client: ViewerClient | undefined;
  private readonly deps: ViewerHubDeps;
  /** Actions sent and not yet written: the extension only answers when one fails. */
  private readonly sent = new Map<BridgePeer, { fail?: string }>();
  private readonly used = new Map<string, number>();

  constructor(deps: ViewerHubDeps) {
    this.deps = deps;
  }

  hasClient(): boolean {
    return !!this.client && !this.client.closed;
  }

  registerExtension(handle: ViewerExtensionHandle): void {
    this.extensions.set(handle.peer, {
      handle,
      access: 'agent',
      level: 'ask_sensitive',
      tabs: [],
    });
    this.broadcastState();
    if (this.hasClient() && handle.viewerSupported) {
      void handle.sendViewer({ op: 'subscribe' }).catch(() => undefined);
    }
  }

  updateExtension(handle: ViewerExtensionHandle): void {
    const entry = this.extensions.get(handle.peer);
    if (!entry) return;
    entry.handle = handle;
    this.broadcastState();
  }

  unregisterExtension(peer: BridgePeer): void {
    const entry = this.extensions.get(peer);
    if (!entry) return;
    this.extensions.delete(peer);
    if (this.client?.watched?.ext.peer === peer) {
      this.client.watched = undefined;
      this.client.pendingFrame = undefined;
      this.enqueueControl({ type: 'viewer:error', code: 'EXTENSION_DISCONNECTED' });
    }
    this.broadcastState();
  }

  notifyPanicChanged(): void {
    this.broadcastState();
  }

  /** Accepts a newly authenticated viewer peer; rejects a second simultaneous viewer. */
  async attachClient(peer: BridgePeer): Promise<boolean> {
    if (this.client && !this.client.closed) {
      await peer.send({ type: 'viewer:error', code: 'VIEWER_BUSY' }).catch(() => undefined);
      peer.close();
      return false;
    }
    const client: ViewerClient = {
      peer,
      closed: false,
      sending: false,
      controlQueue: [],
      pendingFrame: undefined,
    };
    this.client = client;
    this.broadcastState();
    for (const { handle, tabs } of this.extensions.values()) {
      if (tabs.length) {
        this.enqueueControl({
          type: 'viewer:tabs',
          browser: handle.browser,
          ...(handle.profile && { profile: handle.profile }),
          tabs,
        });
      }
      if (handle.viewerSupported) {
        void handle.sendViewer({ op: 'subscribe' }).catch(() => undefined);
      }
    }
    return true;
  }

  detachClient(peer: BridgePeer): void {
    if (this.client?.peer !== peer) return;
    this.client.closed = true;
    this.client.controlQueue.length = 0;
    this.client.pendingFrame = undefined;
    this.client.watched = undefined;
    this.client = undefined;
    for (const { handle } of this.extensions.values()) {
      if (handle.viewerSupported) {
        void handle.sendViewer({ op: 'stop' }).catch(() => undefined);
      }
    }
  }

  handleClientMessage(peer: BridgePeer, raw: unknown): void {
    if (this.client?.peer !== peer || this.client.closed) return;
    const parsed = ViewerClientMessageSchema.safeParse(raw);
    if (!parsed.success) {
      this.enqueueControl({ type: 'viewer:error', code: 'INVALID_VIEWER_MESSAGE' });
      return;
    }
    const msg = parsed.data;
    if (msg.type === 'viewer:hello') {
      this.broadcastState();
      return;
    }
    if (msg.type === 'viewer:panic') {
      this.deps.activatePanic();
      this.broadcastState();
      return;
    }
    if (msg.type === 'viewer:unwatch') {
      this.stopWatched();
      return;
    }
    if (msg.type === 'viewer:ack') {
      const target = msg.browser
        ? this.findExtension(msg.browser, msg.profile)
        : this.client.watched?.ext;
      const tabId = msg.tabId ?? this.client.watched?.tabId;
      if (target?.viewerSupported && tabId !== undefined) {
        void target.sendViewer({ op: 'ack', tabId, seq: msg.seq }).catch(() => undefined);
      }
      return;
    }

    const ext = this.findExtension(msg.browser, msg.profile);
    if (!ext) {
      this.enqueueControl({
        type: 'viewer:error',
        code: 'BROWSER_NOT_CONNECTED',
        ...('tabId' in msg && msg.tabId !== undefined ? { tabId: msg.tabId } : {}),
      });
      return;
    }
    if (!ext.viewerSupported) {
      this.enqueueControl({
        type: 'viewer:error',
        code: 'EXTENSION_RELOAD_REQUIRED',
        ...('tabId' in msg && msg.tabId !== undefined ? { tabId: msg.tabId } : {}),
      });
      return;
    }

    if (msg.type === 'viewer:watch') {
      const prev = this.client.watched;
      if (prev && (prev.ext.peer !== ext.peer || prev.tabId !== msg.tabId)) {
        if (prev.ext.viewerSupported) {
          void prev.ext.sendViewer({ op: 'unwatch', tabId: prev.tabId }).catch(() => undefined);
        }
      }
      this.client.pendingFrame = undefined;
      this.client.watched = { ext, tabId: msg.tabId };
      void ext.sendViewer({
        op: 'watch',
        tabId: msg.tabId,
        maxWidth: msg.maxWidth,
        ...(msg.maxHeight !== undefined && { maxHeight: msg.maxHeight }),
        ...(msg.viewWidth !== undefined && { viewWidth: msg.viewWidth }),
        ...(msg.viewHeight !== undefined && { viewHeight: msg.viewHeight }),
        ...(msg.zoom !== undefined && { zoom: msg.zoom }),
        ...(msg.autoZoom !== undefined && { autoZoom: msg.autoZoom }),
        ...(msg.fitViewport !== undefined && { fitViewport: msg.fitViewport }),
        ...(msg.dpr !== undefined && { dpr: msg.dpr }),
        ...(msg.wsPort !== undefined && { wsPort: msg.wsPort }),
        ...(msg.wsToken !== undefined && { wsToken: msg.wsToken }),
        quality: msg.quality,
        ...(msg.fps !== undefined && { fps: msg.fps }),
      }).catch(() => undefined);
      return;
    }

    if (this.deps.isPanicActive()) {
      this.enqueueControl({ type: 'viewer:error', code: 'PANIC_ACTIVE', ...('tabId' in msg && msg.tabId !== undefined ? { tabId: msg.tabId } : {}) });
      return;
    }
    if (msg.type === 'viewer:tab') this.note(ext, msg.op, msg.tabId, msg.url === undefined ? undefined : withScheme(msg.url));
    if (msg.type === 'viewer:nav') this.note(ext, msg.op, msg.tabId, msg.url === undefined ? undefined : withScheme(msg.url));
    if (msg.type === 'viewer:dialog') this.note(ext, 'dialog', msg.tabId);
    if (msg.type === 'viewer:input' && msg.events.some(({ kind, type }: { kind: string; type?: string }) => kind === 'text' || type === 'mousePressed' || type === 'keyDown' || type === 'rawKeyDown')) {
      // One line a minute for each tab, not one for each key.
      const key = `${ext.connectionId}:${msg.tabId}`, now = Date.now();
      if (now - (this.used.get(key) ?? 0) > 60_000) {
        if (this.used.size > 200) this.used.clear();
        this.used.set(key, now);
        this.note(ext, 'input', msg.tabId);
      }
    }

    if (msg.type === 'viewer:input') {
      void ext.sendViewer({ op: 'input', tabId: msg.tabId, events: msg.events }).catch(() => undefined);
      return;
    }
    if (msg.type === 'viewer:nav') {
      void ext.sendViewer({ op: 'nav', tabId: msg.tabId, navOp: msg.op, ...(msg.url !== undefined && { url: withScheme(msg.url) }) }).catch(() => undefined);
      return;
    }
    if (msg.type === 'viewer:tab') {
      void ext.sendViewer({
        op: 'tab',
        tabOp: msg.op,
        ...(msg.tabId !== undefined && { tabId: msg.tabId }),
        ...(msg.url !== undefined && { url: withScheme(msg.url) }),
      }).catch(() => undefined);
      return;
    }
    if (msg.type === 'viewer:control') {
      void ext.sendViewer({
        op: 'control',
        tabId: msg.tabId,
        take: msg.take,
        ...(msg.force !== undefined && { force: msg.force }),
      }).catch(() => undefined);
      return;
    }
    if (msg.type === 'viewer:dialog') {
      void ext.sendViewer({
        op: 'dialog',
        tabId: msg.tabId,
        accept: msg.accept,
        ...(msg.promptText !== undefined && { promptText: msg.promptText }),
      }).catch(() => undefined);
    }
  }

  private note(ext: ViewerExtensionHandle, action: string, tabId?: number, url?: string): void {
    const { log } = this.deps;
    if (!log) return;
    const startedAt = new Date(), entry: { fail?: string } = {};
    const at = url ?? this.extensions.get(ext.peer)?.tabs.find(tab => tab.id === tabId)?.url;
    this.sent.set(ext.peer, entry);
    setTimeout(() => {
      if (this.sent.get(ext.peer) === entry) this.sent.delete(ext.peer);
      log(action, ext.browser, at, entry.fail, startedAt);
    }, 1500).unref();
  }

  handleExtensionPayload(peer: BridgePeer, payload: ExtensionViewerPayload): void {
    if (payload.kind === 'frame') {
      const client = this.client;
      if (!client || client.closed || client.watched?.ext.peer !== peer || client.watched.tabId !== payload.tabId) return;
      // Only materialize the wire message for frames that survive backpressure.
      client.pendingFrame = payload;
      if (!client.sending) this.pump();
      return;
    }
    const entry = this.extensions.get(peer);
    if (!entry) return;
    const { handle } = entry;
    const targetInfo = { browser: handle.browser, ...(handle.profile && { profile: handle.profile }) };

    if (payload.kind === 'status') {
      entry.access = payload.access;
      entry.level = payload.level;
      this.broadcastState();
      return;
    }
    if (payload.kind === 'tabs') {
      entry.tabs = payload.tabs;
      if (payload.access) entry.access = payload.access;
      if (payload.level) entry.level = payload.level;
      if (this.hasClient()) {
        this.broadcastState();
        this.enqueueControl({ type: 'viewer:tabs', ...targetInfo, tabs: payload.tabs });
      }
      return;
    }
    if (payload.kind === 'error') { const last = this.sent.get(peer); if (last) last.fail ??= payload.code; }
    if (!this.hasClient()) return;

    if (payload.kind === 'meta') {
      this.enqueueControl({
        type: 'viewer:meta',
        ...targetInfo,
        tabId: payload.tabId,
        url: payload.url,
        title: payload.title,
        loading: payload.loading,
        ...(payload.canBack !== undefined && { canBack: payload.canBack }),
        ...(payload.canForward !== undefined && { canForward: payload.canForward }),
        ...(payload.dialog !== undefined && { dialog: payload.dialog }),
        ...(payload.blocked !== undefined && { blocked: payload.blocked }),
      });
      return;
    }
    if (payload.kind === 'activity') {
      this.enqueueControl({
        type: 'viewer:activity',
        ...targetInfo,
        tabId: payload.tabId,
        action: payload.action,
        state: payload.state,
        ...(payload.point && { point: payload.point }),
      });
      return;
    }
    if (payload.kind === 'control') {
      this.enqueueControl({
        type: 'viewer:control',
        ...targetInfo,
        tabId: payload.tabId,
        owner: payload.owner,
      });
      return;
    }
    if (payload.kind === 'error') {
      this.enqueueControl({
        type: 'viewer:error',
        ...targetInfo,
        code: payload.code,
        ...(payload.tabId !== undefined && { tabId: payload.tabId }),
      });
    }
  }

  private findExtension(browser: string, profile?: string): ViewerExtensionHandle | undefined {
    const wanted = browser.toLowerCase();
    const wantedProfile = profile?.toLowerCase();
    const matches = [...this.extensions.values()]
      .map(entry => entry.handle)
      .filter(handle => handle.browser === wanted &&
        (wantedProfile ? handle.profile?.toLowerCase() === wantedProfile : true));
    return matches.at(-1);
  }

  private stopWatched(): void {
    const prev = this.client?.watched;
    if (this.client) {
      this.client.watched = undefined;
      this.client.pendingFrame = undefined;
    }
    if (prev?.ext.viewerSupported) {
      void prev.ext.sendViewer({ op: 'unwatch', tabId: prev.tabId }).catch(() => undefined);
    }
  }

  private broadcastState(): void {
    if (!this.hasClient()) return;
    const panic = this.deps.isPanicActive();
    const browsers = [...this.extensions.values()].map(({ handle, access, level }) => ({
      browser: handle.browser,
      ...(handle.profile && { profile: handle.profile }),
      panic: panic || !!handle.panicId,
      access,
      level,
      supported: handle.viewerSupported,
    }));
    this.enqueueControl({ type: 'viewer:state', panic, browsers });
  }

  private enqueueControl(message: object): void {
    const client = this.client;
    if (!client || client.closed) return;
    const type = (message as { type?: string }).type;
    // Coalesce state/tabs updates of the same type so slow readers stay fresh without overflowing.
    if (type === 'viewer:state') {
      const idx = client.controlQueue.findIndex(m => (m as { type?: string }).type === 'viewer:state');
      if (idx >= 0) client.controlQueue.splice(idx, 1);
    } else if (type === 'viewer:tabs') {
      const m = message as { browser?: string; profile?: string };
      const idx = client.controlQueue.findIndex(item => {
        const it = item as { type?: string; browser?: string; profile?: string };
        return it.type === 'viewer:tabs' && it.browser === m.browser && it.profile === m.profile;
      });
      if (idx >= 0) client.controlQueue.splice(idx, 1);
    } else if (type === 'viewer:activity' && (message as { state?: string; point?: { click?: boolean } }).state === 'step' && !(message as { point?: { click?: boolean } }).point?.click) {
      const idx = client.controlQueue.findIndex(item => {
        const it = item as { type?: string; state?: string; point?: { click?: boolean } };
        return it.type === 'viewer:activity' && it.state === 'step' && !it.point?.click;
      });
      if (idx >= 0) client.controlQueue.splice(idx, 1);
    }
    if (client.controlQueue.length >= MAX_CONTROL_QUEUE) {
      client.controlQueue.shift();
    }
    client.controlQueue.push(message);
    this.pump();
  }

  private pump(): void {
    const client = this.client;
    if (!client || client.closed || client.sending) return;
    let next = client.controlQueue.shift();
    if (!next && client.pendingFrame && client.watched) {
      const { tabId, seq, data, w, h, vw, vh, ts } = client.pendingFrame;
      client.pendingFrame = undefined;
      const handle = this.extensions.get(client.watched.ext.peer)?.handle;
      if (!handle) return;
      next = { type: 'viewer:frame', browser: handle.browser, ...(handle.profile && { profile: handle.profile }),
        tabId, seq, data, w, h, vw, vh, ts };
    }
    if (!next) return;
    client.sending = true;
    void client.peer.send(next).then(() => {
      client.sending = false;
      if (!client.closed && (client.controlQueue.length || client.pendingFrame)) this.pump();
    }, () => {
      if (client.closed) return;
      this.detachClient(client.peer);
      client.peer.close();
    });
  }
}
