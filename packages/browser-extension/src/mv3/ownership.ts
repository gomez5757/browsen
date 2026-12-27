import { def, E_STALE, E_AUTH, fail, fromEntries, mp, quiet, S_ACT, st, tabSession, urlOrigin, type TabAuthorizationTarget } from './cdp-session.js';

type Frame = { documentId: string; generation: number };
const registry = mp<number, {
  ownerId: string; space: string; windowId: number; groupId?: number;
  guest?: boolean; frames: Map<number, Frame>; readonly cdpSession: ReturnType<typeof tabSession>;
}>();
const revoked = st<number>();
const groupOwners = mp<number, string>();
const shared = mp<number, { origin: string; frames: Map<number, Frame> }>();
export const ownership = (id: number) => registry.get(id);
export const isSharedTab = (id: number) => shared.has(id);
export const sharedOrigin = (id: number) => shared.get(id)?.origin;
export const sharedTabsSnapshot = (): Record<number, string> => fromEntries([...shared].map(([id, s]) => [id, s.origin]));
export function shareTab(id: number, origin = '') { revoked.delete(id); shared.set(id, { origin, frames: mp() }); }
const sameOwner = (r: { ownerId: string }, ownerId?: string) => !def(ownerId) || r.ownerId === ownerId;
export function unshareTab(id: number): boolean { const hit = shared.delete(id); if (hit) cancel?.(id); return hit; }
export function clearSharedTabs() { for (const id of [...shared.keys()]) unshareTab(id); }
export const owns = (id: number, ownerId?: string) => {
  if (shared.has(id)) return true;
  const r = ownership(id);
  return !!r && sameOwner(r, ownerId);
};
export const ownGroup = (groupId: number, ownerId: string) => { groupOwners.set(groupId, ownerId); };
export const ownsGroup = (groupId: number, ownerId?: string, space?: string) =>
  [...registry.values()].some(r => r.groupId === groupId && sameOwner(r, ownerId) && (!space || space === r.space))
  || (!space && def(ownerId) && groupOwners.get(groupId) === ownerId);

export function register(id: number, windowId: number, ownerId: string, space: string) {
  if (revoked.has(id) || registry.has(id)) fail(E_AUTH);
  registry.set(id, { ownerId, space, windowId, frames: mp(), get cdpSession() { return tabSession(id); } });
}

let cancel: ((id: number) => void) | undefined;
export const enforceOwnership = (fn: typeof cancel) => { cancel = fn; };
export const enforcing = () => !!cancel;

if (typeof chrome !== 'undefined' && chrome.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener(removed => { revoked.delete(removed); });
}

export function revoke(id: number) {
  if (registry.delete(id)) { revoked.add(id); cancel?.(id); }
}
export function revokeAll(groupId?: number) {
  for (const [id, r] of registry) if (groupId === undefined || r.groupId === groupId) revoke(id);
  if (groupId === undefined) groupOwners.clear(); else groupOwners.delete(groupId);
}

export function matches(tab: chrome.tabs.Tab, ownerId?: string) {
  const id = tab.id!;
  const sharedEntry = shared.get(id);
  if (sharedEntry) {
    const currentOrigin = tab.url ? urlOrigin(tab.url) : undefined;
    if (sharedEntry.origin && currentOrigin && currentOrigin !== sharedEntry.origin) {
      unshareTab(id);
      return false;
    }
    return true;
  }
  const r = ownership(id);
  if (!r) return !enforcing() && !def(ownerId) && !revoked.has(id);
  if ((tab.active && !r.guest && !r.cdpSession?.leaving) || tab.windowId !== r.windowId || (def(r.groupId) && tab.groupId !== r.groupId)) {
    revoke(id);
    return false;
  }
  return def(r.groupId) && sameOwner(r, ownerId);
}

const tabFrames = (id: number) => ownership(id)?.frames ?? shared.get(id)?.frames;

export function committed(id: number, frameId: number, documentId: string) {
  const frames = tabFrames(id);
  if (!frames) return;
  const generation = (frames.get(frameId)?.generation ?? 0) + 1;
  if (!frameId) frames.clear();
  frames.set(frameId, { documentId, generation });
}

export async function checkDocument(tabId: number, target?: TabAuthorizationTarget) {
  if (target?.documentId === undefined && target?.generation === undefined) return;
  const { frameId = 0, origin, documentId, generation } = target;
  const cur = await quiet(chrome.webNavigation.getFrame?.({ tabId, frameId }));
  const frames = tabFrames(tabId), docId = cur?.documentId;
  if (!docId || !frames || (cur.documentLifecycle && cur.documentLifecycle !== S_ACT) ||
      (origin && urlOrigin(cur.url) !== origin)) fail(E_STALE);
  const frame = frames.get(frameId);
  if (!frame) committed(tabId, frameId, docId);
  if ((frame?.documentId ?? docId) !== docId || (def(documentId) && documentId !== docId) ||
      (def(generation) && generation !== (frame?.generation ?? 1))) fail(E_STALE);
}

/** Puts back in front the last tab of the user, never one of the agent's. */
export async function showPrevious(id: number, windowId: number) {
  const last = (await chrome.tabs.query({ windowId })).filter(t => t.id !== id && !ownership(t.id!)).sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
  if (last) await chrome.tabs.update(last.id!, { active: true });
}
