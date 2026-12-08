import type { Coverage, DocumentRef } from '@browsen/core-protocol';

export interface FrameDocument extends DocumentRef {
  origin: string;
}

/** Driver input. Element keys persist across captures within one document. */
export interface CapturedNode {
  key?: string;
  tag?: string;
  role?: string;
  name?: string;
  text?: string;
  children?: readonly CapturedNode[];
  shadow?: readonly CapturedNode[];
  frame?: CapturedFrame;
  inViewport?: boolean;
  hidden?: boolean;
  interactive?: boolean;
  error?: string;
  coverage?: Coverage;
  colSpan?: number;
  rowSpan?: number;
}

export interface CapturedFrame {
  document: FrameDocument;
  root?: CapturedNode;
  status?: 'omitted_cross_origin';
}

export interface CleanNode {
  document: FrameDocument;
  key?: string;
  role: string;
  name?: string;
  text?: string;
  cells?: readonly string[];
  interactive: boolean;
  inViewport: boolean;
  children: CleanNode[];
  error?: string;
  coverage?: Coverage;
  frameStatus?: 'captured' | 'omitted_cross_origin' | 'unavailable';
}

const ignoredTags = new Set(['head', 'script', 'style', 'template', 'noscript']);
const implicitRoles: ReadonlyMap<string, string> = new Map(Object.entries({
  a: 'link', button: 'button', input: 'textbox', textarea: 'textbox', select: 'combobox',
  summary: 'button', h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading',
  h5: 'heading', h6: 'heading', ul: 'list', ol: 'list', li: 'listitem',
  table: 'table', tr: 'row', th: 'columnheader', td: 'cell', iframe: 'frame', br: 'linebreak',
}));
const interactiveRoles = new Set([
  'link', 'button', 'textbox', 'searchbox', 'checkbox', 'radio', 'switch', 'combobox',
  'listbox', 'option', 'tab', 'pestaña', 'slider', 'spinbutton', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'treeitem',
]);

function tagOf(node: CapturedNode): string | undefined {
  return node.tag?.toLowerCase();
}

function contentOf(node: CapturedNode): readonly CapturedNode[] {
  return node.shadow ?? node.children ?? [];
}

function textOf(node: CapturedNode): string {
  if (node.hidden || ignoredTags.has(tagOf(node) ?? '')) return '';
  if (tagOf(node) === 'br') return '\n';
  return (node.text ?? '') + contentOf(node).map(textOf).join('');
}

const cellRoles = new Set(['cell', 'gridcell', 'columnheader', 'rowheader']);
const rowGroupTags = new Set(['thead', 'tbody', 'tfoot']);

class TableRows {
  private readonly occupiedUntil = new Map<number, number>();
  private row = 0;

  read(node: CapturedNode): string[] {
    const row = ++this.row;
    const cells: string[] = [];
    for (const [column, end] of this.occupiedUntil) {
      if (end <= row) this.occupiedUntil.delete(column);
      else cells[column] = '';
    }
    let column = 0;
    for (const child of contentOf(node)) {
      const tag = tagOf(child);
      if (tag !== 'td' && tag !== 'th' && !cellRoles.has(child.role ?? '')) continue;
      const width = span(child.colSpan, 1, 1000);
      const height = span(child.rowSpan, 0, 65534);
      // Store text only at the cell's origin. Covered slots are blank.
      let offset = 0;
      while (offset < width) {
        if (this.occupiedUntil.has(column + offset)) {
          column += offset + 1;
          offset = 0;
        } else offset++;
      }
      cells[column] = textOf(child);
      for (let offset = 0; offset < width; offset++) {
        if (offset > 0) cells[column + offset] = '';
        if (height !== 1) this.occupiedUntil.set(column + offset, height === 0 ? Infinity : row + height);
      }
      column += width;
    }
    return Array.from(cells, value => value ?? '');
  }
}

function span(value: number | undefined, min: number, max: number): number {
  return value !== undefined && Number.isInteger(value) && value >= min ? Math.min(value, max) : 1;
}

function cleanNode(node: CapturedNode, document: FrameDocument, parentHidden = false, table?: TableRows): CleanNode[] {
  const tag = tagOf(node);
  if (tag && ignoredTags.has(tag)) return [];
  const hidden = parentHidden || !!node.hidden;
  const role = node.role ?? implicitRoles.get(tag ?? '') ?? (tag ? 'group' : 'text');
  if (tag === 'table' || role === 'table' || role === 'grid' || role === 'treegrid' ||
    rowGroupTags.has(tag ?? '') || role === 'rowgroup') table = new TableRows();
  const isRow = tag === 'tr' || role === 'row';
  const cells = !hidden && isRow ? (table ?? new TableRows()).read(node) : undefined;
  const children = contentOf(node).flatMap(child => cleanNode(child, document, hidden, isRow ? undefined : table));
  const interactive = !hidden && (node.interactive ?? interactiveRoles.has(role));
  const clean: CleanNode = {
    document, role, interactive, inViewport: !hidden && node.inViewport !== false, children,
    ...(node.key !== undefined && { key: node.key }),
    ...(node.error !== undefined && { error: node.error }),
    ...(node.coverage !== undefined && { coverage: node.coverage }),
  };
  if (node.frame) children.push(cleanFrame(node.frame, hidden));
  if (hidden) return node.error !== undefined || node.coverage !== undefined ? [clean] : children;
  if (cells?.length) clean.cells = cells;
  const text = tag === 'br' ? '\n' : node.text;
  if (text !== undefined) clean.text = text;
  const name = node.name ?? (interactive || role === 'heading' ? textOf(node).trim() : undefined);
  if (name !== undefined) clean.name = name;
  return [clean];
}

/** The driver supplies verified frame identities and decides which documents it may capture. */
export function cleanSnapshot(frame: CapturedFrame): CleanNode {
  return cleanFrame(frame, false);
}

function cleanFrame(frame: CapturedFrame, hidden: boolean): CleanNode {
  const frameStatus = frame.status ?? (frame.root ? 'captured' : 'unavailable');
  return {
    document: frame.document, role: 'frame', interactive: false, inViewport: !hidden, frameStatus,
    children: frameStatus === 'captured' && frame.root ? cleanNode(frame.root, frame.document, hidden) : [],
  };
}

export interface DomCaptureOptions {
  elementKey(element: Element): string;
  resolveFrame?(element: HTMLIFrameElement): CapturedFrame | undefined;
}

const inputRoles: ReadonlyMap<string, string> = new Map(Object.entries({
  checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton',
  button: 'button', submit: 'button', reset: 'button', search: 'searchbox', image: 'button',
}));

/** Captures the composed DOM without reading input values or accessing iframe documents. */
export function captureDom(root: Node, options: DomCaptureOptions): CapturedNode {
  if (root.nodeType === 3) return { text: root.nodeValue ?? '' };
  if (root.nodeType !== 1) return { children: captureChildren(root, options) };
  const element = root as HTMLElement;
  const tag = element.localName;
  if (ignoredTags.has(tag)) return { tag };
  const view = element.ownerDocument.defaultView;
  const style = view?.getComputedStyle(element);
  const hidden = element.hasAttribute('hidden') || element.getAttribute('aria-hidden') === 'true' ||
    style?.display === 'none' || style?.visibility === 'hidden' ||
    (tag === 'input' && (element as HTMLInputElement).type === 'hidden');
  const rect = element.getBoundingClientRect();
  const inViewport = !view || (rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 &&
    rect.top < view.innerHeight && rect.left < view.innerWidth);
  const explicitRole = element.getAttribute('role')?.trim().split(/\s+/u)[0];
  let role = explicitRole || undefined;
  if (!role && tag === 'input') role = inputRoles.get((element as HTMLInputElement).type) ?? 'textbox';
  if (!role && tag === 'a' && !element.hasAttribute('href')) role = 'group';
  if (!role && tag === 'th' && element.getAttribute('scope') === 'row') role = 'rowheader';
  if (!role && tag === 'select' && ((element as HTMLSelectElement).multiple || (element as HTMLSelectElement).size > 1)) role = 'listbox';
  if (!role && element.isContentEditable && !element.parentElement?.isContentEditable) role = 'textbox';
  const name = accessibleName(element);
  const frame = tag === 'iframe' ? options.resolveFrame?.(element as HTMLIFrameElement) : undefined;
  const result: CapturedNode = {
    key: options.elementKey(element), tag, inViewport, hidden,
    ...(role && { role }), ...(name !== undefined && { name }), ...(frame && { frame }),
  };
  if (tag === 'td' || tag === 'th') {
    const cell = element as HTMLTableCellElement;
    result.colSpan = cell.colSpan ?? spanAttribute(element, 'colspan');
    result.rowSpan = cell.rowSpan ?? spanAttribute(element, 'rowspan');
  } else if (role && cellRoles.has(role)) {
    result.colSpan = spanAttribute(element, 'aria-colspan');
    result.rowSpan = spanAttribute(element, 'aria-rowspan');
  }
  if (tag === 'iframe' && !frame) result.error = 'iframe_metadata_unavailable';
  if (element.shadowRoot) result.shadow = captureChildren(element.shadowRoot, options);
  else if (tag === 'slot') {
    const assigned = (element as HTMLSlotElement).assignedNodes({ flatten: true });
    result.children = assigned.length ? assigned.map(node => captureDom(node, options)) : captureChildren(element, options);
  } else result.children = captureChildren(element, options);
  return result;
}

function spanAttribute(element: Element, attribute: string): number {
  const raw = element.getAttribute(attribute)?.trim();
  return raw && /^\d+$/.test(raw) ? Number(raw) : 1;
}

function captureChildren(node: Node, options: DomCaptureOptions): CapturedNode[] {
  return Array.from(node.childNodes, child => captureDom(child, options));
}

function accessibleName(element: HTMLElement): string | undefined {
  const root = element.getRootNode() as Document | ShadowRoot;
  const labelledBy = element.getAttribute('aria-labelledby')?.trim().split(/\s+/u);
  const labels = labelledBy?.map(id => root.getElementById?.(id)?.textContent?.trim()).filter(Boolean);
  if (labels?.length) return labels.join(' ');
  const label = element.getAttribute('aria-label');
  if (label?.trim()) return label.trim();
  const nativeLabels = (element as HTMLInputElement).labels;
  if (nativeLabels?.length) return Array.from(nativeLabels, item => item.textContent.trim()).join(' ');
  return element.getAttribute('alt') ?? element.getAttribute('title') ?? undefined;
}
