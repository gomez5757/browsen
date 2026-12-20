import { all, assign, callPage, ch, debuggerLost, DOM_DESC, E_NOMATCH, errStr as errText, fail, frameTree as readFrameTree, fromEntries, getTab, isArr, isNum, isStr, isolatedWorld, jStr, max, min, mp, pageCall, pageFunction, quiet, releaseGroup, releaseObject, res, RT_EVAL, RT_PROPS, send, st, type FrameTree, type TabSession } from './cdp-session.js';
import { pageScript } from './page-scripts.js';
import { INVISIBLE_TEXT, isSecretName, isSensitiveValue, mayBeSensitive, REDACTED, redactSensitiveText } from './redact-sensitive.js';
import { redactUrl } from './urls.js';

interface AXValue { value?: unknown }
interface AXNode {
  nodeId: string; parentId?: string; ignored?: boolean; role?: AXValue; name?: AXValue; value?: AXValue;
  properties?: { name: string; value?: AXValue }[]; childIds?: string[]; backendDOMNodeId?: number;
}
export interface ElementRef { frameKey: string; frameId?: string; loaderId?: string | undefined; backendNodeId: number }
export interface FrameStat { url: string; nodes: number; lines: number; error?: string }
export interface FindQuery { role?: string; name: string; exact?: boolean; nth?: number; within?: { link: string }; unique?: (find: FindQuery) => void }
export interface PageTree {
  url: string; title: string; frames: number; text: string; truncated: boolean; frameStats?: FrameStat[]; hint?: string;
  hasLargeCanvas?: boolean; diff?: boolean; unchanged?: boolean; unchangedLines?: number; savedChars?: number;
}
export interface TreeOptions { maxChars?: number; debug?: boolean; diff?: boolean; interactiveOnly?: boolean; filter?: string; scope?: string }

const obj = <T>(): Record<string, T> => Object.create(null);
// Bitmask: 1=INTERACTIVE, 2=VALUE, 4=FORM_INPUT, 8=CHOICE, 16=LANDMARK, 32=TABLE, 64=CELL, 128=NOT_TARGET, 256=IMG, 512=StaticText, 1024=InlineTextBox, 2048=heading, 4096=LabelText, 8192=RootWebArea
const R = obj<number>();
for (const [m, list] of [
  [1, 'button link listbox menuitemcheckbox tab'], [5, 'checkbox radio switch'], [7, 'textbox searchbox combobox spinbutton slider'],
  [9, 'option menuitem menuitemradio treeitem'], [16, 'navigation contentinfo complementary'], [32, 'table grid treegrid'],
  [64, 'cell columnheader rowheader'], [72, 'gridcell'], [128, 'generic none'], [256, 'image img'],
  [640, 'StaticText'], [1152, 'InlineTextBox'], [2048, 'heading'], [4224, 'LabelText'], [8320, 'RootWebArea'],
] as const) for (const r of list.split(' ')) R[r] = m;

const NATIVE_PICKER = /^(?:Date(?:Time)?|InputTime|ColorWell)$/;
const AX_STATES = 'checked selected expanded disabled required focused'.split(' ');
const AX_STATE_BIT = fromEntries(AX_STATES.map((s, i) => [s, 1 << i]));
const SEP_STATIC_RE = /^[\s·|/,•\-–—]*$/;
const AX_NOISE = new RegExp(`^ | $| {2}|[^\\S ]|${INVISIBLE_TEXT.source}`);
const AX_SPACING = /^ | $|  /;
const QUOTE_ESCAPE_RE = /["\\\x00-\x1f\ud800-\udfff]/;
const CONTROL_IDENTITY_RE = new RegExp(`^(\\[e\\d+\\] [a-z][a-z-]*(?: "(?:\\\\.|[^"\\\\])*")?)(?=$| = | (?:${AX_STATES.join('|')})\\b)`);
const MAX_REFS = 5000, COUNTER_KEY = 'browsenRefCounters', Q_AX = 'Accessibility.queryAXTree', FR_HDR = '--- frame ';
const ST = 'StaticText', TB = 'textbox', CB = 'combobox';

interface RefCounter { next: number; navigation: number }
interface TabRefs { n: number; r: number; v: number; m: Map<string, ElementRef>; k: Map<string, string> }
type TreeBaseline = [tabId: number, url: string, lines: string[], diffable: boolean];
interface FrameAX { id: string; url: string; k: string; loaderId?: string | undefined; n: AXNode[]; e?: string; s?: boolean }
interface TreeCache { u?: string; s: TabSession['navSeq']; f: Promise<FrameTree>; c: Map<string, FrameTree>; a: Map<string, AXNode[]> }
interface Budget { c: number; f: boolean; n: number }
type StackItem = string | AXNode | [AXNode];

const tabRefs = mp<number, TabRefs>(), baselines = mp<string, TreeBaseline>(), treeCache = new WeakMap<TabSession, TreeCache>();
let listening = false, counterQueue: Promise<unknown> = res();

const store = () => { const s = ch()?.storage?.session; return s && typeof s.get === 'function' && typeof s.set === 'function' ? s : undefined; };
const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const nodeKey = (fk: string, id: number, lid?: string) => `${fk}:${lid ?? ''}:${id}`;
const frameUrl = (f: FrameTree['frame']) => f.url + (f.urlFragment ?? '');

function updateCounters(update: (counters: Record<number, RefCounter>) => boolean): Promise<void> {
  const pending = counterQueue.then(async () => {
    const s = store();
    if (!s) return;
    const counters = ((await s.get<{ [COUNTER_KEY]?: Record<number, RefCounter> }>(COUNTER_KEY))[COUNTER_KEY]) ?? {};
    if (update(counters)) await s.set({ [COUNTER_KEY]: counters });
  });
  counterQueue = quiet(pending);
  return pending;
}

const forgetBaselines = (tabId: number) => {
  for (const [k, b] of baselines) if (b[0] === tabId) baselines.delete(k);
};

function refsFor(tabId: number): TabRefs {
  if (!listening) {
    listening = true;
    chrome.tabs.onRemoved.addListener(removed => { tabRefs.delete(removed); forgetBaselines(removed); });
    chrome.webNavigation?.onCommitted?.addListener(({ tabId: tid, frameId }) => {
      if (frameId !== 0) return;
      forgetBaselines(tid);
      const r = tabRefs.get(tid);
      if (r) { r.v++; r.m.clear(); r.k.clear(); }
      void quiet(updateCounters(cs => {
        const c = cs[tid] ??= { next: 1, navigation: 0 };
        c.navigation++;
        if (r) r.v = max(r.v, c.navigation);
        return true;
      }));
    });
  }
  let r = tabRefs.get(tabId);
  if (!r) tabRefs.set(tabId, r = { n: 1, r: 0, v: 0, m: mp(), k: mp() });
  return r;
}

async function reserveRefs(tabId: number): Promise<TabRefs> {
  const r = refsFor(tabId);
  if (store() && r.n + MAX_REFS - r.m.size > r.r) {
    let res = r.r;
    await updateCounters(cs => {
      if (!r.r && cs[tabId]) { r.n = cs[tabId].next; r.v = max(r.v, cs[tabId].navigation); }
      res = r.n + MAX_REFS - r.m.size;
      if (res <= r.r) return false;
      cs[tabId] = { next: res, navigation: r.v };
      return true;
    });
    r.r = max(r.r, res);
  }
  return r;
}

const registerRef = (r: TabRefs, el: ElementRef, key: string, ref: string) => (r.n++, r.m.set(ref, el), r.k.set(key, ref), ref);

function refFor(r: TabRefs, el: ElementRef): string {
  const key = nodeKey(el.frameKey, el.backendNodeId, el.loaderId), ex = r.k.get(key);
  if (ex) return ex;
  if (r.m.size >= MAX_REFS) fail('REF_LIMIT');
  return registerRef(r, el, key, `e${r.n}`);
}

export function stale(): never { fail('REF_STALE'); }
export const lookupRef = (tabId: number, ref: string): ElementRef => tabRefs.get(tabId)?.m.get(ref) ?? fail('REF_UNKNOWN');
export const listTabRefs = (tabId: number): ({ ref: string } & ElementRef)[] =>
  [...(tabRefs.get(tabId)?.m.entries() ?? [])].map(([ref, el]) => ({ ref, ...el }));

function text(v: AXValue | undefined, redact = false): string {
  const val = v?.value, raw = isNum(val) ? String(val) : val;
  if (!isStr(raw)) return '';
  if (redact && !AX_SPACING.test(raw) && !mayBeSensitive(raw)) return raw;
  const clean = AX_NOISE.test(raw) ? raw.replace(/[\t-\r]/g, ' ').replace(INVISIBLE_TEXT, '').replace(/\s{2,}|[^\S ]/g, ' ').trim() : raw;
  return redact ? redactSensitiveText(clean) : clean;
}

function roleOf(node: AXNode): string {
  const raw = node.role?.value;
  const role = isStr(raw) && (((R[raw] ?? 0) & 1537) || !/[^\x21-\x7e]/.test(raw)) ? raw : text(node.role);
  if ((R[role] ?? 0) & 1537) return role;
  if (NATIVE_PICKER.test(role)) return TB;
  const props = node.properties;
  if (!props?.length) return role;
  let ed: boolean | undefined, foc: boolean | undefined;
  for (const { name, value } of props) {
    if (name === 'editable') ed ??= Boolean(value?.value);
    if (name === 'focusable') foc ??= value?.value === true;
    if (ed === false || foc === false) break;
    if (ed && foc) return TB;
  }
  return role;
}

function quote(v: string, max = 120): string {
  const s = v.length > max ? `${v.slice(0, max)}...` : v;
  return QUOTE_ESCAPE_RE.test(s) ? jStr(s) : '"' + s + '"';
}

function describe(node: AXNode, role: string): string {
  const name = text(node.name, true);
  let line = name ? `${role} ${quote(name)}` : role;
  if ((R[role] ?? 0) & 2) {
    const raw = text(node.value);
    if (raw) {
      const secret = (name ? (isSecretName(name) || (name.includes(REDACTED) && isSecretName(text(node.name)))) : false)
        || (isSensitiveValue(raw) && !String(node.value?.value).includes('\n'));
      line += ` = ${quote(secret ? REDACTED : redactSensitiveText(raw), 80)}`;
    }
  }
  const props = node.properties;
  if (props?.length) {
    let seenMask = 0, onMask = 0;
    for (const p of props) {
      const bit = AX_STATE_BIT[p.name];
      if (bit && !(seenMask & bit)) {
        seenMask |= bit;
        const v = p.value?.value;
        if (v === true || (bit === 1 && v === 'true')) onMask |= bit;
      }
    }
    if (onMask) for (let i = 0; i < 6; i++) if (onMask & (1 << i)) line += ' ' + AX_STATES[i];
  }
  return line;
}

const quotePageLine = (clean: string) => /^\s*(?:\[|---|#|"|\()/.test(clean) ? jStr(clean) : clean;
export const pageLine = (v: string) => quotePageLine(v.replace(INVISIBLE_TEXT, ''));

function renderFrame(refs: TabRefs, { id: frameId, k: frameKey, loaderId, n: nodes }: FrameAX, out: string[], seen: Set<number>, budget: Budget, wantTitle: boolean, only: boolean, filter: string, scope: ElementRef | undefined): string {
  const compact = !filter && !scope, byId = obj<AXNode>(), roots: AXNode[] = [];
  let scopeRoot: AXNode | undefined;
  for (const node of nodes) {
    byId[node.nodeId] = node;
    if (!node.parentId) roots.push(node);
    if (scope && node.backendDOMNodeId === scope.backendNodeId && (!scopeRoot || scopeRoot.ignored)) scopeRoot = node;
  }
  // Only AX trees without parent IDs need a reverse index to distinguish roots.
  const childSet = roots.length === nodes.length && !nodes.some(n => n.parentId !== undefined)
    ? st(nodes.flatMap(n => n.childIds ?? [])) : undefined;
  const formMemo = obj<boolean>(), linkMemo = obj<boolean>(), sigMemo = obj<string>();
  const isSep = (n: AXNode) => !n.ignored && roleOf(n) === ST && SEP_STATIC_RE.test(text(n.name));
  const hasFormInput = (nid: string, act = st<string>()): boolean => {
    const hit = formMemo[nid];
    if (hit !== undefined) return hit;
    if (act.has(nid)) return false;
    act.add(nid);
    const cur = byId[nid];
    if (!cur) return false;
    let found = !cur.ignored && !!((R[roleOf(cur)] ?? 0) & 4);
    if (!found && cur.childIds) for (const cid of cur.childIds) if (hasFormInput(cid, act)) { found = true; break; }
    return formMemo[nid] = found;
  };
  const singleLink = (node: AXNode, depth = 0, seenL?: Set<string>): boolean => {
    if (!node.ignored) {
      const r = roleOf(node);
      if (r === 'link') return true;
      if ((R[r] ?? 0) & 2817) return false;
    }
    if (depth >= 4 || !node.childIds?.length || seenL?.has(node.nodeId)) return false;
    if (!depth && linkMemo[node.nodeId] !== undefined) return linkMemo[node.nodeId]!;
    let single: AXNode | undefined, many = false;
    for (const cid of node.childIds) {
      const chNode = byId[cid];
      if (!chNode || isSep(chNode)) continue;
      if (single) { many = true; break; }
      single = chNode;
    }
    let res = false;
    if (single && !many) {
      const ns = seenL ?? st<string>();
      ns.add(node.nodeId);
      res = singleLink(single, depth + 1, ns);
    }
    if (!depth) linkMemo[node.nodeId] = res;
    return res;
  };
  const blockSig = (node: AXNode): string => {
    if (!node.childIds?.length) return '';
    const hit = sigMemo[node.nodeId];
    if (hit !== undefined) return hit;
    if ((!node.ignored && ((R[roleOf(node)] ?? 0) & 16129)) || hasFormInput(node.nodeId)) return sigMemo[node.nodeId] = '';
    const toks: string[] = [], vis = st<string>();
    const walk = (cur: AXNode, d: number): boolean => {
      if (d > 5 || vis.size > 30 || vis.has(cur.nodeId)) return false;
      vis.add(cur.nodeId);
      if (!cur.ignored) {
        const r = roleOf(cur), f = R[r] ?? 0;
        if (f & 512) { if (!isSep(cur) && text(cur.name)) toks.push('T'); return true; }
        if (f & 5120) return true;
        if (f & 2048) { toks.push('H'); return true; }
        if (f & 256) { toks.push('I'); return true; }
        if (f & 1) { toks.push(r); return true; }
      }
      for (const cid of cur.childIds ?? []) { const chNode = byId[cid]; if (chNode && !walk(chNode, d + 1)) return false; }
      return true;
    };
    return sigMemo[node.nodeId] = walk(node, 0) && toks.length >= 2 ? toks.join('+') : '';
  };
  const walkSub = (root: AXNode, onChild: (c: AXNode) => boolean) => {
    const vis = st([root.nodeId]);
    const walk = (cur: AXNode) => {
      for (const cid of cur.childIds ?? []) {
        const c = byId[cid];
        if (!c || vis.has(cid)) continue;
        vis.add(cid);
        if (!onChild(c)) walk(c);
      }
    };
    walk(root);
  };
  const collapseContainer = (root: AXNode, role: string, isTbl: boolean): StackItem[] | undefined => {
    if (hasFormInput(root.nodeId)) return;
    const prefix: AXNode[] = [], items: AXNode[] = [];
    walkSub(root, c => {
      if (c.ignored) return false;
      const r = roleOf(c), f = R[r] ?? 0;
      if (!isTbl) return f & 1 ? (items.push(c), true) : false;
      if (r === 'row') return items.push(c), true;
      if ((f & 32) || r === 'caption') { if (!items.length) prefix.push(c); return true; }
      return false;
    });
    if (!isTbl) return items.length > 4 ? [items[0]!, `(+${items.length - 1} more in ${role})`] : undefined;
    return items.length > 5 ? [...prefix, items[0]!, items[1]!, `(+${items.length - 2} more rows)`] : undefined;
  };
  const collapseRuns = (items: (AXNode | string)[], keyOf: (n: AXNode) => string, label: string): (AXNode | string)[] => {
    let outItems: (AXNode | string)[] | undefined;
    for (let i = 0; i < items.length;) {
      const it = items[i]!, key = isStr(it) ? '' : keyOf(it);
      if (key) {
        let count = 1, j = i + 1, lastEnd = i + 1;
        while (j < items.length) {
          const nx = items[j]!;
          if (!isStr(nx) && isSep(nx)) { j++; continue; }
          if (!isStr(nx) && keyOf(nx) === key) { count++; lastEnd = ++j; continue; }
          break;
        }
        if (count >= 8) { outItems ??= items.slice(0, i); outItems.push(it, `(+${count - 1} ${label})`); i = lastEnd; continue; }
      }
      if (outItems) outItems.push(it);
      i++;
    }
    return outItems ?? items;
  };
  const renderTextRow = (rowNode: AXNode): boolean => {
    const cells: string[] = [], rowSeen: number[] = [], vis = st([rowNode.nodeId]);
    const walk = (cur: AXNode, d: number, parts?: string[]): boolean => {
      if (d > 6 || vis.size > 100) return false;
      for (const cid of cur.childIds ?? []) {
        const c = byId[cid];
        if (!c || vis.has(cid)) continue;
        vis.add(cid);
        if (!c.ignored) {
          const f = R[roleOf(c)] ?? 0;
          if (f & 2337) return false;
          if (c.backendDOMNodeId !== undefined) { if (seen.has(c.backendDOMNodeId)) continue; rowSeen.push(c.backendDOMNodeId); }
          if (!parts && (f & 64)) {
            const cp: string[] = [];
            if (!walk(c, d + 1, cp)) return false;
            const ct = cp.join(' ').trim() || text(c.name, true);
            if (ct) cells.push(ct);
            continue;
          }
          if (f & 512) { const t = text(c.name, true); if (t) (parts ?? cells).push(t); continue; }
          if (f & 1024) continue;
        }
        if (!walk(c, d + 1, parts)) return false;
      }
      return true;
    };
    if (!walk(rowNode, 0)) return false;
    for (const id of rowSeen) seen.add(id);
    if (cells.length) push(quotePageLine(cells.join(' | ').slice(0, 300)));
    return true;
  };

  let title = '';
  const stack: StackItem[] = [];
  for (let i = roots.length - 1; i >= 0; i--) {
    const node = roots[i]!;
    if (childSet?.has(node.nodeId)) continue;
    if (!scope) stack.push(node);
    if (wantTitle && node.role?.value === 'RootWebArea') title = text(node.name, true) || title;
  }
  if (scope) { if (!scopeRoot) stale(); stack.push(scopeRoot); }
  const push = (line: string) => {
    if (filter && !normalizeName(line).includes(filter)) return false;
    budget.c -= line.length + 1;
    if (budget.c < 0) { budget.f = true; return false; }
    out.push(line);
    return true;
  };
  const pushItems = (items: StackItem[], mute = false) => {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]!;
      stack.push(mute && !isStr(it) && !isArr(it) ? [it] : it);
    }
  };
  const keyPrefix = `${frameKey}:${loaderId ?? ''}:`;
  while (stack.length && !budget.f) {
    const item = stack.pop()!;
    if (isStr(item)) { push(item); continue; }
    const quiet = isArr(item), node = quiet ? item[0] : item, nodeId = node.backendDOMNodeId;
    let mute = quiet;
    if (!node.ignored) {
      if (nodeId !== undefined) { if (seen.has(nodeId)) continue; seen.add(nodeId); }
      const role = roleOf(node), f = R[role] ?? 0;
      if ((f & 1) && nodeId !== undefined) {
        const key = keyPrefix + nodeId, ex = refs.k.get(key);
        if (!ex && refs.m.size >= MAX_REFS) { budget.f = true; break; }
        const ref = ex ?? `e${refs.n}`;
        if (push(`[${ref}] ${describe(node, role)}`)) {
          if (!ex) registerRef(refs, { frameKey, frameId, loaderId, backendNodeId: nodeId }, key, ref);
          budget.n++;
        }
        if (budget.f || role === CB || NATIVE_PICKER.test(String(node.role?.value))) continue;
        mute = true;
      } else if (f & 2048) {
        const name = text(node.name, true);
        const lvl = Number(node.properties?.find(p => p.name === 'level')?.value?.value) || 2;
        if (name) push(`${'#'.repeat(min(lvl, 6))} ${name.slice(0, 200)}`);
        mute = true;
      } else if (f & 4096) mute = true;
      else if (f & 768) {
        const name = quiet || only ? '' : text(node.name, true);
        if (f & 512) {
          if (name) push(quotePageLine(name.length > 300 ? `${name.slice(0, 300)}… (+${name.length - 300} chars: browsen_read)` : name));
          continue;
        }
        if (name) push(`img ${quote(name, 80)}`);
      } else if (compact && (f & 48)) {
        const items = collapseContainer(node, role, !!(f & 32));
        if (items) { pushItems(items); continue; }
      } else if (!only && !quiet && role === 'row' && renderTextRow(node)) continue;
    }
    const cids = node.childIds;
    if (budget.f || !cids) continue;
    let items: (AXNode | string)[] = [];
    for (let i = 0; i < cids.length; i++) { const c = byId[cids[i]!]; if (c) items.push(c); }
    if (compact && items.length >= 8) {
      items = collapseRuns(collapseRuns(items, n => singleLink(n) ? 'L' : '', 'more links'), blockSig, 'similar items');
    }
    pushItems(items, mute);
  }
  return title;
}

function flatten(tree: FrameTree, list: FrameTree['frame'][] = []): FrameTree['frame'][] {
  list.push(tree.frame);
  for (const c of tree.childFrames ?? []) flatten(c, list);
  return list;
}

export const invalidateTreeCache = (session: TabSession) => { treeCache.delete(session); };

export function frameAt(tree: FrameTree, id?: string): FrameTree['frame'] | undefined {
  if (id === undefined || tree.frame.id === id) return tree.frame;
  for (const c of tree.childFrames ?? []) { const f = frameAt(c, id); if (f) return f; }
}

export const readFrameOrigin = async (target: TabSession['root'], frameId?: string) => frameAt(await readFrameTree(target), frameId)?.securityOrigin;

async function loadCache(session: TabSession): Promise<TreeCache> {
  let cached = treeCache.get(session);
  while (cached && cached.s === session.navSeq) {
    if (cached.u === undefined) return cached;
    const tab = await getTab(session.tabId), cur = treeCache.get(session);
    if (cur === cached) {
      if (cached.s === session.navSeq && (tab?.url === undefined || tab.url === cached.u)) return cached;
      break;
    }
    cached = cur;
  }
  const fresh: TreeCache = { s: session.navSeq, f: readFrameTree(session.root), c: mp(), a: mp() };
  treeCache.set(session, fresh);
  try { fresh.u = frameUrl((await fresh.f).frame); return fresh; } catch (e) {
    if (treeCache.get(session) === fresh) invalidateTreeCache(session);
    throw e;
  }
}

async function readAX(target: TabSession['root'], k: string, frame: FrameTree['frame'], cache?: TreeCache, within?: FindQuery['within']): Promise<FrameAX> {
  const key = `${target.sessionId ?? ''}:${frame.id}`;
  try {
    if (within) {
      const { result } = await send<{ result?: { objectId?: string } }>(target, RT_EVAL, {
        expression: pageCall(await pageScript(23), 23, within.link), contextId: await isolatedWorld(target, frame.id),
      });
      const oid = result?.objectId;
      if (!oid) return { ...frame, k, n: [] };
      try {
        const { nodes } = await send<{ nodes: AXNode[] }>(target, Q_AX, { objectId: oid });
        return { ...frame, k, n: nodes, s: true };
      } finally { await releaseObject(target, oid); }
    }
    let nodes = cache?.a.get(key);
    if (!nodes) {
      ({ nodes } = await send<{ nodes: AXNode[] }>(target, 'Accessibility.getFullAXTree', { frameId: frame.id }));
      cache?.a.set(key, nodes);
    }
    return { ...frame, k, n: nodes };
  } catch (e) { return { ...frame, k, n: [], e: errText(e) }; }
}

const FRAME_ROLE = /^(?:iframe(?:presentational)?|RootWebArea)$/i;
const NOISE_FRAME = /^https?:\/\/(?:googleads\.g\.doubleclick\.net\/pagead\/ads(?:[?#]|$)|tpc\.googlesyndication\.com\/safeframe\/|www\.googletagmanager\.com\/ns\.html(?:[?#]|$)|connect\.facebook\.net\/[^/?#]+\/sdk\.html(?:[?#]|$))/i;
const backgroundFrame = (url: string) => url === 'about:blank' || NOISE_FRAME.test(url);

function noFrameOwners({ n, e }: FrameAX): boolean {
  const root = n.find(v => !v.ignored && !v.parentId && v.role?.value === 'RootWebArea' && v.childIds);
  if (e || !root) return false;
  const ids = new Map(n.map(v => [v.nodeId, v])), seen = st<string>(), stack = [root];
  while (stack.length) {
    const v = stack.pop()!;
    if (seen.has(v.nodeId)) continue;
    seen.add(v.nodeId);
    if ((v !== root && FRAME_ROLE.test(String(v.role?.value))) || (v.parentId && !ids.has(v.parentId))) return false;
    for (const id of v.childIds ?? []) {
      const child = ids.get(id);
      if (!child) return false;
      stack.push(child);
    }
  }
  return seen.size === n.length;
}

async function visitFrames(session: TabSession, visit: (frame: FrameAX, mainId: string) => boolean | void, debug = false, useCache = false, within?: FindQuery['within'], trimNoise = false) {
  const { root, children } = session, cache = useCache ? await loadCache(session) : undefined;
  const tree = await (cache?.f ?? readFrameTree(root)), main = tree.frame, url = frameUrl(main);
  const ax = await readAX(root, '', main, cache, within), stop = visit(ax, main.id) === true;
  if (!tree.childFrames?.length && !children.size) return { url, frames: 1 };
  const roots = flatten(tree), targets = [...children.values()], ids = st(roots.map(f => f.id));
  for (const c of targets) ids.add(c.targetId);
  if (stop && !debug) return { url, frames: ids.size };

  // Only omit known background documents when a complete parent AX tree has no
  // frame owner. Search and debug still inspect every frame, including these.
  const candidates = trimNoise && !debug ? tree.childFrames?.filter(f => backgroundFrame(f.frame.url)) ?? [] : [];
  const omitted = st(candidates.length && noFrameOwners(ax) ? candidates.map(f => f.frame.id) : []);
  const jobs: (() => Promise<FrameAX>)[] = [];
  for (const f of roots.slice(1)) if (!children.has(f.id) && !omitted.has(f.id)) jobs.push(() => readAX(root, '', f, cache, within));
  const fetched = await all(targets.filter(c => !omitted.has(c.targetId)).map(async c => {
    const k = c.targetId;
    try {
      const t = session.target(k);
      let ct = cache?.c.get(c.sessionId);
      if (!ct) { ct = await readFrameTree(t); cache?.c.set(c.sessionId, ct); }
      return [k, t, ct] as const;
    } catch (e) { return [k, c.url, errText(e)] as const; }
  }));
  for (const ent of fetched) {
    if (isStr(ent[1])) {
      const fr: FrameAX = { id: ent[0], url: ent[1], k: ent[0], n: [], e: ent[2] as string };
      jobs.push(async () => fr);
    } else {
      for (const f of flatten(ent[2] as FrameTree)) {
        if (children.has(f.id) && f.id !== ent[0]) continue;
        ids.add(f.id);
        jobs.push(() => readAX(ent[1] as TabSession['root'], ent[0], f, cache, within));
      }
    }
  }
  for (let i = 0; i < jobs.length; i += 4) {
    for (const f of await all(jobs.slice(i, i + 4).map(j => j()))) if (visit(f, main.id) === true && !debug) return { url, frames: ids.size };
  }
  return { url, frames: ids.size };
}

const LATIN1_FOLD = Array.from({ length: 256 }, (_, i) => fold(String.fromCharCode(i)));

export function normalizeName(name: string): string {
  const len = name.length;
  if (!len) return '';
  let out = '', space = false;
  for (let i = 0; i < len; i++) {
    const c = name.charCodeAt(i);
    if (c > 255) return fold(name.replace(/\s+/g, ' ').trim());
    if (c === 32 || c === 160 || (c >= 9 && c <= 13)) { if (out.length) space = true; }
    else { if (space) { out += ' '; space = false; } out += LATIN1_FOLD[c]!; }
  }
  return out;
}

export async function popupOptions(target: TabSession['root'], objectId: string) {
  const { nodes } = await send<{ nodes: AXNode[] }>(target, Q_AX, { objectId });
  return nodes.flatMap(n => {
    const backendNodeId = n.backendDOMNodeId;
    if (n.ignored || backendNodeId === undefined || !((R[roleOf(n)] ?? 0) & 8)) return [];
    const name = text(n.name, true);
    return name ? [{ backendNodeId, name }] : [];
  });
}

export async function findElement(session: TabSession, query: FindQuery, useCache = false): Promise<string> {
  const refs = await reserveRefs(session.tabId), nav = refs.v, wanted = normalizeName(query.name), nth = query.nth ?? 0;
  const tiers: ElementRef[][] = [[], []], seen = st<string>(), loose: ElementRef[] = [];
  let locator: FindQuery | undefined;
  await visitFrames(session, ({ id: frameId, k: frameKey, loaderId, n: nodes, s: scoped }) => {
    let byId: Record<string, AXNode> | undefined;
    for (const node of nodes) {
      const nodeId = node.backendDOMNodeId;
      if (node.ignored || nodeId === undefined) continue;
      const role = roleOf(node), f = R[role] ?? 0;
      const bare = !!(f & 512) && !query.role && !query.unique && !loose[nth];
      if (!bare && (query.role !== undefined ? role !== query.role : !!(f & 128))) continue;
      if (wanted && node.name?.value === undefined) continue;
      const rawName = text(node.name, true), name = normalizeName(rawName);
      if (!(query.exact ? name === wanted : name.includes(wanted))) continue;
      if (bare) {
        if (!byId) { byId = obj<AXNode>(); for (const n of nodes) byId[n.nodeId] = n; }
        const bid = node.parentId ? byId[node.parentId]?.backendDOMNodeId : undefined;
        if (bid !== undefined) loose.push({ frameKey, frameId, loaderId, backendNodeId: bid });
        continue;
      }
      const key = nodeKey(frameKey, nodeId);
      if (seen.has(key)) continue;
      seen.add(key);
      if (query.unique) {
        if (seen.size > 1) return true;
        locator = { role, name: rawName, exact: true, ...(query.within && { within: query.within }) };
      }
      tiers[query.role !== undefined || (f & 1) ? 0 : 1]!.push({ frameKey, frameId, loaderId, backendNodeId: nodeId });
      if (!query.unique && tiers[0]!.length > nth) return true;
    }
    if (scoped) return true;
  }, false, useCache, query.within);
  if (query.unique && seen.size > 1) fail('FIND_AMBIGUOUS');
  const match = (tiers[0]!.length ? tiers[0]! : tiers[1]!.length ? tiers[1]! : loose)[nth];
  if (!match) fail(E_NOMATCH);
  if (refs.v !== nav || tabRefs.get(session.tabId) !== refs) stale();
  if (locator) query.unique?.(locator);
  return refFor(refs, match);
}

function indexLines(lines: string[]) {
  const pos = mp<string, number[]>();
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!, h = pos.get(l);
    if (h) h.push(i); else pos.set(l, [i]);
  }
  return (line: string, after: number) => {
    const h = pos.get(line);
    if (!h) return Infinity;
    let lo = 0, hi = h.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (h[mid]! <= after) lo = mid + 1; else hi = mid; }
    return h[lo] ?? Infinity;
  };
}

function diffLines(before: string[], after: string[]): [string[], number] {
  const lines: string[] = [];
  let unchanged = 0, oldF = '', newF = '', shownF = '', pendF = '', pDel: string[] = [], pAdd: string[] = [];
  let oldIdx: ReturnType<typeof indexLines> | undefined, newIdx: ReturnType<typeof indexLines> | undefined;
  const ctrlId = (l: string) => CONTROL_IDENTITY_RE.exec(l)?.[1];
  const flush = () => {
    if (!pDel.length && !pAdd.length) { pendF = ''; return; }
    const added = st<string>();
    for (const l of pAdd) { const id = ctrlId(l); if (id) added.add(id); }
    const dels = pDel.filter(l => { const id = ctrlId(l); return !id || !added.has(id); });
    if (dels.length || pAdd.length) {
      if (pendF && pendF !== shownF) { lines.push(pendF); shownF = pendF; }
      if (dels.length >= 4) lines.push(`- ... (${dels.length} lines removed)`);
      else for (const l of dels) lines.push('- ' + l);
      for (const l of pAdd) lines.push('+ ' + l);
    }
    pendF = ''; pDel = []; pAdd = [];
  };
  const queue = (del: boolean, line: string, frame: string) => {
    const dst = del ? pDel : pAdd;
    if (line.startsWith(FR_HDR)) { flush(); shownF = line; dst.push(line); return; }
    const need = frame && frame !== shownF ? frame : '';
    if (need && pendF && need !== pendF) flush();
    if (need) pendF = need;
    dst.push(line);
  };
  for (let i = 0, j = 0; i < before.length || j < after.length;) {
    const old = before[i], next = after[j];
    if (old?.startsWith(FR_HDR)) oldF = old;
    if (next?.startsWith(FR_HDR)) newF = next;
    if (old === next) { flush(); if (next === newF) shownF = ''; unchanged++; i++; j++; }
    else {
      let rm = Infinity, ad = Infinity;
      if (old !== undefined && next !== undefined) { rm = (oldIdx ??= indexLines(before))(next, i) - i; ad = (newIdx ??= indexLines(after))(old, j) - j; }
      if (old !== undefined && rm <= ad) { queue(true, old, oldF); i++; }
      if (next !== undefined && (ad < rm || rm === Infinity)) { queue(false, next, newF); j++; }
    }
  }
  flush();
  return [lines, unchanged];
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
const FRAME_ERR = 'Some frames could not be read; see frameStats.';

async function hiddenFiles(target: TabSession['root'], refs: TabRefs, { id, k: frameKey, loaderId }: FrameAX, limit: number): Promise<string[]> {
  const objectGroup = 'browsen-files-' + id;
  let found: string | undefined;
  try {
    const { result } = await send<{ result?: { objectId?: string } }>(target, RT_EVAL, {
      expression: pageCall(pageFunction(await pageScript(22), '22'), limit), contextId: await isolatedWorld(target, id), objectGroup,
    });
    if (!(found = result?.objectId)) return [];
    const [{ result: items }, { result: names }] = await all([
      send<{ result: { name: string; value?: { objectId?: string } }[] }>(target, RT_PROPS, { objectId: found, ownProperties: true }),
      callPage<string[]>(target, { objectId: found }, await pageScript(25), [{ value: 25 }]),
    ]);
    return await all(items.filter(({ name, value }) => /^\d+$/.test(name) && value?.objectId).map(async ({ name, value }) => {
      const { node } = await send<{ node: { backendNodeId: number } }>(target, DOM_DESC, { objectId: value!.objectId });
      const label = text({ value: names?.value?.[+name] }, true);
      return `[${refFor(refs, { frameKey, frameId: id, loaderId, backendNodeId: node.backendNodeId })}] file input (hidden)${label ? ' ' + quote(label) : ''}`;
    }));
  } catch (e) { if (debuggerLost(e)) throw e; return []; }
  finally { if (found) await releaseGroup(target, objectGroup); }
}

const probe = (target: TabSession['root'], expression: string) =>
  send<{ result?: AXValue }>(target, RT_EVAL, { expression, returnByValue: true }).catch((e: unknown) => { if (debuggerLost(e)) throw e; });

export async function readPageTree(
  session: TabSession, maxCharsOrOptions: number | TreeOptions = 15_000, debugArg = false, diffArg = false,
): Promise<PageTree> {
  const opts: TreeOptions = typeof maxCharsOrOptions === 'object' && maxCharsOrOptions !== null
    ? maxCharsOrOptions : { maxChars: maxCharsOrOptions, debug: debugArg, diff: diffArg };
  const maxChars = opts.maxChars ?? 15_000, debug = opts.debug === true, diff = opts.diff === true;
  const { tabId } = session, rawFilter = opts.filter?.trim() ?? '', filter = normalizeName(rawFilter), only = opts.interactiveOnly === true;
  const scope = opts.scope === undefined ? undefined : lookupRef(tabId, opts.scope);
  const key = jStr([tabId, maxChars, debug, only, rawFilter, opts.scope]);
  const refs = await reserveRefs(tabId), nav = refs.v;
  const current = () => tabRefs.get(tabId) === refs && refs.v === nav;
  const out: string[] = [], seen = mp<string, Set<number>>(), stats: FrameStat[] = [], budget: Budget = { c: maxChars, f: false, n: 0 };
  let title = '';
  const ends: [FrameAX, number, string | undefined][] = [];
  const visit = (frame: FrameAX, mainId: string): boolean => {
    if (!current()) stale();
    const { id, url, k: fk, n: nodes, e: error } = frame, isMain = id === mainId, before = out.length, safeUrl = redactUrl(url);
    if (!isMain) out.push(FR_HDR + safeUrl);
    if (!budget.f && (nodes.length || scope)) {
      let s = seen.get(fk);
      if (!s) seen.set(fk, s = st());
      const wantTitle = isMain || !!scope, ft = renderFrame(refs, frame, out, s, budget, wantTitle, only, filter, scope);
      if (wantTitle) title = ft;
    }
    const lines = out.length - before - Number(!isMain);
    if (!isMain && !lines) out.pop();
    ends.push([frame, out.length, isMain || lines ? undefined : FR_HDR + safeUrl]);
    stats.push({ url: safeUrl, nodes: nodes.length, lines, ...(error !== undefined && { error }) });
    return budget.f;
  };
  let url: string, frames: number;
  if (scope) {
    let target: TabSession['root'], ft: FrameTree;
    try { target = scope.frameKey ? session.target(scope.frameKey) : session.root; ft = await readFrameTree(target); } catch { stale(); }
    const fr = frameAt(ft, scope.frameId);
    if (!fr || (scope.loaderId && fr.loaderId && scope.loaderId !== fr.loaderId)) stale();
    const ax = await readAX(target, scope.frameKey, fr);
    visit(ax, scope.frameKey ? '' : ft.frame.id);
    url = ax.url; frames = 1;
  } else ({ url, frames } = await visitFrames(session, visit, debug, false, undefined, true));

  const [fallback, canvas] = scope ? [] : await all([
    title ? undefined : probe(session.root, 'document.title'),
    budget.n >= 5 ? undefined : probe(session.root, LARGE_CANVAS_EXPRESSION),
  ]);
  if (!scope && !budget.f && typeof maxCharsOrOptions === 'object') {
    const found = await all(ends.slice(0, 10).map(async ([f]) => {
      if (f.e !== undefined) return [];
      const ls = await hiddenFiles(f.k ? session.target(f.k) : session.root, refs, f, filter ? 50 : 11);
      return filter ? ls.filter(l => normalizeName(l).includes(filter)) : ls.length > 10 ? [...ls.slice(0, 10), '... more hidden file inputs: use filter with their label'] : ls;
    }));
    for (let i = found.length; i--;) {
      const [, at, hdr] = ends[i]!;
      if (found[i]!.length) out.splice(at, 0, ...(hdr ? [hdr] : []), ...found[i]!);
    }
  }
  if (!current()) stale();
  if (isStr(fallback?.result?.value)) title = text(fallback.result, true);
  let textOut = out.join('\n');
  const truncated = budget.f, hasLargeCanvas = canvas?.result?.value === true, frameError = stats.some(s => s.error !== undefined);
  if (truncated && !filter) textOut += '\n... (truncated: raise maxChars or use read on a ref)';
  const tree: PageTree = { url: redactUrl(url), title, frames, text: textOut, truncated };
  if (debug || !textOut || (hasLargeCanvas && frameError)) tree.frameStats = stats;
  if (hasLargeCanvas) {
    tree.hasLargeCanvas = true;
    const msg = 'Large <canvas>: content not in tree. Use browsen_screenshot with maskSensitive:false, then act with at{x,y}.';
    const detail = frameError ? FRAME_ERR : !textOut ? EMPTY_TREE + '.' : '';
    tree.hint = detail ? `${detail} ${msg}` : msg;
  } else if (!textOut) {
    tree.hint = frameError ? FRAME_ERR : filter ? 'No tree lines match the filter.'
      : `${EMPTY_TREE}: page may be loading, canvas-based or hidden from AT. Retry after wait, or use read/extract_table.`;
  }
  if (diff) tree.diff = false;
  if (current()) {
    const diffable = !truncated && !frameError, prev = baselines.get(key);
    baselines.delete(key); baselines.set(key, [tabId, tree.url, out, diffable]);
    if (baselines.size > 32) baselines.delete(baselines.keys().next().value!);
    if (diff && diffable && prev?.[1] === tree.url && prev[3]) {
      const [lines, unchangedLines] = diffLines(prev[2], out), unchanged = !lines.length;
      tree.text = unchanged ? '(no changes since last read)' : lines.join('\n');
      assign(tree, { diff: true, unchanged, unchangedLines, savedChars: max(0, textOut.length - tree.text.length) });
    }
  }
  return tree;
}
