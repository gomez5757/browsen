import { createContext, runInContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import * as cdp from '../src/mv3/cdp-session.js';
import { extractFields, readFields } from '../src/mv3/page-fields.js';
import { secretNameSource } from '../src/mv3/redact-sensitive.js';

class FixtureElement {
  ownerDocument?: object;
  parentElement: FixtureElement | null = null;
  previousElementSibling: FixtureElement | null = null;
  nextElementSibling: FixtureElement | null = null;
  children: FixtureElement[] = [];

  constructor(readonly tagName: string, readonly innerText = '', readonly attrs: Record<string, string> = {}) {}

  matches(selector: string): boolean {
    return selector.split(',').some(part => part.startsWith('[')
      ? Object.hasOwn(this.attrs, part.slice(1, -1)) : this.tagName === part.toUpperCase());
  }
  closest(selector: string): FixtureElement | null {
    return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null;
  }
  getClientRects() { return this.attrs.hidden === undefined ? [1] : []; }
  getAttribute(name: string) { return this.attrs[name] ?? null; }
  append(...children: FixtureElement[]) {
    this.children = children;
    children.forEach((child, index) => {
      child.parentElement = this;
      child.previousElementSibling = children[index - 1] ?? null;
      child.nextElementSibling = children[index + 1] ?? null;
    });
  }
}
class FixtureLabel extends FixtureElement {
  constructor(label: string, readonly control: FixtureInput) { super('LABEL', label); }
}
class FixtureInput extends FixtureElement {
  readonly id = '';
  readonly labels = [];
  readonly autocomplete = '';
  constructor(readonly name: string, readonly value: string, readonly type = 'text') { super('INPUT'); }
}
class FixtureCell extends FixtureElement {
  readonly colSpan = 1;
  constructor(tag: string, value: string, readonly cellIndex: number) { super(tag, value); }
}
class FixtureRow extends FixtureElement {
  constructor(readonly rowIndex: number, readonly cells: FixtureCell[]) { super('TR'); this.append(...cells); }
}
class FixtureTable extends FixtureElement {
  constructor(readonly rows: FixtureRow[]) { super('TABLE'); this.append(...rows); }
}

function fixture() {
  const invoice = new FixtureInput('invoice', 'F-123');
  const password = new FixtureInput('', 'never-read', 'password');
  const ariaLabel = new FixtureElement('SPAN', 'Fecha emisión', { id: 'fecha' });
  const ariaValue = new FixtureElement('SPAN', '5-3-26', { 'aria-labelledby': 'fecha' });
  const term = new FixtureElement('DT', 'Base imponible');
  const definition = new FixtureElement('DD', '16,00');
  const definitionList = new FixtureElement('DL');
  definitionList.append(term, definition);
  const labels = new FixtureRow(0, [new FixtureCell('TH', 'Unidad', 0), new FixtureCell('TH', 'Cantidad', 1)]);
  const data = new FixtureRow(1, [new FixtureCell('TD', 'kg', 0), new FixtureCell('TD', '2', 1)]);
  const rowHeader = new FixtureRow(0, [new FixtureCell('TH', 'Saldo', 0), new FixtureCell('TD', '9,00', 1)]);
  const inline = new FixtureElement('P', 'Cód. Postal: 01001');
  const split = new FixtureElement('SPAN', 'Moneda:');
  const sibling = new FixtureElement('SPAN', 'EUR');
  const duplicate = new FixtureElement('P', 'Cód. Postal: 28001');
  const hidden = new FixtureElement('P', 'Oculto: 1', { hidden: '' });
  const root = new FixtureElement('BODY');
  root.append(new FixtureLabel('Número de factura', invoice), invoice, new FixtureLabel('Acceso', password), password,
    ariaLabel, ariaValue, definitionList, new FixtureTable([labels, data]), new FixtureTable([rowHeader]),
    inline, split, sibling, duplicate, hidden);
  const elements: FixtureElement[] = [];
  const collect = (el: FixtureElement) => { elements.push(el); el.children.forEach(collect); };
  collect(root);
  const nodes = elements.filter(el => el.innerText).map(el => ({
    parentElement: el, nodeValue: el.innerText, nextSibling: null,
  }));
  const document = {
    body: root,
    querySelectorAll: (selector: string) => elements.filter(el => el.matches(selector)),
    getElementById: (id: string) => elements.find(el => el.attrs.id === id) ?? null,
    createTreeWalker: () => { const iterator = nodes.values(); return { nextNode: () => iterator.next().value }; },
  };
  for (const element of elements) element.ownerDocument = document;
  const context = createContext({
    document, Element: FixtureElement, HTMLInputElement: FixtureInput, HTMLLabelElement: FixtureLabel,
    HTMLSelectElement: class {}, HTMLTextAreaElement: class {}, HTMLTableCellElement: FixtureCell,
    NodeFilter: { SHOW_TEXT: 4 }, getComputedStyle: () => ({ visibility: 'visible' }),
    self: { origin: 'https://test.example' }, invoice, password, sibling,
  });
  const evaluate = (args: string) => runInContext(
    '(' + cdp.pageFunction(readFields, secretNameSource()) + ')(' + args + ')', context,
  );
  return { evaluate };
}

it('looks up visible forms, definitions, row and column headers, inline text and neighboring values', () => {
  const { evaluate } = fixture();
  const labels = ['NUMERO de factura', 'fecha emision', 'base imponible', 'cantidad', 'saldo', 'moneda',
    'Cód. Postal', 'oculto', null, null, null, 'acceso'];
  expect(evaluate('null,' + JSON.stringify(labels) + ',[8,9,10],invoice,password,sibling')).toEqual([
    'F-123', '5-3-26', '16,00', '2', '9,00', 'EUR', false, null, 'F-123', null, 'EUR', null,
  ]);
  expect(evaluate('null,["Cód. Postal: 01001"],[]')).toEqual([null]);
  expect(evaluate('"https://other.example",["moneda"],[]')).toEqual([null]);
});

afterEach(() => vi.restoreAllMocks());

it('evaluates once per eligible frame and marks matches across frames as ambiguous', async () => {
  const target = { tabId: 7 };
  const origin = 'https://test.example';
  const session: cdp.TabSession = {
    tabId: 7, root: target, target: () => target, children: new Map(), check: () => {},
    remaining: () => Infinity, inflight: new Map(), networkTracked: false, loading: false,
  };
  vi.spyOn(cdp, 'listTabFrames').mockResolvedValue(['main', 'child', 'foreign'].map(id => ({
    frame: { id, url: origin, securityOrigin: id === 'foreign' ? 'https://other.example' : origin }, target, frameKey: '',
  })));
  vi.spyOn(cdp, 'isolatedWorld').mockResolvedValueOnce(1).mockResolvedValueOnce(2);
  const evaluate = vi.spyOn(cdp, 'callPage').mockResolvedValueOnce({ result: { value: ['x', null] } })
    .mockResolvedValueOnce({ result: { value: ['x', 'y'] } });
  await expect(extractFields(session, [{ label: 'x' }, { label: 'y' }])).resolves.toEqual([false, 'y']);
  expect(evaluate).toHaveBeenCalledTimes(2);
  expect(evaluate).toHaveBeenLastCalledWith(target, { executionContextId: 2 }, expect.any(String),
    [{ value: origin }, { value: ['x', 'y'] }, { value: [] }]);
});
