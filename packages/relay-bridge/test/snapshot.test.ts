import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { SnapshotDiffSchema } from '@browsen/core-protocol';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { captureDom, cleanSnapshot } from '../src/snapshot/cleaner.js';
import type { CapturedNode, FrameDocument } from '../src/snapshot/cleaner.js';
import { buildSnapshot, diffSnapshots, validateRef } from '../src/snapshot/engine.js';

const document: FrameDocument = {
  profileId: 'profile', tabId: 1, frameId: 0, documentId: 'top', generation: 0, origin: 'https://browsen.test',
};
const capture = (children: CapturedNode[], generation = 0) => ({
  document: { ...document, generation }, root: { children },
});
const button = (key: string, name = key): CapturedNode => ({ tag: 'button', key, name });
const fixture = (name: string) => readFileSync(new URL(
  '../../../bench-fixtures/pages/' + name + '.html', import.meta.url,
), 'utf8');

// Minimal DOM for the HTML subset in these fixtures. The shadow fixture runs its
// real custom-element callbacks in a VM against this DOM.
function fixtureDom(html: string, shadowScript?: string): Node {
  const elements = new Map<string, { new(): FixtureElement }>();
  class FixtureElement {
    localName = '';
    nodeType = 1;
    childNodes: (FixtureElement | { nodeType: 3; nodeValue: string })[] = [];
    attributes = new Map<string, string>();
    ownerDocument = { defaultView: null };
    shadowRoot?: FixtureElement;

    get textContent(): string {
      return this.childNodes.map(child => child instanceof FixtureElement ? child.textContent : child.nodeValue).join('');
    }

    get labels(): FixtureElement[] {
      return this.localName === 'input' && this.parent?.localName === 'label' ? [this.parent] : [];
    }

    parent?: FixtureElement;
    getAttribute(name: string) { return this.attributes.get(name) ?? null; }
    hasAttribute(name: string) { return this.attributes.has(name); }
    getRootNode() { return {}; }
    getBoundingClientRect() { return { width: 1, height: 1, top: 0, left: 0, bottom: 1, right: 1 }; }
    addEventListener() {}
    querySelector(selector: string) { return this.childNodes.find(child => child instanceof FixtureElement && child.localName === selector); }

    attachShadow(): FixtureElement {
      this.shadowRoot = new FixtureElement();
      this.shadowRoot.nodeType = 11;
      return this.shadowRoot;
    }

    set innerHTML(value: string) {
      const stack: FixtureElement[] = [this];
      for (const [token] of value.matchAll(/<[^>]+>|[^<]+/gu)) {
        const parent = stack.at(-1)!;
        if (token.startsWith('</')) {
          stack.pop();
        } else if (token.startsWith('<')) {
          const [, tag = '', attributes = ''] = /^<([\w-]+)(.*?)>$/su.exec(token) ?? [];
          const child = new (elements.get(tag) ?? FixtureElement)();
          child.localName = tag;
          child.parent = parent;
          for (const [, name, value] of attributes.matchAll(/([\w-]+)(?:="([^"]*)")?/gu)) {
            child.attributes.set(name!, value ?? '');
          }
          parent.childNodes.push(child);
          if (!['br', 'input'].includes(tag)) stack.push(child);
          if ('connectedCallback' in child && typeof child.connectedCallback === 'function') child.connectedCallback();
        } else parent.childNodes.push({ nodeType: 3, nodeValue: token });
      }
    }
  }
  if (shadowScript) runInNewContext(shadowScript, {
    HTMLElement: FixtureElement,
    customElements: { define: (name: string, ctor: new () => FixtureElement) => elements.set(name, ctor) },
  });
  const root = new FixtureElement();
  root.nodeType = 11;
  root.innerHTML = html;
  return root as unknown as Node;
}

function fromDom(root: Node) {
  let next = 1;
  return captureDom(root, { elementKey: () => String(next++) });
}

describe('snapshot cleaner', () => {
  it('preserves the fixture table columns, blanks, newlines and original currency text', () => {
    const html = fixture('01-table-empty-cells').match(/<table\b[\s\S]*?<\/table>/u)![0];
    const output = buildSnapshot({ document, root: fromDom(fixtureDom(html)) });
    expect(output.text.split('\n').filter(line => line.startsWith('row ')).map(line => JSON.parse(line.slice(4))))
      .toEqual([
        ['Account', 'Name', 'EUR', 'USD', 'JPY', 'KWD'],
        ['00123', 'North\nDivision', '€1.234,56', '', '¥123,456', 'KWD 1.234'],
        ['00045', 'South', '', 'US$12.34', '', ''],
      ]);
  });

  it('walks both open shadow roots from the fixture and names the actual controls', () => {
    const html = fixture('04-shadow-dom');
    const host = html.match(/<shadow-panel><\/shadow-panel>/u)![0];
    const script = html.match(/<script>([\s\S]+?)<\/script>/u)![1]!;
    const output = buildSnapshot({ document, root: fromDom(fixtureDom(host, script)) });
    expect(output.text).toContain('heading "Project"');
    expect(output.text).toContain('@e1 textbox "Project name"');
    expect(output.text).toContain('@e2 button "Save project"');
  });

  it('preserves roles even when ids and classes repeat them', () => {
    const root = fromDom(fixtureDom('<button id="button" class="button">Enviar</button>' +
      '<div role="tab" id="tab" class="tab">Cuenta</div>' +
      '<div role="pestaña" id="pestaña" class="pestaña">Datos</div>'));
    expect(buildSnapshot({ document, root }).text).toContain(
      '@e1 button "Enviar"\n@e2 tab "Cuenta"\n@e3 pestaña "Datos"',
    );
  });

  it('keeps frame identities and never reads an explicitly omitted subtree', () => {
    const embedded = { ...document, frameId: 2, documentId: 'embedded', origin: 'https://other.test', generation: 7 };
    const omitted = { ...embedded, frameId: 3, documentId: 'omitted' };
    const frame = capture([
      { tag: 'iframe', frame: { document: embedded, root: button('save') } },
      { tag: 'iframe', frame: { document: omitted, status: 'omitted_cross_origin', root: button('private') } },
    ]);
    const tree = cleanSnapshot(frame);
    expect(tree.children[0]?.children[0]?.children[0]?.document).toEqual(embedded);
    const result = buildSnapshot(frame);
    expect(result.refs.get('@e1')?.document).toMatchObject({ frameId: 2, documentId: 'embedded', generation: 7 });
    expect(result.text).toContain('origin="https://other.test" omitted_cross_origin');
    expect(result.text).not.toContain('private');
    expect(() => validateRef('@e1', result, document)).toThrow(expect.objectContaining({ code: 'STALE_REF' }));
  });

  it('preserves every position and literal newline in generated rows', () => {
    fc.assert(fc.property(fc.array(fc.oneof(fc.constant(''), fc.string()), { minLength: 1, maxLength: 30 }), values => {
      const source = capture([{
        tag: 'tr', children: values.map(value => ({
          tag: 'td', children: value.split('\n').flatMap((part, index) => index ? [{ tag: 'br' }, { text: part }] : [{ text: part }]),
        })),
      }]);
      const row = buildSnapshot(source).text.split('\n').find(line => line.startsWith('row '));
      expect(JSON.parse(row!.slice(4))).toEqual(values);
    }));
  });
});

describe('compact snapshot engine', () => {
  it('retains stable refs across reordering and emits only added, changed and removed entries', () => {
    const base = buildSnapshot(capture([button('a'), button('b'), button('c')]));
    const next = buildSnapshot(capture([button('c'), button('d'), button('a', 'Enviar')], 1), { previous: base });
    const delta = diffSnapshots(base, next, 0);
    expect(delta.added.map(ref => ref.ref)).toEqual(['@e4']);
    expect(delta.changed.map(ref => ref.ref)).toEqual(['@e1']);
    expect(delta.removed.map(ref => ref.ref)).toEqual(['@e2']);
    expect(SnapshotDiffSchema.parse(delta.frames[0]).upserted).toHaveLength(2);
    expect(() => diffSnapshots(base, next)).toThrow(/baseGeneration/u);
    expect(() => diffSnapshots(base, next, 1)).toThrow(/baseGeneration/u);
    expect(() => diffSnapshots(base, buildSnapshot(capture([], 2)), 0)).toThrow(/baseGeneration/u);
  });

  it('emits wire deltas when a continuing frame gains its first ref or loses its last', () => {
    const base = buildSnapshot(capture([]));
    const next = buildSnapshot(capture([button('received')], 1), { previous: base });
    const end = buildSnapshot(capture([], 2), { previous: next });
    expect(SnapshotDiffSchema.parse(diffSnapshots(base, next, 0).frames[0]).upserted).toHaveLength(1);
    expect(SnapshotDiffSchema.parse(diffSnapshots(next, end, 1).frames[0]).removed).toHaveLength(1);
  });

  it('rejects any stale identity component or forged ref and scopes the live subtree', () => {
    const source = capture([{ role: 'tab', key: 'tab', name: 'Cuenta', children: [button('save')] }, button('back')]);
    const snapshot = buildSnapshot(source);
    const ref = validateRef('@e1', snapshot, document);
    for (const change of [{ generation: 1 }, { documentId: 'new' }, { frameId: 1 }, { tabId: 2 }, { profileId: 'other' }]) {
      expect(() => validateRef(ref, snapshot, { ...document, ...change })).toThrow(expect.objectContaining({ code: 'STALE_REF' }));
    }
    expect(() => validateRef({ ...ref, document: { ...ref.document, generation: 1 } }, snapshot, document))
      .toThrow(expect.objectContaining({ code: 'STALE_REF' }));
    const scoped = buildSnapshot(source, { previous: snapshot, scope: '@e1' });
    expect([...scoped.refs.keys()]).toEqual(['@e1', '@e2']);
    expect(() => buildSnapshot(capture([], 1), { previous: snapshot, scope: '@e1' })).toThrow(/different document generation/u);
  });

  it('shows viewport controls and retains errors hidden by CSS or outside the viewport', () => {
    const source = capture([
      { ...button('outside'), inViewport: false, error: 'missing range' },
      { ...button('hidden'), hidden: true, children: [{ ...button('hidden child'), error: 'missing key' }] },
      button('inside'),
    ]);
    const output = buildSnapshot(source, { viewportOnly: true });
    expect(output.refs.size).toBe(1);
    expect(output.text).toContain('"inside"');
    expect(output.text).toContain('missing range');
    expect(output.text).toContain('missing key');
    expect(output.text).not.toContain('"hidden child"');
  });

  it('renders three ranked samples and expands the remaining 47 items', () => {
    const source = capture([{
      tag: 'ul', children: Array.from({ length: 50 }, (_, index) => ({
        tag: 'li', children: [button(String(index), 'Product ' + index)],
      })),
    }]);
    const output = buildSnapshot(source);
    expect([...output.refs.keys()]).toEqual(['@e1', '@e2', '@e3']);
    expect(output.text).toContain('50 items · 3 samples · template "listitem button" · +47 items -> scope @s1');
    const expanded = buildSnapshot(source, { previous: output, scope: '@s1' });
    expect(expanded.refs.size).toBe(47);
    expect(expanded.text).toContain('@e50 button "Product 49"');
    expect(expanded.text).not.toContain('"Product 2"');
  });

  it('folds secondary rows into an expandable scope while prioritising controls', () => {
    const source = capture([...Array.from({ length: 20 }, (_, i) => ({ text: 'Secondary item ' + i + ' '.repeat(30) })),
      button('primary')]);
    const output = buildSnapshot(source, { maxTokens: 14, countTokens: text => text.split(/\s+/u).length });
    expect(output.text).toContain('@e1 button "primary"');
    expect(output.text).toMatch(/scope @s\d+/u);
    expect(output.budgetExceeded).toBe(false);
    const scope = output.text.match(/scope (@s\d+)/u)![1]! as `@s${number}`;
    const expanded = buildSnapshot(source, { previous: output, scope });
    expect(expanded.text).toContain('Secondary item 19');
    expect(expanded.text).not.toContain('primary');
  });

  it('keeps a scope available when the budget only fits mandatory evidence', () => {
    const source = capture([button('save')]);
    const maxTokens = buildSnapshot(capture([])).tokenCount;
    const output = buildSnapshot(source, { maxTokens });
    expect(output.text).toBe(output.evidence.join('\n'));
    expect(output.budgetExceeded).toBe(false);
    expect(output.foldedScope).toBeDefined();
    expect(buildSnapshot(source, { previous: output, scope: output.foldedScope! }).text)
      .toContain('@e1 button "save"');
  });

  it('keeps mandatory evidence for generated budgets even when the evidence alone exceeds the limit', () => {
    fc.assert(fc.property(fc.nat({ max: 400 }), fc.string(), (maxTokens, error) => {
      const coverage = { state: 'partial', observedCount: 4 } as const;
      const source = capture([{
        tag: 'ul', coverage, children: Array.from({ length: 15 }, (_, i) => ({
          tag: 'li', error: i === 14 ? error : 'pending', children: [button(String(i))],
        })),
      }]);
      const output = buildSnapshot(source, { maxTokens });
      expect(output.text).toContain('[error ' + JSON.stringify(error) + ']');
      expect(output.text).toContain('[coverage ' + JSON.stringify(coverage) + ']');
      expect(output.budgetExceeded).toBe(output.tokenCount > maxTokens);
      if (output.budgetExceeded) expect(output.refs.size).toBe(0);
    }));
  });

  it('keeps identities and an empty diff under generated reorderings', () => {
    fc.assert(fc.property(fc.uniqueArray(fc.nat(), { maxLength: 24 }), values => {
      const items = values.map(value => button(String(value)));
      const base = buildSnapshot(capture(items));
      const next = buildSnapshot(capture([...items].reverse(), 1), { previous: base });
      expect(diffSnapshots(base, next, 0)).toMatchObject({ added: [], changed: [], removed: [], frames: [] });
      for (const [ref, entry] of base.refs) {
        expect(next.refs.get(ref)?.document.generation).toBe(1);
        expect(() => validateRef(entry, next, next.document)).toThrow(expect.objectContaining({ code: 'STALE_REF' }));
      }
    }));
  });
});
