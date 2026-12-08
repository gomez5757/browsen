import { randomUUID } from 'node:crypto';

export type ProfileLabel = 'Work' | 'Personal' | 'Test';

export interface ProfileRegistryEntry {
  readonly id: string;
  readonly label: ProfileLabel;
  addTab(tabId: number): void;
  removeTab(tabId: number): void;
  listTabs(): readonly number[];
  grant(tabId: number, action: string): void;
  revoke(tabId: number, action: string): void;
  listGrants(tabId: number): readonly string[];
  openWorkerSession(): string;
  closeWorkerSession(sessionId: string): boolean;
  listWorkerSessions(): readonly string[];
  canAct(sessionId: string, tabId: number, action: string): boolean;
}

// Keep this registry and its mutators in the local control plane. Authorize each
// worker action against the entry bound to that worker by a trusted caller.
export class ProfileRegistry {
  readonly #profiles = new Map<string, ProfileRegistryEntry>();

  create(label: ProfileLabel): ProfileRegistryEntry {
    if (label !== 'Work' && label !== 'Personal' && label !== 'Test') throw new Error('Invalid profile label');
    const id = randomUUID();
    const tabs = new Map<number, Set<string>>();
    const sessions = new Set<string>();
    const profile: ProfileRegistryEntry = {
      id,
      label,
      addTab(tabId) {
        if (!tabs.has(tabId)) tabs.set(tabId, new Set());
      },
      removeTab(tabId) { tabs.delete(tabId); },
      listTabs: () => [...tabs.keys()],
      grant(tabId, action) {
        const grants = tabs.get(tabId);
        if (!grants) throw new Error('Tab is unavailable in this profile');
        grants.add(action);
      },
      revoke(tabId, action) { tabs.get(tabId)?.delete(action); },
      listGrants: (tabId) => [...(tabs.get(tabId) ?? [])],
      openWorkerSession() {
        const sessionId = randomUUID();
        sessions.add(sessionId);
        return sessionId;
      },
      closeWorkerSession: (sessionId) => sessions.delete(sessionId),
      listWorkerSessions: () => [...sessions],
      canAct: (sessionId, tabId, action) => sessions.has(sessionId) && (tabs.get(tabId)?.has(action) ?? false),
    };
    this.#profiles.set(id, Object.freeze(profile));
    return profile;
  }

  get(id: string): ProfileRegistryEntry | undefined {
    return this.#profiles.get(id);
  }
}
