import { debuggerLost, frameTree as readFrameTree, send, type FrameTree, type TabSession } from './cdp-session.js';
import { INVISIBLE_TEXT, isSecretName, isSensitiveValue, REDACTED, redactSensitiveText } from './redact-sensitive.js';
import { redactUrl } from './urls.js';

interface AXValue { value?: unknown }
interface AXNode {
  nodeId: string;
  parentId?: string;
  ignored?: boolean;
  role?: AXValue;
  name?: AXValue;
  value?: AXValue;
  properties?: { name: string; value?: AXValue }[];
  childIds?: string[];
  backendDOMNodeId?: number;
}
export interface ElementRef {
  /** '' for frames rendered by the tab's own process, otherwise the iframe targetId. */
  frameKey: string;
  frameId?: string;
  loaderId?: string | undefined;
  backendNodeId: number;
}

const INTERACTIVE = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option', 'checkbox', 'radio',
  'switch', 'slider', 'spinbutton', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'treeitem',
]);
const VALUE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider']);
const AX_STATES = ['checked', 'selected', 'expanded', 'disabled', 'required', 'focused'];
const FORM_INPUT_ROLES = new Set([
  'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'spinbutton', 'slider', 'switch',
]);
const CHROME_LANDMARKS = new Set(['navigation', 'contentinfo', 'complementary']);
const TABLE_ROLES = new Set(['table', 'grid', 'treegrid']);
const CELL_ROLES = new Set(['cell', 'columnheader', 'rowheader', 'gridcell']);
const SEP_STATIC_RE = /^[\s·|/,•\-–—]*$/;
const AX_NOISE = new RegExp(`^ | $| {2}|[^\\S ]|${INVISIBLE_TEXT.source}`);
// Ordinary AX labels can skip both whitespace cleanup and the redactor's full scan.
const AX_REDACT = /[^\x20-\x7e]|[@:=]|^ | $|  |\b(?:Bearer |Basic |eyJ)|[a-z]{2}\d{2}|\d(?:\d\.\d|(?:[ -]?\d){6})/i;
const MAX_REFS_PER_TAB = 5000;

interface RefCounter { next: number; navigation: number }
interface TabRefs extends RefCounter { reserved: number; byRef: Map<string, ElementRef>; byNode: Map<string, string> }
interface TreeBaseline { tabId: number; url: string; lines: string[]; diffable: boolean }
const tabRefs = new Map<number, TabRefs>();
const baselines = new Map<string, TreeBaseline>();
let listening = false;
const COUNTER_KEY = 'browsenRefCounters';
let counterQueue = Promise.resolve();

function updateCounters(update: (counters: Record<number, RefCounter>) => boolean): Promise<void> {
  const pending = counterQueue.then(async () => {
    const storage = globalThis.chrome?.storage?.session;
    if (!storage?.get || !storage.set) return;
    const stored = await storage.get<{ [COUNTER_KEY]?: Record<number, RefCounter> }>(COUNTER_KEY);
    const counters = stored[COUNTER_KEY] ?? {};
    if (update(counters)) await storage.set({ [COUNTER_KEY]: counters });
  });
  counterQueue = pending.catch(() => undefined);
  return pending;
}

function forgetBaselines(tabId: number): void {
  for (const [key, baseline] of baselines) if (baseline.tabId === tabId) baselines.delete(key);
}

function refsFor(tabId: number): TabRefs {
  if (!listening) {
    listening = true;
    chrome.tabs.onRemoved.addListener(removed => {
      tabRefs.delete(removed);
      forgetBaselines(removed);
    });
    // Node ids can be reused by a new document, so a new page invalidates every ref (numbering keeps going).
    chrome.webNavigation?.onCommitted?.addListener(({ tabId, frameId }) => {
      if (frameId !== 0) return;
      forgetBaselines(tabId);
      const refs = tabRefs.get(tabId);
      if (refs) { refs.navigation++; refs.byRef.clear(); refs.byNode.clear(); }
      void updateCounters(counters => {
        const counter = counters[tabId] ??= { next: 1, navigation: 0 };
        counter.navigation++;
        if (refs) refs.navigation = Math.max(refs.navigation, counter.navigation);
        return true;
      }).catch(() => undefined);
    });
  }
  let refs = tabRefs.get(tabId);
  if (!refs) {
    refs = { next: 1, reserved: 0, navigation: 0, byRef: new Map(), byNode: new Map() };
    tabRefs.set(tabId, refs);
  }
  return refs;
}

async function reserveRefs(tabId: number): Promise<TabRefs> {
  const refs = refsFor(tabId);
  const storage = globalThis.chrome?.storage?.session;
  if (!storage?.get || !storage.set) return refs;
  while (refs.next + MAX_REFS_PER_TAB - refs.byRef.size > refs.reserved) {
    let reserved = refs.reserved;
    await updateCounters(counters => {
      if (!refs.reserved && counters[tabId]) {
        refs.next = counters[tabId].next;
        refs.navigation = Math.max(refs.navigation, counters[tabId].navigation);
      }
      reserved = refs.next + MAX_REFS_PER_TAB - refs.byRef.size;
      if (reserved <= refs.reserved) return false;
      counters[tabId] = { next: reserved, navigation: refs.navigation };
      return true;
    });
    refs.reserved = Math.max(refs.reserved, reserved);
  }
  return refs;
}

function refFor(refs: TabRefs, element: ElementRef): string {
  const key = nodeKey(element.frameKey, element.backendNodeId, element.loaderId);
  const existing = refs.byNode.get(key);
  if (existing) return existing;
  if (refs.byRef.size >= MAX_REFS_PER_TAB) throw new Error('REF_LIMIT');
  return registerRef(refs, element, key, `e${refs.next}`);
}

function nodeKey(frameKey: string, id: number, loaderId?: string): string {
  return `${frameKey}:${loaderId ?? ''}:${id}`;
}

function registerRef(refs: TabRefs, element: ElementRef, key: string, ref: string): string {
  // Numbers never restart: an old ref must fail with REF_UNKNOWN, never point at another element.
  refs.next++;
  refs.byRef.set(ref, element);
  refs.byNode.set(key, ref);
  return ref;
}

export function lookupRef(tabId: number, ref: string): ElementRef {
  const element = tabRefs.get(tabId)?.byRef.get(ref);
  if (!element) throw new Error('REF_UNKNOWN');
  return element;
}

export function listTabRefs(tabId: number): ({ ref: string } & ElementRef)[] {
  return [...(tabRefs.get(tabId)?.byRef.entries() ?? [])].map(([ref, element]) => ({ ref, ...element }));
}

function text(value: AXValue | undefined, redact = false): string {
  const v = value?.value;
  const raw = typeof v === 'number' ? String(v) : v;
  if (typeof raw !== 'string') return '';
  if (redact && !AX_REDACT.test(raw)) return raw;
  const clean = AX_NOISE.test(raw) ? raw.replace(INVISIBLE_TEXT, '').replace(/\s{2,}|[^\S ]/g, ' ').trim() : raw;
  return redact ? redactSensitiveText(clean) : clean;
}

function prop(node: AXNode, name: string): unknown {
  return node.properties?.find(p => p.name === name)?.value?.value;
}

/** A contenteditable without an ARIA role is a text box for the agent; its inner nodes are editable but not focusable. */
function roleOf(node: AXNode): string {
  const raw = node.role?.value;
  const role = typeof raw === 'string' && !/[^\x21-\x7e]/.test(raw) ? raw : text(node.role);
  if (role === 'StaticText' || role === 'InlineTextBox' || INTERACTIVE.has(role)) return role;
  const properties = node.properties;
  if (!properties?.length) return role;
  let editable: boolean | undefined;
  let focusable: boolean | undefined;
  for (const { name, value } of properties) {
    if (name === 'editable') editable ??= Boolean(value?.value);
    if (name === 'focusable') focusable ??= value?.value === true;
    if (editable === false || focusable === false) break;
    if (editable && focusable) return 'textbox';
  }
  return role;
}

function quote(value: string, max = 120): string {
  return JSON.stringify(value.length > max ? `${value.slice(0, max)}...` : value);
}

function describe(node: AXNode, role: string): string {
  const name = text(node.name, true);
  let line = name ? `${role} ${quote(name)}` : role;
  if (VALUE_ROLES.has(role)) {
    const raw = text(node.value);
    if (raw) line += ` = ${quote(isSecretName(text(node.name)) || isSensitiveValue(raw) ? REDACTED : redactSensitiveText(raw), 80)}`;
  }
  if (node.properties?.length) {
    const states: boolean[] = [];
    for (const { name, value } of node.properties) {
      const i = AX_STATES.indexOf(name);
      if (i !== -1) states[i] ??= value?.value === true || (name === 'checked' && value?.value === 'true');
    }
    for (let i = 0; i < states.length; i++) if (states[i]) line += ' ' + AX_STATES[i];
  }
  return line;
}

// Page text that looks like the tree's own syntax is quoted, so a page cannot fake refs or frame headers.
export function pageLine(value: string): string {
  return quotePageLine(value.replace(INVISIBLE_TEXT, ''));
}

function quotePageLine(clean: string): string {
  return /^\s*(?:\[|---|#|"|\()/.test(clean) ? JSON.stringify(clean) : clean;
}

interface Budget { chars: number; full: boolean; controls: number }
interface TreeView { only: boolean; filter: string; scope: ElementRef | undefined }
type StackItem = { node: AXNode; quiet: boolean } | { note: string };

/** Renders one frame's accessibility tree as compact lines; interactive nodes get refs. */
function renderFrame(
  refs: TabRefs, { id: frameId, frameKey, loaderId, nodes }: FrameAX, out: string[],
  seen: Set<number>, budget: Budget, wantTitle: boolean, { only, filter, scope }: TreeView,
): string {
  const compact = !filter && !scope;
  const byId: Record<string, AXNode> = Object.create(null);
  const roots: AXNode[] = [];
  let parents = false;
  let childSet: Set<string> | undefined;
  let scopeRoot: AXNode | undefined;
  for (const node of nodes) {
    byId[node.nodeId] = node;
    if (!node.parentId) roots.push(node);
    if (node.parentId !== undefined) parents = true;
    if (!parents && node.childIds?.length) {
      childSet ??= new Set();
      for (const id of node.childIds) childSet.add(id);
    }
    if (scope && node.backendDOMNodeId === scope.backendNodeId && (!scopeRoot || scopeRoot.ignored)) scopeRoot = node;
  }
  const roleMemo = new Map<string, string>();
  const formMemo = new Map<string, boolean>();
  const getRole = (node: AXNode): string => {
    let role = roleMemo.get(node.nodeId);
    if (role === undefined) roleMemo.set(node.nodeId, role = roleOf(node));
    return role;
  };
  const isSepStaticText = (node: AXNode): boolean =>
    !node.ignored && getRole(node) === 'StaticText' && SEP_STATIC_RE.test(text(node.name));
  const hasFormInput = (nodeId: string, active = new Set<string>()): boolean => {
    const cached = formMemo.get(nodeId);
    if (cached !== undefined) return cached;
    if (active.has(nodeId)) return false;
    active.add(nodeId);
    const cur = byId[nodeId];
    if (!cur) return false;
    let found = !cur.ignored && FORM_INPUT_ROLES.has(getRole(cur));
    if (!found && cur.childIds) {
      for (const cid of cur.childIds) {
        if (hasFormInput(cid, active)) { found = true; break; }
      }
    }
    formMemo.set(nodeId, found);
    return found;
  };
  const singleLinkTarget = (node: AXNode, depth = 0, seenLinks = new Set<string>()): boolean => {
    if (depth > 4 || seenLinks.has(node.nodeId)) return false;
    seenLinks.add(node.nodeId);
    if (!node.ignored) {
      const r = getRole(node);
      if (r === 'link') return true;
      if (INTERACTIVE.has(r) || r === 'heading' || r === 'StaticText' || r === 'image' || r === 'img') return false;
    }
    const meaningful: AXNode[] = [];
    for (const cid of node.childIds ?? []) {
      const child = byId[cid];
      if (!child || isSepStaticText(child)) continue;
      meaningful.push(child);
      if (meaningful.length > 1) return false;
    }
    return meaningful.length === 1 && singleLinkTarget(meaningful[0]!, depth + 1, seenLinks);
  };
  const blockSignature = (node: AXNode): string => {
    if (!node.ignored) {
      const r = getRole(node);
      if (INTERACTIVE.has(r) || r === 'StaticText' || r === 'InlineTextBox' ||
          r === 'heading' || r === 'LabelText' || r === 'image' || r === 'img' || r === 'RootWebArea') {
        return '';
      }
    }
    if (!node.childIds?.length || hasFormInput(node.nodeId)) return '';
    const tokens: string[] = [];
    const seenNodes = new Set<string>();
    const walkSig = (cur: AXNode, depth: number): boolean => {
      if (depth > 5 || seenNodes.size > 30 || seenNodes.has(cur.nodeId)) return false;
      seenNodes.add(cur.nodeId);
      if (!cur.ignored) {
        const r = getRole(cur);
        if (r === 'StaticText') { if (!isSepStaticText(cur) && text(cur.name)) tokens.push('T'); return true; }
        if (r === 'InlineTextBox' || r === 'LabelText') return true;
        if (r === 'heading') { tokens.push('H'); return true; }
        if (r === 'image' || r === 'img') { tokens.push('I'); return true; }
        if (INTERACTIVE.has(r)) { tokens.push(r); return true; }
      }
      for (const cid of cur.childIds ?? []) {
        const child = byId[cid];
        if (child && !walkSig(child, depth + 1)) return false;
      }
      return true;
    };
    if (!walkSig(node, 0) || tokens.length < 2) return '';
    return tokens.join('+');
  };
  const collectLandmarkItems = (rootNode: AXNode, role: string): StackItem[] | undefined => {
    if (hasFormInput(rootNode.nodeId)) return undefined;
    const items: AXNode[] = [];
    const visited = new Set<string>([rootNode.nodeId]);
    const walkLandmark = (cur: AXNode) => {
      for (const cid of cur.childIds ?? []) {
        const child = byId[cid];
        if (!child || visited.has(child.nodeId)) continue;
        visited.add(child.nodeId);
        if (!child.ignored && INTERACTIVE.has(getRole(child))) {
          items.push(child);
          continue;
        }
        walkLandmark(child);
      }
    };
    walkLandmark(rootNode);
    if (items.length <= 4) return undefined;
    return [
      ...items.slice(0, 1).map(item => ({ node: item, quiet: false })),
      { note: `(+${items.length - 1} more in ${role})` },
    ];
  };
  const collectTableItems = (rootNode: AXNode): StackItem[] | undefined => {
    if (hasFormInput(rootNode.nodeId)) return undefined;
    const prefix: AXNode[] = [];
    const rows: AXNode[] = [];
    const visited = new Set<string>([rootNode.nodeId]);
    const walkTable = (cur: AXNode) => {
      for (const cid of cur.childIds ?? []) {
        const child = byId[cid];
        if (!child || visited.has(child.nodeId)) continue;
        visited.add(child.nodeId);
        if (!child.ignored) {
          const r = getRole(child);
          if (r === 'row') { rows.push(child); continue; }
          if (TABLE_ROLES.has(r)) { if (!rows.length) prefix.push(child); continue; }
          if (r === 'caption') { if (!rows.length) prefix.push(child); continue; }
        }
        walkTable(child);
      }
    };
    walkTable(rootNode);
    if (rows.length <= 5) return undefined;
    return [
      ...prefix.map(node => ({ node, quiet: false })),
      ...rows.slice(0, 2).map(row => ({ node: row, quiet: false })),
      { note: `(+${rows.length - 2} more rows)` },
    ];
  };
  const planChildren = (childIds: string[], mute: boolean): StackItem[] => {
    const rawChildren = childIds.map(cid => byId[cid]).filter((c): c is AXNode => c !== undefined);
    if (!compact || rawChildren.length < 8) return rawChildren.map(child => ({ node: child, quiet: mute }));
    // Pass 1: collapse contiguous link runs >= 8 (ignoring whitespace/punctuation separators).
    const afterLinks: StackItem[] = [];
    for (let i = 0; i < rawChildren.length;) {
      const cur = rawChildren[i]!;
      if (singleLinkTarget(cur)) {
        const runLinks: AXNode[] = [cur];
        let j = i + 1;
        let lastLinkEnd = i + 1;
        while (j < rawChildren.length) {
          const next = rawChildren[j]!;
          if (isSepStaticText(next)) { j++; continue; }
          if (singleLinkTarget(next)) { runLinks.push(next); lastLinkEnd = ++j; continue; }
          break;
        }
        if (runLinks.length >= 8) {
          for (const kept of runLinks.slice(0, 1)) afterLinks.push({ node: kept, quiet: mute });
          afterLinks.push({ note: `(+${runLinks.length - 1} more links)` });
          i = lastLinkEnd;
          continue;
        }
      }
      afterLinks.push({ node: cur, quiet: mute });
      i++;
    }
    // Pass 2: collapse contiguous homogeneous multi-node block runs >= 8.
    const planned: StackItem[] = [];
    for (let i = 0; i < afterLinks.length;) {
      const item = afterLinks[i]!;
      const sig = 'node' in item ? blockSignature(item.node) : '';
      if (sig) {
        const runBlocks: StackItem[] = [item];
        let j = i + 1;
        let lastBlockEnd = i + 1;
        while (j < afterLinks.length) {
          const next = afterLinks[j]!;
          if ('node' in next && isSepStaticText(next.node)) { j++; continue; }
          if ('node' in next && blockSignature(next.node) === sig) {
            runBlocks.push(next);
            lastBlockEnd = ++j;
            continue;
          }
          break;
        }
        if (runBlocks.length >= 8) {
          planned.push(runBlocks[0]!, { note: `(+${runBlocks.length - 1} similar items)` });
          i = lastBlockEnd;
          continue;
        }
      }
      planned.push(item);
      i++;
    }
    return planned;
  };
  const renderTextRow = (rowNode: AXNode): boolean => {
    const cells: string[] = [];
    const rowSeenNodes: number[] = [];
    const visited = new Set<string>([rowNode.nodeId]);
    const collectCell = (cellNode: AXNode, depth: number, parts: string[]): boolean => {
      if (depth > 6 || visited.size > 100) return false;
      for (const cid of cellNode.childIds ?? []) {
        const child = byId[cid];
        if (!child || visited.has(child.nodeId)) continue;
        visited.add(child.nodeId);
        if (!child.ignored) {
          const r = getRole(child);
          if (INTERACTIVE.has(r) || r === 'heading' || r === 'image' || r === 'img' || TABLE_ROLES.has(r)) return false;
          if (child.backendDOMNodeId !== undefined) {
            if (seen.has(child.backendDOMNodeId)) continue;
            rowSeenNodes.push(child.backendDOMNodeId);
          }
          if (r === 'StaticText') {
            const t = text(child.name, true).trim();
            if (t) parts.push(t);
            continue;
          }
          if (r === 'InlineTextBox') continue;
        }
        if (!collectCell(child, depth + 1, parts)) return false;
      }
      return true;
    };
    const walkRow = (cur: AXNode, depth: number): boolean => {
      if (depth > 6 || visited.size > 100) return false;
      for (const cid of cur.childIds ?? []) {
        const child = byId[cid];
        if (!child || visited.has(child.nodeId)) continue;
        visited.add(child.nodeId);
        if (!child.ignored) {
          const r = getRole(child);
          if (INTERACTIVE.has(r) || r === 'heading' || r === 'image' || r === 'img' || TABLE_ROLES.has(r)) return false;
          if (child.backendDOMNodeId !== undefined) {
            if (seen.has(child.backendDOMNodeId)) continue;
            rowSeenNodes.push(child.backendDOMNodeId);
          }
          if (CELL_ROLES.has(r)) {
            const parts: string[] = [];
            if (!collectCell(child, depth + 1, parts)) return false;
            const cellText = parts.join(' ').trim() || text(child.name, true).trim();
            if (cellText) cells.push(cellText);
            continue;
          }
          if (r === 'StaticText') {
            const t = text(child.name, true).trim();
            if (t) cells.push(t);
            continue;
          }
          if (r === 'InlineTextBox') continue;
        }
        if (!walkRow(child, depth + 1)) return false;
      }
      return true;
    };
    if (!walkRow(rowNode, 0)) return false;
    for (const id of rowSeenNodes) seen.add(id);
    if (cells.length) push(quotePageLine(cells.join(' | ').slice(0, 300)));
    return true;
  };
  let title = '';
  const stack: StackItem[] = [];
  for (let i = roots.length - 1; i >= 0; i--) {
    const node = roots[i]!;
    if (!parents && childSet?.has(node.nodeId)) continue;
    if (!scope) stack.push({ node, quiet: false });
    if (wantTitle && node.role?.value === 'RootWebArea') title = text(node.name, true) || title;
  }
  if (scope) {
    if (!scopeRoot) throw new Error('REF_STALE');
    stack.push({ node: scopeRoot, quiet: false });
  }
  const push = (line: string) => {
    if (filter && !normalizeName(line).includes(filter)) return false;
    budget.chars -= line.length + 1;
    if (budget.chars < 0) {
      budget.full = true;
      return false;
    }
    out.push(line);
    return true;
  };
  const pushItems = (items: StackItem[]) => {
    for (let i = items.length - 1; i >= 0; i--) stack.push(items[i]!);
  };
  // Stops once the text is full, so no refs are handed out for lines the agent never sees.
  while (stack.length && !budget.full) {
    const item = stack.pop()!;
    if ('note' in item) { push(item.note); continue; }
    const { node, quiet } = item;
    const nodeId = node.backendDOMNodeId;
    let mute = quiet;
    if (!node.ignored) {
      if (nodeId !== undefined) {
        if (seen.has(nodeId)) continue;
        seen.add(nodeId);
      }
      const role = getRole(node);
      if (INTERACTIVE.has(role) && nodeId !== undefined) {
        const key = nodeKey(frameKey, nodeId, loaderId);
        const existing = refs.byNode.get(key);
        if (!existing && refs.byRef.size >= MAX_REFS_PER_TAB) {
          budget.full = true;
          break;
        }
        const ref = existing ?? `e${refs.next}`;
        if (push(`[${ref}] ${describe(node, role)}`)) {
          if (!existing) registerRef(refs, { frameKey, frameId, loaderId, backendNodeId: nodeId }, key, ref);
          budget.controls++;
        }
        if (budget.full) break;
        // A select lists every option: the current value is already on its line.
        if (role === 'combobox') continue;
        mute = true;
      } else if (role === 'heading') {
        const name = text(node.name, true);
        if (name) push(`${'#'.repeat(Math.min(Number(prop(node, 'level')) || 2, 6))} ${name.slice(0, 200)}`);
        mute = true;
      } else if (role === 'LabelText') {
        // The label text is already the name of the field it labels.
        mute = true;
      } else if (role === 'StaticText' || role === 'image' || role === 'img') {
        const name = quiet || only ? '' : text(node.name, true);
        if (role === 'StaticText') {
          if (name) push(quotePageLine(name.slice(0, 300)));
          continue;
        }
        if (name) push(`img ${quote(name, 80)}`);
      } else if (compact && CHROME_LANDMARKS.has(role)) {
        const items = collectLandmarkItems(node, role);
        if (items) { pushItems(items); continue; }
      } else if (compact && TABLE_ROLES.has(role)) {
        const items = collectTableItems(node);
        if (items) { pushItems(items); continue; }
      } else if (!only && !quiet && role === 'row' && renderTextRow(node)) {
        continue;
      }
    }
    const childIds = node.childIds;
    if (budget.full || !childIds) continue;
    pushItems(planChildren(childIds, mute));
  }
  return title;
}

function flatten(tree: FrameTree, list: FrameTree['frame'][] = []): FrameTree['frame'][] {
  list.push(tree.frame);
  for (const child of tree.childFrames ?? []) flatten(child, list);
  return list;
}

export interface FrameStat { url: string; nodes: number; lines: number; error?: string }

interface FrameAX {
  id: string;
  url: string;
  frameKey: string;
  loaderId?: string;
  nodes: AXNode[];
  error?: string;
}

interface TreeCache {
  url?: string;
  navSeq: TabSession['navSeq'];
  frameTree: Promise<FrameTree>;
  childTrees: Map<string, FrameTree>;
  axByFrame: Map<string, AXNode[]>;
}

const treeCache = new WeakMap<TabSession, TreeCache>();

export function invalidateTreeCache(session: TabSession): void {
  treeCache.delete(session);
}

export function frameAt(tree: FrameTree, id?: string) {
  return id === undefined ? tree.frame : flatten(tree).find(frame => frame.id === id);
}

function frameUrl(frame: FrameTree['frame']): string {
  return frame.url + (frame.urlFragment ?? '');
}

export async function readFrameOrigin(target: TabSession['root'], frameId?: string): Promise<string | undefined> {
  return frameAt(await readFrameTree(target), frameId)?.securityOrigin;
}

async function loadCache(session: TabSession): Promise<TreeCache> {
  let cached = treeCache.get(session);
  while (cached && cached.navSeq === session.navSeq) {
    if (cached.url === undefined) return cached;
    const tab = await chrome.tabs.get?.(session.tabId).catch(() => undefined);
    const current = treeCache.get(session);
    if (current === cached) {
      if (cached.navSeq === session.navSeq && (tab?.url === undefined || tab.url === cached.url)) return cached;
      break;
    }
    cached = current;
  }
  const fresh: TreeCache = {
    navSeq: session.navSeq,
    frameTree: readFrameTree(session.root),
    childTrees: new Map(),
    axByFrame: new Map(),
  };
  treeCache.set(session, fresh);
  try {
    fresh.url = frameUrl((await fresh.frameTree).frame);
    return fresh;
  } catch (error) {
    if (treeCache.get(session) === fresh) invalidateTreeCache(session);
    throw error;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readAX(target: TabSession['root'], frameKey: string, frame: FrameTree['frame'], cache?: TreeCache): Promise<FrameAX> {
  const key = `${target.sessionId ?? ''}:${frame.id}`;
  try {
    let nodes = cache?.axByFrame.get(key);
    if (!nodes) {
      ({ nodes } = await send<{ nodes: AXNode[] }>(target, 'Accessibility.getFullAXTree', { frameId: frame.id }));
      cache?.axByFrame.set(key, nodes);
    }
    return { ...frame, frameKey, nodes };
  } catch (error) {
    return { ...frame, frameKey, nodes: [], error: errorText(error) };
  }
}

async function readScopedFrame(session: TabSession, { frameKey, frameId, loaderId }: ElementRef) {
  let target: TabSession['root'];
  let tree: FrameTree;
  try {
    target = frameKey ? session.target(frameKey) : session.root;
    tree = await readFrameTree(target);
  } catch { throw new Error('REF_STALE'); }
  const frame = frameAt(tree, frameId);
  if (!frame || (loaderId && frame.loaderId && loaderId !== frame.loaderId)) throw new Error('REF_STALE');
  return { frame: await readAX(target, frameKey, frame), mainId: frameKey ? '' : tree.frame.id };
}

/** Visits the main frame first, then fetches the remaining frames in parallel if needed. */
async function visitFrames(
  session: TabSession, visit: (frame: FrameAX, mainId: string) => boolean | void,
  { debug = false, useCache = false } = {},
) {
  const { root, children } = session;
  const cache = useCache ? await loadCache(session) : undefined;
  const tree = await (cache?.frameTree ?? readFrameTree(root));
  const main = tree.frame;
  const url = frameUrl(main);
  const stop = visit(await readAX(root, '', main, cache), main.id) === true;
  if (!tree.childFrames?.length && !children.size) return { url, frames: 1 };
  const roots = flatten(tree);
  const targets = [...children.values()];
  const ids = new Set(roots.map(frame => frame.id));
  if (stop && !debug) {
    for (const child of targets) ids.add(child.targetId);
    return { url, frames: ids.size };
  }

  for (const child of targets) ids.add(child.targetId);
  async function* jobs() {
    for (const frame of roots.slice(1)) {
      if (!children.has(frame.id)) yield () => readAX(root, '', frame, cache);
    }
    for (const child of targets) {
      const frameKey = child.targetId;
      try {
        const target = session.target(frameKey);
        let childTree = cache?.childTrees.get(child.sessionId);
        if (!childTree) {
          childTree = await readFrameTree(target);
          cache?.childTrees.set(child.sessionId, childTree);
        }
        for (const frame of flatten(childTree)) {
          if (children.has(frame.id) && frame.id !== frameKey) continue;
          ids.add(frame.id);
          yield () => readAX(target, frameKey, frame, cache);
        }
      } catch (error) {
        const frame: FrameAX = { id: frameKey, url: child.url, frameKey, nodes: [], error: errorText(error) };
        yield async () => frame;
      }
    }
  }

  let batch: Promise<FrameAX>[] = [];
  async function visitBatch() {
    for (const frame of await Promise.all(batch)) {
      if (visit(frame, main.id) === true && !debug) return true;
    }
    return false;
  }
  for await (const job of jobs()) {
    batch.push(job());
    if (batch.length < 4) continue;
    if (await visitBatch()) return { url, frames: ids.size };
    batch = [];
  }
  await visitBatch();
  return { url, frames: ids.size };
}

export interface FindQuery { role?: string; name: string; exact?: boolean; nth?: number; unique?: (find: FindQuery) => void }

export function normalizeName(name: string): string {
  return name.replace(/\s+/g, ' ').trim().normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

const CHOICE_ROLES = new Set(['option', 'menuitem', 'menuitemradio', 'gridcell', 'treeitem']);

export async function popupOptions(target: TabSession['root'], objectId: string) {
  const { nodes } = await send<{ nodes: AXNode[] }>(target, 'Accessibility.queryAXTree', { objectId });
  return nodes.flatMap(node => {
    const backendNodeId = node.backendDOMNodeId;
    if (node.ignored || backendNodeId === undefined || !CHOICE_ROLES.has(roleOf(node))) return [];
    const name = text(node.name, true);
    return name ? [{ backendNodeId, name }] : [];
  });
}

// Never useful targets for a step: the page itself and bare text runs (their element is the useful one).
const NOT_TARGETS = new Set(['RootWebArea', 'StaticText', 'InlineTextBox', 'LabelText', 'generic', 'none']);

export async function findElement(session: TabSession, query: FindQuery, useCache = false): Promise<string> {
  const refs = await reserveRefs(session.tabId);
  const navigation = refs.navigation;
  const wanted = normalizeName(query.name);
  const nth = query.nth ?? 0;
  // Without a role, controls win over other named nodes (a heading or label with the same text).
  const tiers: ElementRef[][] = [[], []];
  const seen = new Set<string>();
  let locator: FindQuery | undefined;
  await visitFrames(session, ({ id: frameId, frameKey, loaderId, nodes }) => {
    for (const node of nodes) {
      const { backendDOMNodeId: nodeId } = node;
      if (node.ignored || nodeId === undefined) continue;
      const role = roleOf(node);
      if (query.role !== undefined ? role !== query.role : NOT_TARGETS.has(role)) continue;
      const name = normalizeName(text(node.name, true));
      if (!(query.exact ? name === wanted : name.includes(wanted))) continue;
      const key = nodeKey(frameKey, nodeId);
      if (seen.has(key)) continue;
      seen.add(key);
      if (query.unique) {
        if (seen.size > 1) return true;
        locator = { role, name: text(node.name, true), exact: true };
      }
      tiers[query.role !== undefined || INTERACTIVE.has(role) ? 0 : 1]!.push({ frameKey, frameId, loaderId, backendNodeId: nodeId });
      if (!query.unique && tiers[0]!.length > nth) return true;
    }
  }, { useCache });
  if (query.unique && seen.size > 1) throw new Error('FIND_AMBIGUOUS');
  const match = tiers[0]!.length ? tiers[0]![nth] : tiers[1]![nth];
  if (!match) throw new Error('FIND_NO_MATCH');
  if (refs.navigation !== navigation || tabRefs.get(session.tabId) !== refs) throw new Error('REF_STALE');
  if (locator) query.unique?.(locator);
  return refFor(refs, match);
}

export interface PageTree {
  url: string; title: string; frames: number; text: string; truncated: boolean; frameStats?: FrameStat[]; hint?: string;
  hasLargeCanvas?: boolean;
  diff?: boolean;
  unchanged?: boolean;
  unchangedLines?: number;
  savedChars?: number;
}

function indexLines(lines: string[]) {
  const positions = new Map<string, number[]>();
  for (const [i, line] of lines.entries()) {
    const hits = positions.get(line);
    if (hits) hits.push(i);
    else positions.set(line, [i]);
  }
  return (line: string, after: number) => {
    const hits = positions.get(line);
    if (!hits) return Infinity;
    let low = 0;
    let high = hits.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (hits[mid]! <= after) low = mid + 1;
      else high = mid;
    }
    return hits[low] ?? Infinity;
  };
}

const CONTROL_IDENTITY_RE = /^(\[e\d+\] [a-z][a-z-]*(?: "(?:\\.|[^"\\])*")?)(?=$| = | (?:checked|selected|expanded|disabled|required|focused)\b)/;

function controlIdentity(line: string): string | undefined {
  return CONTROL_IDENTITY_RE.exec(line)?.[1];
}

/** Aligns changed blocks at the nearest matching line in either direction. */
function diffLines(before: string[], after: string[]) {
  const lines: string[] = [];
  let unchangedLines = 0;
  let oldFrame = '';
  let newFrame = '';
  let shownFrame = '';
  let pendingFrame = '';
  let pendingDel: string[] = [];
  let pendingAdd: string[] = [];
  let oldIndex: ReturnType<typeof indexLines> | undefined;
  let newIndex: ReturnType<typeof indexLines> | undefined;
  const flushHunk = () => {
    if (!pendingDel.length && !pendingAdd.length) { pendingFrame = ''; return; }
    const addedIds = new Set<string>();
    for (const line of pendingAdd) {
      const id = controlIdentity(line);
      if (id) addedIds.add(id);
    }
    const dels = pendingDel.filter(line => {
      const id = controlIdentity(line);
      return !id || !addedIds.has(id);
    });
    if (dels.length || pendingAdd.length) {
      if (pendingFrame && pendingFrame !== shownFrame) {
        lines.push(pendingFrame);
        shownFrame = pendingFrame;
      }
      if (dels.length >= 4) lines.push(`- ... (${dels.length} lines removed)`);
      else for (const line of dels) lines.push(`- ${line}`);
      for (const line of pendingAdd) lines.push(`+ ${line}`);
    }
    pendingFrame = '';
    pendingDel = [];
    pendingAdd = [];
  };
  const queueLine = (kind: 'del' | 'add', line: string, frame: string) => {
    if (line.startsWith('--- frame ')) {
      flushHunk();
      shownFrame = line;
      (kind === 'del' ? pendingDel : pendingAdd).push(line);
      return;
    }
    const neededFrame = frame && frame !== shownFrame ? frame : '';
    if (neededFrame && pendingFrame && neededFrame !== pendingFrame) flushHunk();
    if (neededFrame) pendingFrame = neededFrame;
    (kind === 'del' ? pendingDel : pendingAdd).push(line);
  };
  for (let i = 0, j = 0; i < before.length || j < after.length;) {
    const old = before[i];
    const next = after[j];
    if (old?.startsWith('--- frame ')) oldFrame = old;
    if (next?.startsWith('--- frame ')) newFrame = next;
    if (old === next) {
      flushHunk();
      if (next === newFrame) shownFrame = '';
      unchangedLines++;
      i++;
      j++;
    } else {
      let remove = Infinity;
      let add = Infinity;
      if (old !== undefined && next !== undefined) {
        remove = (oldIndex ??= indexLines(before))(next, i) - i;
        add = (newIndex ??= indexLines(after))(old, j) - j;
      }
      if (old !== undefined && remove <= add) { queueLine('del', old, oldFrame); i++; }
      if (next !== undefined && (add < remove || remove === Infinity)) { queueLine('add', next, newFrame); j++; }
    }
  }
  flushHunk();
  return { lines, unchangedLines };
}

export function hasLargeCanvas(): boolean {
  const vw = innerWidth || document.documentElement.clientWidth || 1;
  const vh = innerHeight || document.documentElement.clientHeight || 1;
  for (const canvas of document.querySelectorAll('canvas')) {
    const { width, height } = canvas.getBoundingClientRect();
    if (width >= 200 && height >= 150 && (width * height) / (vw * vh) >= 0.35) return true;
  }
  return false;
}
export const LARGE_CANVAS_EXPRESSION = `(${hasLargeCanvas.toString()})()`;
const EMPTY_TREE = 'No text or controls in the accessibility tree';

function probe(target: TabSession['root'], expression: string) {
  return send<{ result?: AXValue }>(target, 'Runtime.evaluate', { expression, returnByValue: true }).catch((error: unknown) => {
    if (debuggerLost(error)) throw error;
    return undefined;
  });
}

export interface TreeOptions {
  maxChars?: number;
  debug?: boolean;
  diff?: boolean;
  interactiveOnly?: boolean;
  filter?: string;
  scope?: string;
}

/** Reads the tab and its frames as one compact text tree. */
export async function readPageTree(
  session: TabSession,
  maxCharsOrOptions: number | TreeOptions = 15_000,
  debugArg = false,
  diffArg = false,
): Promise<PageTree> {
  const opts: TreeOptions = typeof maxCharsOrOptions === 'object' && maxCharsOrOptions !== null
    ? maxCharsOrOptions
    : { maxChars: maxCharsOrOptions, debug: debugArg, diff: diffArg };
  const maxChars = opts.maxChars ?? 15_000;
  const debug = opts.debug === true;
  const diff = opts.diff === true;
  const { tabId } = session;
  const rawFilter = opts.filter?.trim() ?? '';
  const filter = normalizeName(rawFilter);
  const only = opts.interactiveOnly === true;
  const scope = opts.scope === undefined ? undefined : lookupRef(tabId, opts.scope);
  const view: TreeView = { only, filter, scope };
  const key = JSON.stringify([tabId, maxChars, debug, only, rawFilter, opts.scope]);
  const refs = await reserveRefs(tabId);
  const navigation = refs.navigation;
  const current = () => tabRefs.get(tabId) === refs && refs.navigation === navigation;
  const out: string[] = [];
  const seen = new Map<string, Set<number>>();
  const stats: FrameStat[] = [];
  const budget: Budget = { chars: maxChars, full: false, controls: 0 };
  let title = '';
  function visit(frame: FrameAX, mainId: string): boolean {
    if (!current()) throw new Error('REF_STALE');
    const { id, url, frameKey, nodes, error } = frame;
    const isMain = id === mainId;
    const before = out.length;
    const safeUrl = redactUrl(url);
    if (!isMain) out.push(`--- frame ${safeUrl}`);
    if (!budget.full && (nodes.length || scope)) {
      let seenNodes = seen.get(frameKey);
      if (!seenNodes) seen.set(frameKey, seenNodes = new Set());
      const wantTitle = isMain || !!scope;
      const frameTitle = renderFrame(refs, frame, out, seenNodes, budget, wantTitle, view);
      if (wantTitle) title = frameTitle;
    }
    const lines = out.length - before - Number(!isMain);
    if (!isMain && lines === 0) out.pop();
    stats.push({ url: safeUrl, nodes: nodes.length, lines, ...(error !== undefined ? { error } : {}) });
    return budget.full;
  }
  let url: string;
  let frames: number;
  if (scope) {
    const { frame, mainId } = await readScopedFrame(session, scope);
    if (!current()) throw new Error('REF_STALE');
    visit(frame, mainId);
    url = frame.url;
    frames = 1;
  } else {
    ({ url, frames } = await visitFrames(session, visit, { debug }));
  }
  const [fallback, canvas] = scope ? [] : await Promise.all([
    title ? undefined : probe(session.root, 'document.title'),
    budget.controls >= 5 ? undefined : probe(session.root, LARGE_CANVAS_EXPRESSION),
  ]);
  if (!current()) throw new Error('REF_STALE');
  if (typeof fallback?.result?.value === 'string') title = text(fallback.result, true);
  let textOut = out.join('\n');
  const truncated = budget.full;
  if (truncated && !filter) textOut = `${textOut}\n... (truncated: raise maxChars or use read on a ref)`;
  const tree: PageTree = { url: redactUrl(url), title, frames, text: textOut, truncated };
  const hasLargeCanvas = canvas?.result?.value === true;
  const frameError = stats.some(stat => stat.error !== undefined);
  // An empty tree says nothing on its own: explain what each frame returned.
  if (debug || !textOut || (hasLargeCanvas && frameError)) tree.frameStats = stats;
  if (hasLargeCanvas) {
    tree.hasLargeCanvas = true;
    const message = 'Large <canvas>; use screenshot.';
    const detail = frameError ? 'Some frames could not be read. See frameStats.'
      : !textOut ? `${EMPTY_TREE}.` : '';
    tree.hint = detail ? `${detail} ${message}` : message;
  } else if (!textOut) {
    tree.hint = frameError ? 'Some frames could not be read; see frameStats.'
      : filter ? 'No tree lines match the filter.'
      : `${EMPTY_TREE}: the page may still be loading, draw on a canvas or hide its content from assistive technology. Try again after a wait, or use read/extract_table.`;
  }
  if (diff) tree.diff = false;
  if (current()) {
    const diffable = !truncated && !frameError;
    const previous = baselines.get(key);
    baselines.delete(key);
    baselines.set(key, { tabId, url: tree.url, lines: out, diffable });
    if (baselines.size > 32) baselines.delete(baselines.keys().next().value!);
    if (diff && diffable && previous?.url === tree.url && previous.diffable) {
      const { lines, unchangedLines } = diffLines(previous.lines, out);
      const unchanged = lines.length === 0;
      tree.text = unchanged ? '(no changes since last read)' : lines.join('\n');
      Object.assign(tree, { diff: true, unchanged, unchangedLines, savedChars: Math.max(0, textOut.length - tree.text.length) });
    }
  }
  return tree;
}
