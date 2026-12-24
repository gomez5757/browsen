import { createContext, runInContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import * as cdp from '../src/mv3/cdp-session.js';
import * as tree from '../src/mv3/page-tree.js';
import { extractFields } from '../src/mv3/page-fields.js';
import { toolOp } from '../src/page/tool-op.js';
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
  getRootNode() { return this.ownerDocument; }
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

function fixture(shadow = false) {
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
  const line = new FixtureElement('P', 'NIF: 12345678Z · Correo: ana@ejemplo.es · Contraseña: abc123 · Turno: mañana · tarde');
  const menu = new FixtureElement('NAV');
  menu.append(new FixtureElement('A', 'Correo web'), new FixtureElement('A', 'Pedido'), new FixtureElement('A', 'Muro'));
  const mail = new FixtureInput('email', '');
  const root = new FixtureElement('BODY');
  root.append(new FixtureLabel('Número de factura', invoice), invoice, new FixtureLabel('Acceso', password), password,
    ariaLabel, ariaValue, definitionList, new FixtureTable([labels, data]), new FixtureTable([rowHeader]),
    inline, split, sibling, duplicate, hidden, line, menu, new FixtureLabel('Correo web', mail), mail);
  const elements: FixtureElement[] = [];
  const collect = (el: FixtureElement) => { elements.push(el); el.children.forEach(collect); };
  collect(root);
  const nodes = elements.filter(el => el.innerText).map(el => ({
    parentElement: el, nodeValue: el.innerText, nextSibling: null,
  }));
  // An open shadow root holds its own labels, as web components do, and resolves aria-labelledby ids itself.
  const host = new FixtureElement('X-FIELD');
  if (shadow) {
    const input = new FixtureInput('iban', 'ES7921000813610123456789');
    const inner = [new FixtureLabel('IBAN Shadow', input), input, new FixtureElement('SPAN', 'Titular', { id: 'titular' }),
      new FixtureElement('SPAN', 'Ana Ruiz', { 'aria-labelledby': 'titular' })];
    const shadowRoot = {
      querySelectorAll: (selector: string) => inner.filter(el => el.matches(selector)),
      getElementById: (id: string) => inner.find(el => el.attrs.id === id) ?? null,
    };
    for (const el of inner) el.ownerDocument = shadowRoot;
    Object.assign(host, { shadowRoot });
  }
  const document = {
    body: root,
    querySelectorAll: (selector: string) => selector === '*' ? (shadow ? [host] : []) : elements.filter(el => el.matches(selector)),
    getElementById: (id: string) => elements.find(el => el.attrs.id === id) ?? null,
    createTreeWalker: () => { const iterator = nodes.values(); return { nextNode: () => iterator.next().value }; },
  };
  for (const element of elements) element.ownerDocument = document;
  const account = Object.assign(new FixtureInput('cuenta_destino', 'ES7921000813610123456789'), { ownerDocument: document });
  const named = (name: string) => Object.assign(new FixtureInput(name, 'ES7921000813610123456789'), { ownerDocument: document });
  const [cuentaIban, ibanCuenta, bancaria] = ['cuenta_iban', 'IBAN de la cuenta', 'cuenta_bancaria'].map(named);
  const secretIban = Object.assign(new FixtureInput('cuenta_iban', 'clave-ficticia', 'password'), { ownerDocument: document });
  const context = createContext({
    document, Element: FixtureElement, HTMLInputElement: FixtureInput, HTMLLabelElement: FixtureLabel,
    HTMLSelectElement: class {}, HTMLTextAreaElement: class {}, HTMLTableCellElement: FixtureCell,
    NodeFilter: { SHOW_TEXT: 4 }, getComputedStyle: () => ({ visibility: 'visible' }),
    self: { origin: 'https://test.example' }, invoice, password, sibling, account, cuentaIban, ibanCuenta, bancaria, secretIban,
  });
  const evaluate = (args: string) => runInContext(
    '(' + cdp.pageFunction(toolOp, '6', secretNameSource()) + ')(' + args + ')', context,
  );
  return { evaluate };
}

it('looks up visible forms, definitions, row and column headers, inline text and neighboring values', () => {
  const { evaluate } = fixture();
  const labels = ['NUMERO de factura', 'fecha emision', 'base imponible', 'cantidad', 'saldo', 'moneda',
    'Cód. Postal', 'oculto', null, null, null, 'acceso'];
  // The ref to the password field is withheld (0), so the daemon says SENSITIVE_LABEL instead of MISSING.
  expect(evaluate('null,' + JSON.stringify(labels) + ',[8,9,10],invoice,password,sibling')).toEqual([
    'F-123', '5-3-26', '16,00', '2', '9,00', 'EUR', false, null, 'F-123', 0, 'EUR', null,
  ]);
  expect(evaluate('null,["Cód. Postal: 01001"],[]')).toEqual([null]);
  // Found by the tester on 2026-12-24: several fields on one line came back as one value, or not at all.
  expect(evaluate('null,["nif","correo","contraseña"],[]')).toEqual(['12345678Z', 'ana@ejemplo.es', null]);
  // Found by the final tester on 2026-12-17: a ref withheld for its secret name looked empty (MISSING); 0 tells them apart.
  expect(evaluate('null,[null,null],[0,1],account,invoice')).toEqual([0, 'F-123']);
  // Found by the final tester on 2026-12-17: "Cuenta IBAN" was withheld while "Bank account IBAN" was read.
  expect(evaluate('null,[null,null,null],[0,1,2],cuentaIban,ibanCuenta,bancaria'))
    .toEqual(['ES7921000813610123456789', 'ES7921000813610123456789', 0]);
  // Found by the final tester on 2026-12-17: a ref to a password field labelled "Cuenta IBAN" gave no value and no error.
  expect(evaluate('null,[null],[0],secretIban')).toEqual([0]);
  // Found by the tester on 2026-12-24: a menu link gave the next link as the value of the empty field of the same name.
  expect(evaluate('null,["Correo web","Pedido"],[]')).toEqual([null, null]);
  expect(evaluate('"https://other.example",["moneda"],[]')).toEqual([null]);
});

// Found by the tester on 2026-12-17: a label inside an open shadow root gave MISSING although the ref worked.
it('finds fields by a label or aria-labelledby inside an open shadow root', () => {
  const { evaluate } = fixture(true);
  expect(evaluate('null,["iban shadow","titular"],[]')).toEqual(['ES7921000813610123456789', 'Ana Ruiz']);
});

afterEach(() => vi.restoreAllMocks());

it('evaluates once per eligible frame and marks matches across frames as ambiguous', async () => {
  const target = { tabId: 7 };
  const origin = 'https://test.example';
  const session: cdp.TabSession = {
    tabId: 7, root: target, target: () => target, children: new Map(), check: () => {},
    left: () => Infinity, reqs: new Map(), netOn: false, loading: false,
  };
  vi.spyOn(cdp, 'listTabFrames').mockResolvedValue(['main', 'child', 'foreign'].map(id => ({
    frame: { id, url: origin, securityOrigin: id === 'foreign' ? 'https://other.example' : origin }, target, fk: '',
  })));
  vi.spyOn(cdp, 'isolatedWorld').mockResolvedValueOnce(1).mockResolvedValueOnce(2);
  const evaluate = vi.spyOn(cdp, 'callPage').mockResolvedValueOnce({ result: { value: ['x', null] } })
    .mockResolvedValueOnce({ result: { value: ['x', 'y'] } });
  await expect(extractFields(session, [{ label: 'x' }, { label: 'y' }])).resolves.toEqual([false, 'y']);
  expect(evaluate).toHaveBeenCalledTimes(2);
  expect(evaluate).toHaveBeenLastCalledWith(target, { executionContextId: 2 }, expect.any(String),
    [{ value: origin }, { value: ['x', 'y'] }, { value: [] }]);
});

// Found by the final tester on 2026-12-18: fields in a frame from another origin came back as MISSING, which says nothing.
it('marks refs into a frame from another origin, and labels found nowhere else, without reading that frame', async () => {
  const target = { tabId: 7 };
  const origin = 'https://test.example';
  const session: cdp.TabSession = {
    tabId: 7, root: target, target: () => target, children: new Map(), check: () => {},
    left: () => Infinity, reqs: new Map(), netOn: false, loading: false,
  };
  vi.spyOn(cdp, 'listTabFrames').mockResolvedValue(['main', 'foreign'].map(id => ({
    frame: { id, url: origin, securityOrigin: id === 'foreign' ? 'https://bank.example' : origin }, target, fk: '',
  })));
  vi.spyOn(tree, 'lookupRef').mockReturnValue({ fk: '', frameId: 'foreign', backendNodeId: 16 });
  vi.spyOn(cdp, 'isolatedWorld').mockResolvedValue(1);
  const evaluate = vi.spyOn(cdp, 'callPage').mockResolvedValue({ result: { value: [null, 'Ana', null] } });
  await expect(extractFields(session, [{ ref: 'e16' }, { label: 'Titular' }, { label: 'IBAN principal' }]))
    .resolves.toEqual([1, 'Ana', 1]);
  // Only the main document was read.
  expect(evaluate).toHaveBeenCalledTimes(1);
});
