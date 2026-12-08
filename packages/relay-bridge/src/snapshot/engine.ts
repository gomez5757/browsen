import { sameDocument, STALE_REF } from '@browsen/core-protocol';
import { Buffer } from 'node:buffer';
import type { DocumentRef, ElementRef, SnapshotDiff, SnapshotNode } from '@browsen/core-protocol';
import { cleanSnapshot } from './cleaner.js';
import type { CapturedFrame, CleanNode, FrameDocument } from './cleaner.js';

type Ref = `@e${number}`;
type Scope = Ref | `@s${number}`;

export interface SnapshotOptions {
  previous?: CompactSnapshot;
  scope?: Scope;
  viewportOnly?: boolean;
  maxTokens?: number;
  countTokens?: (text: string) => number;
}

export interface CompactSnapshot {
  document: FrameDocument;
  text: string;
  refs: ReadonlyMap<Ref, ElementRef>;
  tokenCount: number;
  budgetExceeded: boolean;
  evidence: readonly string[];
  foldedScope?: Scope;
}

interface Row {
  path: string;
  line: string;
  priority: number;
  element?: ElementRef;
  payload?: SnapshotNode;
  mandatory?: boolean;
  scope?: Scope;
}

interface SnapshotState {
  refsByKey: Map<string, Ref>;
  rowsByRef: Map<Ref, Row>;
  scopes: Map<Scope, ScopeTargets>;
  documents: Map<string, DocumentRef>;
  keysByRef: Map<Ref, string>;
  nextRef: number;
}

interface ScopeTargets {
  subtrees: readonly string[];
  rows?: ReadonlySet<string>;
}

const states = new WeakMap<CompactSnapshot, SnapshotState>();

function documentKey(document: DocumentRef): string {
  return JSON.stringify([document.profileId, document.tabId, document.frameId, document.documentId]);
}

function wireDocument({ profileId, tabId, frameId, documentId, generation }: DocumentRef): DocumentRef {
  return { profileId, tabId, frameId, documentId, generation };
}

export class StaleRefError extends Error {
  readonly code = STALE_REF;

  constructor(readonly ref: string, readonly expected: DocumentRef, readonly actual?: DocumentRef) {
    super(`Reference ${ref} is missing or belongs to a different document generation`);
    this.name = 'StaleRefError';
  }
}

export function validateRef(ref: string | ElementRef, snapshot: CompactSnapshot, current: DocumentRef): ElementRef {
  const label = typeof ref === 'string' ? ref : ref.ref;
  const entry = snapshot.refs.get(label as Ref);
  if (!entry || !sameDocument(entry.document, current) ||
      (typeof ref !== 'string' && !sameDocument(ref.document, entry.document))) {
    throw new StaleRefError(label, current, typeof ref === 'string' ? entry?.document : ref.document);
  }
  return entry;
}

type Shape = [string, Shape[]];

function shapeOf(node: CleanNode): Shape {
  return [node.role, node.children
    .filter(child => child.role !== 'text' || !!child.text?.trim())
    .map(shapeOf)];
}

function evidenceOf(node: CleanNode): string[] {
  const lines: string[] = [];
  if (node.frameStatus) {
    const { frameId, documentId, generation, origin } = node.document;
    lines.push(`[frame ${frameId} document=${JSON.stringify(documentId)} generation=${generation} origin=${JSON.stringify(origin)} ${node.frameStatus}]`);
  }
  if (node.error !== undefined) lines.push(`[error ${JSON.stringify(node.error)}]`);
  if (node.coverage !== undefined) lines.push(`[coverage ${JSON.stringify(node.coverage)}]`);
  return lines;
}

function compactLabel(value: string | undefined): string | undefined {
  return value?.replace(/[ \t\f\v]+/gu, ' ').trim() || undefined;
}

function nodeLine(node: CleanNode, element?: ElementRef): string {
  if (node.cells) return `${element ? element.ref + ' ' : ''}row ${JSON.stringify(node.cells)}`;
  const label = compactLabel(node.name) ?? compactLabel(node.text);
  if (!element && node.role === 'linebreak') return '"\\n"';
  if (!element && node.role === 'text') return label === undefined ? '' : JSON.stringify(label);
  // Containers without a label or control contribute only their children's rows.
  if (!element && label === undefined) return '';
  return `${element ? `${element.ref} ` : ''}${node.role}${label === undefined ? '' : ` ${JSON.stringify(label)}`}`;
}

function collectRows(root: CleanNode, state: SnapshotState, prior: SnapshotState | undefined,
  targets: ScopeTargets, viewportOnly: boolean, scoped: boolean): Row[] {
  const rows: Row[] = [];
  const targetPaths = new Set(targets.subtrees);
  let nextScope = 1;
  function walk(node: CleanNode, path: string, parentVisible: boolean, coveredText: boolean,
    frameVisible: boolean, parentSelected = false, collapsed = false): void {
    if (node.frameStatus) state.documents.set(documentKey(node.document), wireDocument(node.document));
    if (node.frameStatus || node.error !== undefined || node.coverage !== undefined) {
      for (const line of evidenceOf(node)) rows.push({ path, line, priority: 0, mandatory: true });
    }
    const visible = frameVisible && (node.role === 'text' ? parentVisible : node.inViewport);
    let element: ElementRef | undefined;
    if (node.interactive) {
      const key = JSON.stringify([documentKey(node.document),
        node.key === undefined ? ['path', path, node.document.generation] : ['key', node.key]]);
      if (state.refsByKey.has(key)) throw new TypeError('Duplicate element key in snapshot document');
      // Positional captures have no stable identity across generations.
      const ref = prior?.refsByKey.get(key) ?? `@e${state.nextRef++}` as const;
      state.refsByKey.set(key, ref);
      state.keysByRef.set(ref, key);
      element = { ref, document: wireDocument(node.document) };
      state.scopes.set(ref, { subtrees: [path] });
    }
    const selected = !collapsed && (parentSelected || targetPaths.has(path));
    if ((selected || targets.rows?.has(path)) && (!viewportOnly || visible) && (!coveredText || element || node.cells)) {
      const line = nodeLine(node, element);
      if (line) rows.push({ path, line, priority: element ? 3 : node.cells ? 2 : 1,
        ...(element && { element, payload: { element, role: node.role,
          ...(node.name !== undefined && { name: node.name }), ...(node.text !== undefined && { text: node.text }) } }),
      });
    }
    const childFrameVisible = frameVisible && (node.role !== 'frame' || visible);
    const repeat = !scoped && selected && !viewportOnly && node.role === 'list';
    const runs = repeat ? collapseRuns(node, path) : undefined;
    const omitted = runs?.size ? new Set<string>() : undefined;
    node.children.forEach((child, index) => {
      const childPath = `${path}/${index}`;
      const run = runs?.get(index);
      if (run) {
        const scope = `@s${nextScope++}` as const;
        state.scopes.set(scope, { subtrees: run.paths });
        for (const entry of run.paths) omitted!.add(entry);
        rows.push({ path, line: `[${run.paths.length + 3} items · 3 samples · template ${run.template} · +${run.paths.length} items -> scope ${scope}]`, priority: 2, scope });
      }
      walk(child, childPath, visible, coveredText || !!node.cells || !!element || node.role === 'heading',
        childFrameVisible, selected, collapsed || omitted?.has(childPath));
    });
  }
  walk(root, '0', true, false, true);
  return rows;
}

function collapseRuns(node: CleanNode, path: string): Map<number, { paths: string[]; template: string }> {
  const runs = new Map<number, { paths: string[]; template: string }>();
  const entries = node.children.map((child, index) => ({ child, index }))
    .filter(({ child }) => child.role !== 'text' || !!child.text?.trim());
  for (let start = 0; start < entries.length;) {
    const first = entries[start]!;
    const shape = JSON.stringify(shapeOf(first.child));
    let end = start + 1;
    while (end < entries.length && JSON.stringify(shapeOf(entries[end]!.child)) === shape) end++;
    if (first.child.role === 'listitem' && end - start > 3) {
      const hidden = entries.slice(start + 3, end);
      const hasEvidence = (child: CleanNode): boolean => evidenceOf(child).length > 0 || child.children.some(hasEvidence);
      if (!hidden.some(({ child }) => hasEvidence(child))) {
        const roles = new Set<string>();
        const collect = (child: CleanNode): void => {
          if (child.interactive) roles.add(child.role);
          child.children.forEach(collect);
        };
        collect(first.child);
        runs.set(hidden[0]!.index, { paths: hidden.map(({ index }) => `${path}/${index}`),
          template: JSON.stringify([first.child.role, ...roles].join(' ')) });
      }
    }
    start = end;
  }
  return runs;
}

function applyBudget(rows: Row[], state: SnapshotState, maxTokens: number,
  count: (text: string) => number): { visible: Row[]; foldedScope?: Scope } {
  const render = (items: Row[]): string => items.map(row => row.line).join('\n');
  if (count(render(rows)) <= maxTokens) return { visible: rows };
  const ranked = rows.filter(row => !row.mandatory).sort((a, b) => b.priority - a.priority);
  let scope: Scope = '@s1';
  for (let index = 2; state.scopes.has(scope); index++) scope = `@s${index}`;
  function candidate(size: number): { visible: Row[]; hidden: Row[] } {
    const kept = new Set(ranked.slice(0, size));
    const visible = rows.filter(row => row.mandatory || kept.has(row));
    const hidden = ranked.slice(size);
    const links = hidden.filter(row => row.payload?.role === 'link').length;
    const description = links === hidden.length ? 'links' : 'items';
    visible.push({ path: '0', line: `[+${hidden.length} ${description} -> scope ${scope}]`, priority: 0, scope });
    return { visible, hidden };
  }
  if (!ranked.length) return { visible: rows };
  let best = candidate(0);
  let low = 1;
  let high = ranked.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const attempt = candidate(middle);
    if (count(render(attempt.visible)) <= maxTokens) {
      best = attempt;
      low = middle + 1;
    } else high = middle - 1;
  }
  const hiddenRows = new Set<string>();
  const hiddenSubtrees: string[] = [];
  for (const row of best.hidden) {
    if (row.scope) hiddenSubtrees.push(...state.scopes.get(row.scope)!.subtrees);
    else hiddenRows.add(row.path);
  }
  state.scopes.set(scope, { subtrees: hiddenSubtrees, rows: hiddenRows });
  const visible = count(render(best.visible)) <= maxTokens ? best.visible : rows.filter(row => row.mandatory);
  return { visible, foldedScope: scope };
}

/** The default count is a UTF-8 length estimate. Pass a tokenizer to enforce its budget. */
export function buildSnapshot(frame: CapturedFrame, options: SnapshotOptions = {}): CompactSnapshot {
  const document = frame.document;
  const previous = options.previous;
  const prior = previous && documentKey(previous.document) === documentKey(document) ? states.get(previous) : undefined;
  const scope = options.scope;
  const targets = scope && previous && sameDocument(previous.document, document) ? prior?.scopes.get(scope) : undefined;
  if (scope && !targets) throw new StaleRefError(scope, document, previous?.document);
  const maxTokens = options.maxTokens ?? Infinity;
  if (maxTokens !== Infinity && (!Number.isSafeInteger(maxTokens) || maxTokens < 0)) throw new RangeError('Invalid maxTokens');
  const state: SnapshotState = { refsByKey: new Map(), rowsByRef: new Map(), scopes: new Map(),
    keysByRef: new Map(), documents: new Map(), nextRef: prior?.nextRef ?? 1 };
  const count = options.countTokens ?? ((value: string) => Math.ceil(Buffer.byteLength(value) / 4));
  const rows = collectRows(cleanSnapshot(frame), state, prior, targets ?? { subtrees: ['0'] }, options.viewportOnly ?? false, !!scope);
  if (scope && prior && (prior.documents.size !== state.documents.size ||
      [...state.documents].some(([key, doc]) => {
        const previousDoc = prior.documents.get(key);
        return !previousDoc || !sameDocument(previousDoc, doc);
      }))) throw new StaleRefError(scope, document, previous?.document);
  const { visible, foldedScope } = applyBudget(rows, state, maxTokens, count);
  const text = visible.map(row => row.line).join('\n');
  const refs = new Map<Ref, ElementRef>();
  const visibleScopes = new Set<Scope>();
  if (foldedScope) visibleScopes.add(foldedScope);
  for (const row of visible) {
    if (row.element) {
      const ref = row.element.ref as Ref;
      refs.set(ref, row.element);
      state.rowsByRef.set(ref, row);
      visibleScopes.add(ref);
    }
    if (row.scope) visibleScopes.add(row.scope);
  }
  for (const ref of state.scopes.keys()) if (!visibleScopes.has(ref)) state.scopes.delete(ref);
  const tokenCount = count(text);
  const snapshot = { document, text, refs, tokenCount, budgetExceeded: tokenCount > maxTokens,
    evidence: rows.filter(row => row.mandatory).map(row => row.line), ...(foldedScope && { foldedScope }) };
  states.set(snapshot, state);
  return snapshot;
}

export interface CompactSnapshotDiff {
  added: ElementRef[];
  changed: ElementRef[];
  removed: ElementRef[];
  frames: SnapshotDiff[];
  evidence: readonly string[];
}

/** Diffs require the adjacent base and emit protocol-compatible deltas per continuing frame. */
export function diffSnapshots(base: CompactSnapshot, next: CompactSnapshot, baseGeneration?: number): CompactSnapshotDiff {
  const before = states.get(base);
  const after = states.get(next);
  if (baseGeneration === undefined || baseGeneration !== base.document.generation ||
      next.document.generation !== baseGeneration + 1 || documentKey(base.document) !== documentKey(next.document) ||
      !before || !after) throw new RangeError('Invalid snapshot baseGeneration');
  const result: CompactSnapshotDiff = { added: [], changed: [], removed: [], frames: [], evidence: next.evidence };
  const frames = new Map<string, SnapshotDiff>();
  function delta(document: DocumentRef): SnapshotDiff | undefined {
    const key = documentKey(document);
    const previousDoc = before!.documents.get(key);
    const nextDoc = after!.documents.get(key);
    if (!previousDoc || !nextDoc || nextDoc.generation <= previousDoc.generation) return;
    const existing = frames.get(key);
    if (existing) return existing;
    const frame = { document: nextDoc, fromGeneration: previousDoc.generation, upserted: [], removed: [] };
    frames.set(key, frame);
    return frame;
  }
  for (const [ref, entry] of next.refs) {
    const previous = base.refs.get(ref);
    const row = after.rowsByRef.get(ref)!;
    if (!previous || before.keysByRef.get(ref) !== after.keysByRef.get(ref)) result.added.push(entry);
    else {
      const old = before.rowsByRef.get(ref)!.payload!;
      const current = row.payload!;
      if (old.role === current.role && old.name === current.name && old.text === current.text) continue;
      result.changed.push(entry);
    }
    if (row.payload) delta(entry.document)?.upserted.push(row.payload);
  }
  for (const [ref, entry] of base.refs) {
    const current = next.refs.get(ref);
    if (current && before.keysByRef.get(ref) === after.keysByRef.get(ref)) continue;
    result.removed.push(entry);
    delta(entry.document)?.removed.push(entry);
  }
  result.frames = [...frames.values()];
  return result;
}
