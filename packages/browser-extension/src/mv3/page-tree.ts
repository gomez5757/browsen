import { BLANK, DOM_DOC, E_STALE, evaluate, fold, normSp, all, assign, callPage, ch, debuggerLost, DOM_DESC, E_NOMATCH, errStr as errText, fail, frameTree as readFrameTree, getTab, isArr, isNum, isStr, isolatedWorld, jStr, max, min, mp, pageCall, pageFunction, qs, quiet, releaseGroup, releaseObject, res, RT_EVAL, RT_PROPS, send, st, type FrameTree, type TabSession } from './cdp-session.js';
import { pageScript } from './page-scripts.js';
import { INVISIBLE_TEXT, isSecretName, isSensitiveValue, mayBeSensitive, REDACTED, redactSensitiveText } from './redact-sensitive.js';
import { getSwRules } from './sw-rules.js';
import { redactUrl } from './urls.js';

interface AXValue { value?: unknown }
interface AXNode {
  nodeId: string; parentId?: string; ignored?: boolean; role?: AXValue; name?: AXValue; value?: AXValue;
  properties?: { name: string; value?: AXValue }[]; childIds?: string[]; backendDOMNodeId?: number;
}
export interface ElementRef { fk: string; frameId?: string; loaderId?: string | undefined; backendNodeId: number }
export interface FrameStat { url: string; nodes: number; lines: number; error?: string }
export interface FindQuery { role?: string; name: string; exact?: boolean; nth?: number; within?: { link: string }; field?: boolean; unique?: (find: FindQuery) => void }
export interface PageTree {
  url: string; title: string; frames: number; text: string; truncated: boolean; frameStats?: FrameStat[]; hint?: string;
  __whole?: string; hasLargeCanvas?: boolean; diff?: boolean; unchanged?: boolean; unchangedLines?: number; savedChars?: number;
}
export interface TreeOptions { maxChars?: number; debug?: boolean; diff?: boolean; interactiveOnly?: boolean; filter?: string; scope?: string }

const obj = <T>(): Record<string, T> => Object.create(null);
const AX_STATES = 'checked selected expanded disabled required focused'.split(' ');
const rf = (r: string) => getSwRules().roles[r] ?? 0, rv = (n: AXNode) => n.role?.value, nf = (n: AXNode) => rf(roleOf(n));
const prop = (n: AXNode, k: string) => n.properties?.find(p => p.name === k)?.value?.value;
const txt = (n: AXNode) => text(n.name, true);
const SEP_STATIC_RE = /^[\s·|/,•\-–—]*$/;
const AX_NOISE = new RegExp(`^ | $| {2}|[^\\S ]|${INVISIBLE_TEXT.source}`);
const CONTROL_IDENTITY_RE = new RegExp(`^(\\[e\\d+\\] [a-z][a-z-]*(?: "(?:\\\\.|[^"\\\\])*")?)(?=$| = | (?:${AX_STATES.join('|')})\\b)`);
const MAX_REFS = 5000, COUNTER_KEY = 'browsenRefCounters', AX = 'Accessibility.', Q_AX = AX + 'queryAXTree', FR_HDR = '--- frame ';
const ST = 'StaticText', TB = 'textbox', CB = 'combobox', RWA = 'RootWebArea', NO_CHANGES = '(no changes since last read)';
const LATIN1_FOLD = Array.from({ length: 256 }, (_, i) => i === 173 ? '' : fold(String.fromCharCode(i)));

interface RefCounter { next: number; navigation: number }
interface TabRefs { n: number; r: number; v: number; m: Map<string, ElementRef>; k: Map<string, string> }
interface DiffMeta { navs: number | undefined; rawUrl: string; title: string; textLen: number; probe: string }
type TreeBaseline = [tabId: number, url: string, lines: string[], diffable: boolean, meta?: DiffMeta | undefined];
const observations = new WeakMap<ElementRef, string>();
const epoch = (s: TabSession, k: string) => `${s.navs ?? 0}:${(k ? s.children.get(k) : s.root)?.sessionId ?? ''}:${refsFor(s.tabId).v}`;
const signature = (v: string, n: AXNode, line = describe(n, roleOf(n))) => v + '\0' + line + '\0' + n.name?.value;
interface FrameAX { id: string; url: string; k: string; loaderId?: string | undefined; n: AXNode[]; e?: string; s?: boolean; b?: boolean }
interface TreeCache { u?: string; s: TabSession['navs']; f: Promise<FrameTree>; c: Map<string, FrameTree>; a: Map<string, AXNode[]> }
interface Budget { c: number; f: boolean; n: number; w: string }
type StackItem = string | AXNode | [AXNode];

const tabRefs = mp<number, TabRefs>(), baselines = mp<string, TreeBaseline>(), treeCache = new WeakMap<TabSession, TreeCache>(), axEnabled = st<string>();
let listening = false, counterQueue: Promise<unknown> = res();

const store = () => { const s = ch()?.storage?.session; return s && typeof s.get === 'function' && typeof s.set === 'function' ? s : undefined; };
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
const forgetAx = (tabId: number) => {
  const p = tabId + ':';
  for (const k of axEnabled) if (k.startsWith(p)) axEnabled.delete(k);
};

function refsFor(tabId: number): TabRefs {
  if (!listening) {
    listening = true;
    chrome.tabs.onRemoved.addListener(removed => {
      tabRefs.delete(removed);
      forgetBaselines(removed);
      forgetAx(removed);
      void quiet(updateCounters(cs => { if (!(removed in cs)) return false; delete cs[removed]; return true; }));
    });
    ch()?.debugger?.onDetach?.addListener?.(({ tabId: tid = -1 }) => { forgetAx(tid); });
    const navigate = ({ tabId: tid, frameId }: { tabId: number; frameId: number }) => {
      if (frameId) return;
      forgetBaselines(tid);
      const r = tabRefs.get(tid);
      if (!r) return;
      r.v++; r.m.clear(); r.k.clear();
      void quiet(updateCounters(cs => {
        if (!(tid in cs)) return false;
        const c = cs[tid]!;
        c.navigation++;
        r.v = max(r.v, c.navigation);
        return true;
      }));
    };
    const wn = chrome.webNavigation;
    wn?.onHistoryStateUpdated?.addListener(navigate);
    wn?.onCommitted?.addListener(navigate);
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
  const key = nodeKey(el.fk, el.backendNodeId, el.loaderId), ex = r.k.get(key);
  if (ex) return ex;
  if (r.m.size >= MAX_REFS) fail('REF_LIMIT');
  return registerRef(r, el, key, `e${r.n}`);
}

export function stale(): never { fail('REF_STALE'); }
export function lookupRef(tabId: number, ref: string, scoped = false): ElementRef {
  const r = tabRefs.get(tabId);
  return r?.m.get(ref) ?? fail(scoped && r?.v && +ref.slice(1) < r.n ? E_STALE : 'REF_UNKNOWN');
}
export const listTabRefs = (tabId: number): ({ ref: string } & ElementRef)[] =>
  [...(tabRefs.get(tabId)?.m ?? [])].map(([ref, el]) => ({ ref, ...el }));

function text(v: AXValue | undefined, redact = false): string {
  const val = v?.value, raw = isNum(val) ? String(val) : val;
  if (!isStr(raw)) return '';
  if (redact && raw.charCodeAt(0) !== 32 && raw.charCodeAt(raw.length - 1) !== 32 && !raw.includes('  ') && !mayBeSensitive(raw)) return raw;
  const clean = AX_NOISE.test(raw) ? raw.replace(/[\t-\r]/g, ' ').replace(INVISIBLE_TEXT, '').replace(/\s{2,}|[^\S ]/g, ' ').trim() : raw;
  return redact ? redactSensitiveText(clean) : clean;
}

function roleOf(node: AXNode): string {
  const raw = rv(node);
  if (isStr(raw) && (rf(raw) & 1537)) return raw;
  const role = isStr(raw) && !/[^\x21-\x7e]/.test(raw) ? raw : text(node.role);
  if (rf(role) & 1537) return role;
  if (getSwRules().nativePicker.test(role)) return TB;
  return prop(node, 'editable') && prop(node, 'focusable') === true ? TB : role;
}

function quote(v: string, max = 80): string {
  // The prices of a card that is one long link come last, the old one maybe before the current one.
  const s = v.length > max ? `${v.slice(0, max)}...${v.indexOf('€', max) >= 0 ? [...st(v.slice(max, 500).match(/ [\d.,]+ ?€/g) ?? [])].join('') : ''}` : v;
  return qs(s);
}

function describe(node: AXNode, role: string): string {
  const name = txt(node);
  let line = name ? `${role} ${quote(name)}` : role;
  if (rf(role) & 2) {
    const raw = text(node.value);
    if (raw) {
      const secret = (!!name && (isSecretName(name) || (name.includes(REDACTED) && isSecretName(text(node.name)))))
        || (isSensitiveValue(raw) && !String(node.value?.value).includes('\n'));
      line += ` = ${quote(secret ? REDACTED : redactSensitiveText(raw))}`;
    }
  }
  let seenMask = 0, onMask = 0;
  for (const p of node.properties ?? []) {
    const i = AX_STATES.indexOf(p.name), bit = 1 << i;
    if (i >= 0 && !(seenMask & bit)) {
      seenMask |= bit;
      const v = p.value?.value;
      if (v === true || (!i && v === 'true')) onMask |= bit;
    }
  }
  for (let i = 0; onMask >> i; i++) if (onMask & (1 << i)) line += ' ' + AX_STATES[i];
  return line;
}

const quotePageLine = (clean: string) => /^\s*(?:\[|---|#|"|\()/.test(clean) ? jStr(clean) : clean;
export const pageLine = (v: string) => quotePageLine(v.replace(INVISIBLE_TEXT, ''));

function renderFrame(version: string, refs: TabRefs, { id: frameId, k: fk, loaderId, n: nodes }: FrameAX, out: string[], seen: Set<number>, budget: Budget, wantTitle: boolean, only: boolean, filter: string, scope: ElementRef | undefined): string {
  const compact = !filter && !scope, byId = mp<string, AXNode>(), by = (id?: string) => byId.get(id!), roots: AXNode[] = [];
  let scopeRoot: AXNode | undefined, hasRow = false, hasParent = false;
  const linked = nodes.some(n => n.childIds?.length);
  const floats: AXNode[] = [];
  for (const node of nodes) {
    if (linked) byId.set(node.nodeId, node);
    if (!node.parentId) roots.push(node);
    if (node.parentId !== undefined) hasParent = true;
    if (!hasRow && !node.ignored && rv(node) === 'row') hasRow = true;
    if (scope && node.backendDOMNodeId === scope.backendNodeId && (!scopeRoot || scopeRoot.ignored)) scopeRoot = node;
    const v = node.value?.value;
    if (isNum(v) && (v % 1)) floats.push(node);
  }
  // Chrome gives 1234.56 as 1234.56005859375, which then looks like a phone. The text inside the field is exact.
  for (const { value, childIds } of floats) {
    let c = by(childIds?.[0]);
    while (c && rv(c) !== ST) c = by(c.childIds?.[0]);
    value!.value = c?.name?.value ?? +(value!.value as number).toPrecision(7);
  }
  // Only AX trees without parent IDs need a reverse index to distinguish roots.
  const childSet = st<string>();
  if (linked && roots.length === nodes.length && !hasParent)
    for (const n of nodes) if (n.childIds) for (const id of n.childIds) childSet.add(id);
  const formMemo = obj<boolean>(), linkMemo = obj<boolean>(), sigMemo = obj<string>();
  const isSep = (n: AXNode) => {
    if (n.ignored || roleOf(n) !== ST) return false;
    const raw = n.name?.value;
    return isStr(raw) && raw.length <= 16 && SEP_STATIC_RE.test(text(n.name));
  };
  const hasFormInput = (nid: string, act?: Set<string>): boolean => {
    const hit = formMemo[nid];
    if (hit !== undefined) return hit;
    if (act?.has(nid)) return false;
    const cur = by(nid), cids = cur?.childIds;
    if (!cur) return false;
    if (!cur.ignored && (nf(cur) & 4)) return formMemo[nid] = true;
    if (!cids?.length) return formMemo[nid] = false;
    (act ??= st()).add(nid);
    return formMemo[nid] = cids.some(cid => hasFormInput(cid, act));
  };
  const singleLink = (node: AXNode, depth = 0, seenL?: Set<string>): boolean => {
    if (!node.ignored) {
      const r = roleOf(node);
      if (r === 'link') return true;
      if (rf(r) & 2817) return false;
    }
    if (depth >= 4 || !node.childIds?.length || seenL?.has(node.nodeId)) return false;
    if (!depth && linkMemo[node.nodeId] !== undefined) return linkMemo[node.nodeId]!;
    let single: AXNode | undefined;
    for (const cid of node.childIds) {
      const c = by(cid);
      if (!c || isSep(c)) continue;
      if (single) return depth ? false : (linkMemo[node.nodeId] = false);
      single = c;
    }
    const res = single ? singleLink(single, depth + 1, (seenL ??= st()).add(node.nodeId)) : false;
    return depth ? res : (linkMemo[node.nodeId] = res);
  };
  const blockSig = (node: AXNode): string => {
    if (!node.childIds?.length) return '';
    const hit = sigMemo[node.nodeId];
    if (hit !== undefined) return hit;
    if ((!node.ignored && (nf(node) & 16129)) || hasFormInput(node.nodeId)) return sigMemo[node.nodeId] = '';
    const toks: string[] = [], vis = st<string>();
    const walk = (cur: AXNode, d: number): boolean => {
      if (d > 5 || vis.size > 30 || vis.has(cur.nodeId)) return false;
      vis.add(cur.nodeId);
      if (!cur.ignored) {
        const r = roleOf(cur), f = rf(r);
        const t = f & 512 ? (!isSep(cur) && text(cur.name) ? 'T' : '') : f & 5120 ? '' : f & 2048 ? 'H' : f & 256 ? 'I' : f & 1 ? r : '';
        if (t) toks.push(t);
        if (f & 7937) return true;
      }
      return (cur.childIds ?? []).every(cid => { const chNode = by(cid); return !chNode || walk(chNode, d + 1); });
    };
    return sigMemo[node.nodeId] = walk(node, 0) && toks.length >= 2 ? toks.join('+') : '';
  };
  const walkSub = (root: AXNode, onChild: (c: AXNode) => boolean) => {
    if (!root.childIds?.length) return;
    const vis = st([root.nodeId]);
    const walk = (cur: AXNode) => {
      for (const cid of cur.childIds ?? []) {
        const c = by(cid);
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
      const r = roleOf(c), f = rf(r);
      if (isTbl ? r === 'row' : !!(f & 1)) return !!items.push(c);
      if (isTbl && ((f & 32) || r === 'caption')) { if (!items.length) prefix.push(c); return true; }
      return false;
    });
    const keep = isTbl ? 2 : nodes.length > 500 ? 2 : 1;
    return items.length > (isTbl ? 4 : 3) ? [...(isTbl ? prefix : []), ...items.slice(0, keep), `(+${items.length - keep} ${isTbl ? 'rows' : 'in ' + role})`] : undefined;
  };
  const collapseRuns = (items: (AXNode | string)[], keyOf: (n: AXNode) => string, label: string): (AXNode | string)[] => {
    let outItems: (AXNode | string)[] | undefined;
    for (let i = 0; i < items.length;) {
      const it = items[i]!, key = isStr(it) ? '' : keyOf(it);
      if (key) {
        let count = 1, j = i + 1, lastEnd = j;
        for (let nx: AXNode | string | undefined; (nx = items[j]) && !isStr(nx); j++) {
          if (isSep(nx)) continue;
          if (keyOf(nx) !== key) break;
          count++; lastEnd = j + 1;
        }
        if (count >= 4) { (outItems ??= items.slice(0, i)).push(it, `(+${count - 1} ${label})`); i = lastEnd; continue; }
      }
      outItems?.push(it);
      i++;
    }
    return outItems ?? items;
  };
  // A password column is hidden here because a filter, a change or a row with buttons shows the cell without its header.
  const secret = st<AXNode>(), columns = obj<number[]>();
  // In the order of the page: Chrome lists the rows of the body before those of the head.
  if (!only && hasRow) for (const root of roots) if (!childSet.has(root.nodeId)) walkSub(root, node => {
    if (node.ignored || roleOf(node) !== 'row') return false;
    let table = by(node.parentId);
    while (table && !(nf(table) & 32)) table = by(table.parentId);
    const id = table?.nodeId ?? '', known = columns[id];
    if (known?.length === 0 && node.childIds?.every(cid => by(cid)?.role?.value === 'cell')) return true;
    const own: number[] = [], under: AXNode[] = [];
    let col = 0, header = false, user = false;
    walkSub(node, cell => {
      const role = roleOf(cell);
      if (cell.ignored || !(rf(role) & 64)) return false;
      const texts: AXNode[] = [];
      walkSub(cell, t => roleOf(t) === ST && !!texts.push(t));
      const label = texts.map(t => text(t.name)).join(' ').trim();
      user ||= getSwRules().userCol.test(label);
      // "Clave" is a password only beside a user.
      if (getSwRules().secretCol.test(label) || (user && /^claves?$/i.test(label))) own.push(col);
      else if (known?.includes(col)) under.push(...texts);
      header ||= role === 'columnheader';
      col++;
      return true;
    });
    if (own.length || header) columns[id] = own; else for (const t of under) secret.add(t);
    return false;
  });
  const say = (n: AXNode) => secret.has(n) ? REDACTED : txt(n);
  const renderTextRow = (rowNode: AXNode, head = ''): boolean => {
    const cells: string[] = [], rowSeen: number[] = [], vis = st([rowNode.nodeId]);
    const walk = (cur: AXNode, d: number, dst = cells): boolean => {
      if (d > 6 || vis.size > 100) return false;
      for (const cid of cur.childIds ?? []) {
        const c = by(cid);
        if (!c || vis.has(cid)) continue;
        vis.add(cid);
        if (!c.ignored) {
          const f = nf(c), bid = c.backendDOMNodeId;
          if (f & 2337) return false;
          if (bid !== undefined) { if (seen.has(bid)) continue; rowSeen.push(bid); }
          if (dst === cells && (f & 64)) {
            const cp: string[] = [];
            if (!walk(c, d + 1, cp)) return false;
            const ct = cp.join(' ').trim() || txt(c);
            if (ct) cells.push(ct);
            continue;
          }
          if (f & 512) { const t = say(c); if (t) dst.push(t); continue; }
          if (f & 1024) continue;
        }
        if (!walk(c, d + 1, dst)) return false;
      }
      return true;
    };
    if (!walk(rowNode, 0)) return false;
    for (const id of rowSeen) seen.add(id);
    if (cells.length) push(head + quotePageLine(cells.join(' | ').slice(0, 300)));
    return true;
  };

  let title = '';
  const stack: StackItem[] = [];
  for (let i = roots.length - 1; i >= 0; i--) {
    const node = roots[i]!;
    if (childSet.has(node.nodeId)) continue;
    if (!scope) stack.push(node);
    if (wantTitle && rv(node) === RWA) title = txt(node) || title;
  }
  if (scope) { if (!scopeRoot) stale(); stack.push(scopeRoot); }
  const push = (line: string) => {
    if (filter) {
      if ((budget.w += line + '\n').length > 2e6) budget.f = true;
      if (!normalizeName(line).includes(filter)) return false;
    }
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
  const keyPrefix = `${fk}:${loaderId ?? ''}:`;
  while (stack.length && !budget.f) {
    const item = stack.pop()!;
    if (isStr(item)) { push(item); continue; }
    const quiet = isArr(item), node = quiet ? item[0] : item, nodeId = node.backendDOMNodeId;
    let mute = quiet;
    if (!node.ignored) {
      const r0 = rv(node);
      if (only && (r0 === ST || r0 === 'InlineTextBox')) continue;
      if (nodeId !== undefined) { if (seen.has(nodeId)) continue; seen.add(nodeId); }
      const role = roleOf(node), f = rf(role);
      // A row that takes the focus opens something, as in a mailbox.
      const row = role === 'row' && !quiet, open = row && prop(node, 'focusable') === true;
      if (((f & 1) || open) && nodeId !== undefined) {
        const key = keyPrefix + nodeId, ex = refs.k.get(key);
        if (!ex && refs.m.size >= MAX_REFS) { budget.f = true; break; }
        const ref = ex ?? `e${refs.n}`, had = out.length;
        const line = describe(node, role), plain = open && renderTextRow(node, `[${ref}] row `);
        if (plain ? out.length > had : push(`[${ref}] ${line}`)) {
          const el = ex ? refs.m.get(ex)! : { fk, frameId, loaderId, backendNodeId: nodeId };
          if (!ex) registerRef(refs, el, key, ref);
          observations.set(el, signature(version, node, line));
          budget.n++;
        }
        if (plain) continue;
        if (role === CB && !budget.f) {
          const names: string[] = [];
          walkSub(node, c => { if (roleOf(c) === 'option') names.push(quote(txt(c), 28)); return false; });
          if (names[0]) push(`  options: ${names.slice(0, 10).join(', ')}${names[10] ? ` (+${names.length - 10})` : ''}`);
        }
        if (budget.f || role === CB || getSwRules().nativePicker.test(r0 as string)) continue;
        mute = !open;
      } else if (f & 2048) {
        const name = txt(node);
        if (name) push(`${'#'.repeat(min(Number(prop(node, 'level')) || 2, 6))} ${name.slice(0, 200)}`);
        mute = true;
      } else if (f & 4096) mute = true;
      else if (f & 768) {
        const name = quiet || only ? '' : say(node);
        if (f & 512) {
          if (name) push(quotePageLine(name.length > 180 ? `${name.slice(0, 180)}… (+${name.length - 180} chars: browsen_read)` : name));
          continue;
        }
        if (name) push(`img ${quote(name)}`);
      } else if (compact && (f & 48)) {
        const items = collapseContainer(node, role, !!(f & 32));
        if (items) { pushItems(items); continue; }
      } else if (!only && row && renderTextRow(node)) continue;
    }
    const cids = node.childIds;
    if (budget.f || !cids?.length) continue;
    if (compact && cids.length >= 4) {
      let items: (AXNode | string)[] = [];
      for (const id of cids) { const c = by(id); if (c) items.push(c); }
      if (items.length >= 4) items = collapseRuns(collapseRuns(items, n => singleLink(n) ? 'L' : '', 'links'), blockSig, 'items');
      pushItems(items, mute);
    } else {
      for (let i = cids.length; i--;) {
        const c = by(cids[i]);
        if (c) stack.push(mute ? [c] : c);
      }
    }
  }
  return title;
}

function flatten(tree: FrameTree, list: FrameTree['frame'][] = []): FrameTree['frame'][] {
  list.push(tree.frame);
  for (const c of tree.childFrames ?? []) flatten(c, list);
  return list;
}

export const hasTree = (session: TabSession) => treeCache.has(session);
export const invalidateTreeCache = (session: TabSession) => { treeCache.delete(session); };

export function frameAt(tree: FrameTree, id?: string): FrameTree['frame'] | undefined {
  if (id === undefined || tree.frame.id === id) return tree.frame;
  for (const c of tree.childFrames ?? []) { const f = frameAt(c, id); if (f) return f; }
}

export const readFrameOrigin = async (target: TabSession['root'], frameId?: string) => frameAt(await readFrameTree(target), frameId)?.securityOrigin;

async function loadCache(session: TabSession): Promise<TreeCache> {
  let cached = treeCache.get(session);
  while (cached && cached.s === session.navs) {
    if (cached.u === undefined) return cached;
    const tab = await getTab(session.tabId), cur = treeCache.get(session);
    if (cur === cached) {
      if (cached.s === session.navs && (tab?.url === undefined || tab.url === cached.u)) return cached;
      break;
    }
    cached = cur;
  }
  const fresh: TreeCache = { s: session.navs, f: readFrameTree(session.root), c: mp(), a: mp() };
  treeCache.set(session, fresh);
  try { fresh.u = frameUrl((await fresh.f).frame); return fresh; } catch (e) {
    if (treeCache.get(session) === fresh) invalidateTreeCache(session);
    throw e;
  }
}

// Found by the tester on 2026-12-24: Chrome hands over a table of 5,000 rows in ten seconds and one gigabyte, and 20,000 rows killed it.
// The tree shows the first rows and the count, so only the first children of each node are opened.
async function sampledAX(target: TabSession['root'], frameId: string): Promise<AXNode[]> {
  const key = `${target.tabId}:${target.sessionId ?? ''}`;
  if (!axEnabled.has(key)) { await send(target, AX + 'enable'); axEnabled.add(key); }
  try {
    let level = [(await send<{ node: AXNode }>(target, AX + 'getRootAXNode', { frameId })).node], depth = 0, calls = 0;
    const nodes = [...level];
    while (level.length && calls < 60) {
      calls += level.length;
      const kids = await all(level.map(n => send<{ nodes: AXNode[] }>(target, AX + 'getChildAXNodes', { id: n.nodeId, frameId })));
      const cap = depth++ ? 10 : 40;
      level = kids.flatMap(k => {
        for (const n of k.nodes) nodes.push(n);
        return k.nodes.slice(0, cap).filter(n => {
          if (!n.childIds?.[0]) return false;
          const r = roleOf(n);
          return n.ignored || !((rf(r) & 7937) && r !== CB && r !== 'listbox');
        });
      }).slice(0, max(0, 60 - calls));
    }
    return nodes;
  } catch (e) { axEnabled.delete(key); throw e; }
}

const E_LARGE = 'PAGE_TOO_LARGE';
async function readAX(target: TabSession['root'], k: string, frame: FrameTree['frame'], cache?: TreeCache, within?: FindQuery['within'] & { role?: string }, sample?: boolean, sizeHint?: Promise<unknown>): Promise<FrameAX> {
  const key = `${target.sessionId ?? ''}:${frame.id}`;
  try {
    if (within) {
      const oid = (await send<{ result?: { objectId?: string } }>(target, RT_EVAL, { expression: pageCall(await pageScript(23), 23, within.link, within.role), contextId: await isolatedWorld(target, frame.id) })).result?.objectId;
      if (!oid) return { ...frame, k, n: [] };
      try {
        const { nodes } = await send<{ nodes: AXNode[] }>(target, Q_AX, { objectId: oid });
        return { ...frame, k, n: nodes, s: true };
      } finally { await releaseObject(target, oid); }
    }
    let nodes = cache?.a.get(key);
    if (!nodes) {
      const size = k || frame.parentId ? 0 : await (sizeHint ?? quiet(evaluate(target, "document.getElementsByTagName('*').length"))) as number;
      if (sample && size > 4e3) return { ...frame, k, n: await sampledAX(target, frame.id), b: true };
      if (size > 8e4) fail(E_LARGE);
      ({ nodes } = await send<{ nodes: AXNode[] }>(target, AX + 'getFullAXTree', { frameId: frame.id }));
      cache?.a.set(key, nodes);
    }
    return { ...frame, k, n: nodes };
  } catch (e) { return { ...frame, k, n: [], e: errText(e) }; }
}

const backgroundFrame = (url: string) => url === BLANK || getSwRules().noiseFrame.test(url);

function noFrameOwners({ n, e }: FrameAX): boolean {
  const root = n.find(v => !v.ignored && !v.parentId && rv(v) === RWA && v.childIds);
  if (e || !root) return false;
  const ids = obj<AXNode>(), seen = st<string>(), stack = [root];
  for (const v of n) ids[v.nodeId] = v;
  while (stack.length) {
    const v = stack.pop()!;
    if (seen.has(v.nodeId)) continue;
    seen.add(v.nodeId);
    if ((v !== root && getSwRules().frameRole.test(rv(v) as string)) || (v.parentId && !ids[v.parentId])) return false;
    for (const id of v.childIds ?? []) {
      const child = ids[id];
      if (!child) return false;
      stack.push(child);
    }
  }
  return seen.size === n.length;
}

async function visitFrames(session: TabSession, visit: (frame: FrameAX, mainId: string) => boolean | void, debug = false, useCache = false, within?: FindQuery['within'], trimNoise = 0) {
  const { root, children } = session, cache = useCache ? await loadCache(session) : undefined;
  const ftP = cache?.f ?? readFrameTree(root);
  const sizeP = !useCache && !within && trimNoise > 1 ? quiet(evaluate(root, "document.getElementsByTagName('*').length")) : undefined;
  const tree = await ftP, main = tree.frame, url = frameUrl(main);
  const ax = await readAX(root, '', main, cache, within, trimNoise > 1, sizeP), stop = visit(ax, main.id) === true;
  if (!tree.childFrames?.length && !children.size) return { url, frames: 1 };
  const roots = flatten(tree), targets = [...children.values()], ids = st(roots.map(f => f.id)), resFrames = () => ({ url, frames: ids.size });
  for (const c of targets) ids.add(c.targetId);
  if (stop && !debug) return resFrames();

  // Only omit known background documents when a complete parent AX tree has no
  // frame owner. Search and debug still inspect every frame, including these.
  const candidates = trimNoise && !debug ? tree.childFrames?.filter(f => backgroundFrame(f.frame.url)) ?? [] : [];
  const omitted = st(candidates.length && noFrameOwners(ax) ? candidates.map(f => f.frame.id) : []);
  const jobs: (() => Promise<FrameAX>)[] = [];
  for (const f of roots.slice(1)) if (!children.has(f.id) && !omitted.has(f.id)) jobs.push(() => readAX(root, '', f, cache, within));
  const extra = await all(targets.filter(c => !omitted.has(c.targetId)).map(async c => {
    const k = c.targetId;
    try {
      const t = session.target(k);
      let ct = cache?.c.get(c.sessionId);
      if (!ct) { ct = await readFrameTree(t); cache?.c.set(c.sessionId, ct); }
      return flatten(ct).filter(f => !children.has(f.id) || f.id === k).map(f => {
        ids.add(f.id);
        return () => readAX(t, k, f, cache, within);
      });
    } catch (e) { const fr: FrameAX = { id: k, url: c.url, k, n: [], e: errText(e) }; return [async () => fr]; }
  }));
  jobs.push(...extra.flat());
  for (let i = 0; i < jobs.length; i += 4) {
    for (const f of await all(jobs.slice(i, i + 4).map(j => j()))) if (visit(f, main.id) === true && !debug) return resFrames();
  }
  return resFrames();
}

export function normalizeName(name: string): string {
  const n = name.length;
  let out = '', sp = false, has = false, start = -1;
  for (let i = 0; i < n; i++) {
    const c = name.charCodeAt(i);
    if (c > 255 || c === 173) return fold(normSp(name));
    if (c === 32 || (c >= 9 && c <= 13) || c === 160) {
      if (start >= 0) { out += name.slice(start, i); start = -1; }
      if (has) sp = true;
      continue;
    }
    if (sp) { out += ' '; sp = false; }
    has = true;
    if ((c >= 33 && c <= 64) || (c >= 91 && c <= 126)) { if (start < 0) start = i; }
    else {
      if (start >= 0) { out += name.slice(start, i); start = -1; }
      out += LATIN1_FOLD[c]!;
    }
  }
  return start >= 0 ? (out ? out + name.slice(start) : name.slice(start)) : out;
}

export async function popupOptions(target: TabSession['root'], objectId: string) {
  const { nodes } = await send<{ nodes: AXNode[] }>(target, Q_AX, { objectId });
  return nodes.flatMap(n => {
    const backendNodeId = n.backendDOMNodeId;
    if (n.ignored || backendNodeId === undefined || !(nf(n) & 8)) return [];
    const name = txt(n);
    return name ? [{ backendNodeId, name }] : [];
  });
}

export async function findElement(session: TabSession, query: FindQuery, useCache = false): Promise<string> {
  const { role: qRole, exact, unique, within, nth: qNth, field } = query;
  const refs = await reserveRefs(session.tabId), nav = refs.v, wanted = normalizeName(query.name), nth = qNth ?? 0;
  const matches = mp<ElementRef, AXNode>();
  const tiers: ElementRef[][] = [[], [], []], seen = st<string>(), loose: ElementRef[] = [];
  let locator: FindQuery | undefined;
  let unread = '';
  const look = ({ id: frameId, k: fk, loaderId, n: nodes, s: scoped, e }: FrameAX, mainId?: string): boolean | void => {
    if (e && frameId === mainId) unread = e;
    let byId: Record<string, AXNode> | undefined;
    const add = (n: AXNode, tier: ElementRef[]) => {
      const el = { fk, frameId, loaderId, backendNodeId: n.backendDOMNodeId! };
      matches.set(el, n);
      tier.push(el);
    };
    for (const node of nodes) {
      const nodeId = node.backendDOMNodeId;
      if (node.ignored || nodeId === undefined) continue;
      const role = roleOf(node), f = rf(role);
      const inRow = qRole === 'row', bare = !!(f & 512) && (!qRole || inRow) && !unique && !loose[nth];
      if (!bare && (qRole !== undefined ? role !== qRole : !!(f & 128))) continue;
      if (wanted && node.name?.value === undefined) continue;
      const rawName = wanted || exact || unique ? txt(node) : '', name = normalizeName(rawName);
      if (!(exact ? name === wanted : name.includes(wanted))) continue;
      if (bare) {
        if (!byId) { byId = obj<AXNode>(); for (const n of nodes) byId[n.nodeId] = n; }
        let parent = byId[node.parentId!];
        while (inRow && parent && roleOf(parent) !== 'row') parent = byId[parent.parentId!];
        if (parent?.backendDOMNodeId !== undefined) add(parent, loose);
        continue;
      }
      const key = nodeKey(fk, nodeId);
      if (seen.has(key)) continue;
      seen.add(key);
      if (unique) {
        if (seen.size > 1) return true;
        locator = { role, name: rawName, exact: true, ...(within && { within }) };
      }
      // The control with exactly this name wins over an earlier one that only contains it, unless nth counts them.
      // A value goes into a field: a button with the same words comes last.
      add(node, tiers[qRole === undefined && !(f & (field && qNth === undefined ? 2 : 1)) ? 2 : qNth === undefined && name === wanted ? 0 : 1]!);
      if (!unique && (tiers[0]![0] || (qNth !== undefined && tiers[1]!.length > nth))) return true;
    }
    if (scoped) return true;
  };
  // Reading a page of thousands of rows takes seconds. Chrome finds an exact name by itself much sooner.
  let near = 0;
  if (wanted && !nth && !within && !unique && !treeCache.get(session)?.a.size) {
    const { root } = session, found = qNth === undefined ? await quiet(send<{ root: { nodeId: number } }>(root, DOM_DOC, { depth: 0 }).then(d =>
      send<{ nodes: AXNode[] }>(root, Q_AX, { nodeId: d.root.nodeId, accessibleName: query.name, role: qRole }))) : undefined;
    const { frame } = await readFrameTree(root);
    if (found?.nodes?.length) look({ ...frame, k: '', n: found.nodes });
    // Part of a name: on a page of thousands of elements the page itself points at the first control that has it.
    if (!tiers[0]![0] && !exact) {
      near = matches.size;
      look(await readAX(root, '', frame, undefined, { link: wanted, role: qRole ?? '' }));
      near = matches.size - near;
    }
  }
  if (!tiers[0]![0] && !near) await visitFrames(session, look, false, useCache, within);
  if (unique && seen.size > 1) fail('FIND_AMBIGUOUS');
  const match = (tiers.find(t => t[0]) ?? loose)[nth];
  // A page too large to read is not a page without the element.
  if (!match) fail(unread === E_LARGE ? unread : E_NOMATCH, unread ? { unread } : undefined);
  if (refs.v !== nav || tabRefs.get(session.tabId) !== refs) stale();
  if (locator) unique?.(locator);
  const ref = refFor(refs, match), node = matches.get(match);
  observations.set(refs.m.get(ref)!, signature(epoch(session, match.fk), node!));
  return ref;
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
    const added = st(pAdd.map(ctrlId));
    const dels = pDel.filter(l => { const id = ctrlId(l); return !id || !added.has(id); });
    if (dels.length || pAdd.length) {
      if (pendF && pendF !== shownF) lines.push(shownF = pendF);
      if (dels.length >= 4) lines.push(`- ... (${dels.length} lines removed)`);
      else for (const l of dels) lines.push('- ' + l);
      for (const l of pAdd) lines.push('+ ' + l);
    }
    pendF = ''; pDel = []; pAdd = [];
  };
  const queue = (del: boolean, line: string, frame: string) => {
    const dst = del ? pDel : pAdd;
    if (line.startsWith(FR_HDR)) { flush(); shownF = line; }
    else if (frame && frame !== shownF) { if (pendF && frame !== pendF) flush(); pendF = frame; }
    dst.push(line);
  };
  for (let i = 0, j = 0; i < before.length || j < after.length;) {
    const old = before[i], next = after[j];
    if (old?.startsWith(FR_HDR)) oldF = old;
    if (next?.startsWith(FR_HDR)) newF = next;
    if (old === next) { flush(); if (next === newF) shownF = ''; unchanged++; i++; j++; }
    else {
      let rm = Infinity, ad = Infinity;
      const hasO = old !== undefined, hasN = next !== undefined;
      if (hasO && hasN) { rm = (oldIdx ??= indexLines(before))(next, i) - i; ad = (newIdx ??= indexLines(after))(old, j) - j; }
      if (hasO && rm <= ad) { queue(true, old, oldF); i++; }
      if (hasN && (ad < rm || rm === Infinity)) { queue(false, next, newF); j++; }
    }
  }
  flush();
  return [lines, unchanged];
}

async function hiddenFiles(target: TabSession['root'], refs: TabRefs, { id, k: fk, loaderId }: FrameAX, limit: number): Promise<string[]> {
  const objectGroup = 'browsen-files-' + id;
  let found: string | undefined;
  try {
    if (!(found = (await send<{ result?: { objectId?: string } }>(target, RT_EVAL, { expression: pageCall(pageFunction(await pageScript(22), '22'), limit), contextId: await isolatedWorld(target, id), objectGroup })).result?.objectId)) return [];
    const [{ result: items }, { result: names }] = await all([
      send<{ result: { name: string; value?: { objectId?: string } }[] }>(target, RT_PROPS, { objectId: found, ownProperties: true }),
      callPage<string[]>(target, { objectId: found }, await pageScript(25), [{ value: 25 }]),
    ]);
    return await all(items.filter(({ name, value }) => /^\d+$/.test(name) && value?.objectId).map(async ({ name, value }) => {
      const { node } = await send<{ node: { backendNodeId: number } }>(target, DOM_DESC, { objectId: value!.objectId });
      const label = text({ value: names?.value?.[+name] }, true);
      return `[${refFor(refs, { fk, frameId: id, loaderId, backendNodeId: node.backendNodeId })}] file input (hidden)${label ? ' ' + quote(label) : ''}`;
    }));
  } catch (e) { if (debuggerLost(e)) throw e; return []; }
  finally { if (found) await releaseGroup(target, objectGroup); }
}

const probe = (target: TabSession['root'], expression: string) =>
  send<{ result?: AXValue }>(target, RT_EVAL, { expression, returnByValue: true }).catch((e: unknown) => { if (debuggerLost(e)) throw e; });

const runDiffProbe = async (target: TabSession['root'], chk: boolean) =>
  (await probe(target, pageCall(await pageScript('diffProbe'), chk)))?.result?.value;

export async function scopedAX(session: TabSession, scope: ElementRef) {
  const { fk: k, frameId, backendNodeId } = scope;
  let target: TabSession['root'], ft: FrameTree;
  try { target = k ? session.target(k) : session.root; ft = await readFrameTree(target); } catch { stale(); }
  const fr = frameAt(ft, frameId);
  if (!fr || scope.loaderId !== fr.loaderId) stale();
  const ax = await readAX(target, k, fr);
  const matches = ax.n.filter(n => !n.ignored && n.backendDOMNodeId === backendNodeId);
  const old = observations.get(scope);
  if (!ax.n.length) ax.e ? fail(ax.e) : stale();
  if (matches.length !== 1 || (old && old !== signature(epoch(session, k), matches[0]!))) fail(E_STALE);
  return { ax, target, main: k ? '' : ft.frame.id };
}

export async function readPageTree(
  session: TabSession, given?: TreeOptions,
): Promise<PageTree> {
  const opts = given ?? {}, { debug = false, diff = false } = opts;
  const { tabId, root } = session, rawFilter = opts.filter?.trim() ?? '', filter = normalizeName(rawFilter), only = opts.interactiveOnly === true;
  const maxChars = opts.maxChars ?? (opts.scope !== undefined || rawFilter ? 15_000 : 5_500);
  const scope = opts.scope === undefined ? undefined : lookupRef(tabId, opts.scope, true);
  const key = jStr([tabId, maxChars, debug, only, rawFilter, opts.scope]);
  const refs = await reserveRefs(tabId), nav = refs.v;
  const seq = session.navs, current = () => tabRefs.get(tabId) === refs && refs.v === nav && session.navs === seq;
  const check = () => { if (!current()) stale(); };
  const touch = (b: TreeBaseline) => { baselines.delete(key); baselines.set(key, b); };
  const canFastDiff = diff && !scope && !filter && !debug;
  const prevHit = canFastDiff ? baselines.get(key) : undefined, pm = prevHit?.[4];
  if (prevHit && pm && prevHit[3] && pm.navs === seq) {
    const pv = await runDiffProbe(root, true);
    check();
    if (isStr(pv) && pv === pm.probe) {
      touch(prevHit);
      return {
        url: redactUrl(pm.rawUrl), title: pm.title, frames: 1, text: NO_CHANGES, truncated: false,
        diff: true, unchanged: true, unchangedLines: prevHit[2].length, savedChars: max(0, pm.textLen - NO_CHANGES.length),
      };
    }
    delete prevHit[4];
  }
  let documentKey = '';
  const out: string[] = [], seen = mp<string, Set<number>>(), stats: FrameStat[] = [], budget: Budget = { c: maxChars, f: false, n: 0, w: '' };
  let title = '', big = false;
  const ends: [FrameAX, number, string | undefined][] = [];
  const visit = (frame: FrameAX, mainId: string): boolean => {
    check();
    big ||= !!frame.b;
    const { id, url, k: fk, n: nodes, e: error } = frame, isMain = id === mainId, before = out.length, safeUrl = redactUrl(url), hdr = FR_HDR + safeUrl;
    const version = epoch(session, fk);
    documentKey += jStr([version, id, frame.loaderId]);
    if (!isMain) out.push(hdr);
    if (!budget.f && (nodes.length || scope)) {
      let s = seen.get(fk);
      if (!s) seen.set(fk, s = st());
      const wantTitle = isMain || !!scope, ft = renderFrame(version, refs, frame, out, s, budget, wantTitle, only, filter, scope);
      if (wantTitle) title = ft;
    }
    const lines = out.length - before - Number(!isMain);
    if (!isMain && !lines) out.pop();
    ends.push([frame, out.length, isMain || lines ? undefined : hdr]);
    stats.push({ url: !lines && (safeUrl.length > 200 || /^(data:|about:blank)/.test(url)) ? '' : safeUrl, nodes: nodes.length, lines, ...(error !== undefined && { error }) });
    return budget.f;
  };
  let url: string, frames: number;
  if (scope) {
    const { ax, main } = await scopedAX(session, scope);
    visit(ax, main);
    url = ax.url; frames = 1;
  } else ({ url, frames } = await visitFrames(session, visit, debug, false, undefined, filter || debug ? 1 : 2));

  const [fallback, canvas] = scope ? [] : await all([
    title ? undefined : probe(root, 'document.title'),
    budget.n >= 5 ? undefined : probe(root, pageCall(await pageScript('hasLargeCanvas'))),
  ]);
  if (given && !scope && !budget.f) {
    const found = await all(ends.slice(0, 10).map(async ([f]) => {
      if (f.e !== undefined) return [];
      const ls = await hiddenFiles(f.k ? session.target(f.k) : root, refs, f, filter ? 50 : 6);
      return filter ? ls.filter(l => normalizeName(l).includes(filter)) : ls.length > 5 ? [...ls.slice(0, 5), '... more hidden file inputs: filter by label'] : ls;
    }));
    for (let i = found.length; i--;) {
      const [, at, hdr] = ends[i]!, ls = found[i]!;
      if (ls.length) out.splice(at, 0, ...(hdr ? [hdr] : []), ...ls);
    }
  }
  check();
  if (isStr(fallback?.result?.value)) title = text(fallback.result, true);
  let textOut = out.join('\n');
  const truncated = budget.f, hasLargeCanvas = canvas?.result?.value === true, frameError = stats.some(s => s.error !== undefined);
  if (truncated && !filter) textOut += '\n... (truncated)';
  const tree: PageTree = { url: redactUrl(url), title, frames, text: textOut, truncated };
  if (debug || !textOut || (hasLargeCanvas && frameError)) tree.frameStats = stats;
  if (hasLargeCanvas) tree.hasLargeCanvas = true;
  // The daemon turns these words into sentences: the service worker has no room for them.
  const hint = [big && 'BIG', frameError ? (hasLargeCanvas || !textOut) && 'FRAMES' : !textOut && (filter ? 'NOMATCH' : 'EMPTY'), hasLargeCanvas && 'CANVAS'].filter(Boolean).join(' ');
  if (hint) tree.hint = hint;
  // Lines on their own lose the label beside them: the daemon finds what to hide in the whole text.
  if (filter) tree.__whole = budget.w;
  if (diff) tree.diff = false;
  if (current()) {
    const diffable = !truncated && !frameError, prev = baselines.get(key), dKey = documentKey + tree.url;
    let meta: DiffMeta | undefined;
    if (canFastDiff && diffable && frames === 1) {
      const snap = await runDiffProbe(root, false);
      check();
      if (isStr(snap)) meta = { navs: seq, rawUrl: url, title, textLen: textOut.length, probe: snap };
    }
    touch([tabId, dKey, diffable ? out : [], diffable, meta]);
    if (baselines.size > 32) baselines.delete(baselines.keys().next().value!);
    if (diff && diffable && prev?.[1] === dKey && prev[3]) {
      const [lines, unchangedLines] = diffLines(prev[2], out), unchanged = !lines.length;
      tree.text = unchanged ? NO_CHANGES : lines.join('\n');
      if (!unchanged) tree.__whole = [...prev[2], ...out].join('\n');
      assign(tree, { diff: true, unchanged, unchangedLines, savedChars: max(0, textOut.length - tree.text.length) });
    }
  }
  return tree;
}
