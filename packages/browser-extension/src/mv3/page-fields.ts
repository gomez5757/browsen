import { callPage, domObject, isolatedWorld, listTabFrames, pageFunction, releaseObject, type TabSession } from './cdp-session.js';
import { lookupRef } from './page-tree.js';
import { secretNameSource } from './redact-sensitive.js';

type Selector = { label: string } | { ref: string };
type Candidate = string | null | false;

// Serialized into the isolated world. A false result marks multiple visible matches.
export function readFields(
  isSecret: (name: string) => boolean, origin: string | null | undefined, labels: (string | null)[], refIndexes: number[], ...refs: Node[]
): Candidate[] {
  const result: Candidate[] = labels.map(() => null);
  // chrome.debugger drops a top-level null argument, so the main frame's origin arrives as undefined.
  if (typeof origin === 'string' && self.origin !== origin) return result;
  const clean = (text: string) => text.replace(/\s+/g, ' ').trim();
  const key = (text: string) => clean(text).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s*:\s*$/, '');
  const text = (element: Element) => (element as HTMLElement).innerText ?? element.textContent ?? '';
  // Background tabs in a collapsed group may have no layout boxes, so only styles decide, as in page-read.ts.
  const visible = (el: Element) => {
    if (el.closest('script,style,template,[hidden]')) return false;
    for (let node: Element | null = el; node; node = node.parentElement) {
      const { display, visibility, opacity } = getComputedStyle(node);
      if (display === 'none' || visibility === 'hidden' || visibility === 'collapse' || opacity === '0') return false;
    }
    return true;
  };
  // Document IDs must reach the daemon for validation. Keep the table reader's other secret-name protections.
  const secret = (name: string) => isSecret(name.replace(/([a-z0-9])([A-Z])|_/g, '$1 $2')
    .replace(/\b(?:iban|dni|nie|nif)\b/gi, ''));
  const ariaLabels = (el: Element) => (el.getAttribute('aria-labelledby') ?? '').split(/\s+/)
    .map(id => document.getElementById(id)).filter(el => el !== null);
  const read = (el: Element): string => {
    if (!visible(el)) return '';
    const previous = el.previousElementSibling;
    if (previous && (previous.matches('label,dt,th') || text(previous).trimEnd().endsWith(':')) &&
        secret(key(text(previous)))) return '';
    if (ariaLabels(el).map(text).some(secret) || secret(el.getAttribute('aria-label') ?? '')) return '';
    if (el instanceof HTMLLabelElement && el.control) return read(el.control);
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
      if (/^(?:password|hidden|file)$/i.test(el.type) ||
          [el.name, el.id, el.autocomplete, ...Array.from(el.labels ?? [], text)].some(secret)) return '';
      return el instanceof HTMLSelectElement ? el.selectedOptions[0]?.text ?? '' : el.value;
    }
    return text(el);
  };
  const matches = new Map<string, Map<Node, string>>();
  for (const label of labels) if (label !== null) matches.set(key(label), new Map());
  const add = (name: string, node: Node, value: string) => {
    const records = matches.get(name);
    const raw = clean(value);
    if (records && records.size < 2 && raw && !secret(name)) records.set(node, raw.slice(0, 1000));
  };
  const associated = new Set<Element>();
  if (matches.size) {
    for (const label of document.querySelectorAll<HTMLLabelElement>('label')) {
      if (!label.control) continue;
      associated.add(label);
      if (visible(label)) add(key(text(label)), label.control, read(label.control));
    }
    for (const el of document.querySelectorAll('[aria-labelledby]')) {
      const sources = ariaLabels(el).filter(visible);
      for (const label of sources) associated.add(label);
      const name = key(sources.map(text).join(' '));
      if (matches.has(name)) add(name, el, read(el));
    }
    for (const label of document.querySelectorAll('dt,th')) {
      if (!visible(label)) continue;
      const name = key(text(label));
      if (!matches.has(name)) continue;
      associated.add(label);
      const next = label.nextElementSibling;
      if (next?.matches(label.tagName === 'DT' ? 'dd' : 'td') &&
          (label.tagName === 'DT' || label.getAttribute('scope') !== 'col')) add(name, next, read(next));
      else if (label instanceof HTMLTableCellElement && label.getAttribute('scope') !== 'row') {
        const row = label.parentElement;
        const table = label.closest('table');
        if (!table || !row) continue;
        const column = Array.from(row.children).slice(0, label.cellIndex)
          .reduce((sum, cell) => sum + (cell instanceof HTMLTableCellElement ? cell.colSpan : 0), 0);
        for (const dataRow of Array.from(table.rows).slice((row as HTMLTableRowElement).rowIndex + 1)) {
          let offset = 0;
          const cell = Array.from(dataRow.cells).find(cell => (offset += cell.colSpan) > column);
          if (cell?.tagName === 'TD') add(name, cell, read(cell));
        }
      }
    }
    const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || associated.has(parent) || associated.has(parent.closest('label,dt,th') ?? parent) ||
          parent.closest('textarea,select,script,style,template')) continue;
      const raw = node.nodeValue ?? '';
      const colon = raw.indexOf(':');
      const name = key(colon < 0 ? raw : raw.slice(0, colon));
      if (!matches.has(name) || !visible(parent)) continue;
      const inline = colon < 0 ? '' : clean(raw.slice(colon + 1));
      if (inline) add(name, parent, inline);
      else {
        let next = node.nextSibling;
        while (next && next.nodeType !== 1 && !next.textContent?.trim()) next = next.nextSibling;
        const sibling = next instanceof Element ? next : key(text(parent)) === name ? parent.nextElementSibling : null;
        if (sibling) add(name, sibling, read(sibling));
      }
    }
    labels.forEach((label, index) => {
      if (label === null) return;
      const found = matches.get(key(label));
      result[index] = found && found.size > 1 ? false : found?.values().next().value ?? null;
    });
  }
  refs.forEach((node, index) => {
    const el = node instanceof Element ? node : node.parentElement;
    if (el?.ownerDocument === document) result[refIndexes[index]!] = clean(read(el)).slice(0, 1000) || null;
  });
  return result;
}

const READER = pageFunction(readFields, secretNameSource());

export async function extractFields(session: TabSession, selectors: Selector[]): Promise<Candidate[]> {
  const frames = await listTabFrames(session);
  const main = frames[0]?.frame;
  if (!main) throw new Error('FIELD_LOOKUP_FAILED');
  const mainOrigin = main.securityOrigin ?? new URL(main.url).origin;
  const labels = selectors.map(selector => 'label' in selector ? selector.label : null);
  const refs = selectors.map(selector => {
    if ('ref' in selector) {
      try { return lookupRef(session.tabId, selector.ref); } catch { /* A stale ref has no match. */ }
    }
    return undefined;
  });
  const results: Candidate[] = selectors.map(() => null);
  for (const { frame, target, frameKey } of frames) {
    session.check();
    if (frame !== main && (mainOrigin === 'null' ||
        (frame.securityOrigin !== undefined && frame.securityOrigin !== mainOrigin))) continue;
    const objects: string[] = [];
    try {
      const contextId = await isolatedWorld(target, frame.id, 'browsen-data');
      const indexes: number[] = [];
      for (const [index, ref] of refs.entries()) {
        if (!ref || ref.frameKey !== frameKey || (ref.frameId ?? main.id) !== frame.id ||
            (ref.loaderId && ref.loaderId !== frame.loaderId)) continue;
        const object = await domObject(target, ref.backendNodeId, contextId).catch(() => undefined);
        if (object) { indexes.push(index); objects.push(object); }
      }
      const response = await callPage<Candidate[]>(target, { executionContextId: contextId }, READER, [
        { value: frame === main ? null : mainOrigin }, { value: labels }, { value: indexes },
        ...objects.map(objectId => ({ objectId })),
      ]);
      if (!response.result?.value || response.exceptionDetails) throw new Error('FIELD_LOOKUP_FAILED');
      for (const [index, candidate] of response.result.value.entries()) {
        if (candidate !== null) results[index] = results[index] === null ? candidate : false;
      }
    } catch {
      session.check();
      if (frame === main) throw new Error('FIELD_LOOKUP_FAILED');
      // Child frames can disappear during navigation.
    } finally {
      await Promise.all(objects.map(object => releaseObject(target, object)));
    }
  }
  return results;
}
