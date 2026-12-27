import { describe, expect, it } from 'vitest';
import { optionRisk } from '../src/mv3/run-steps.js';
import { defaultButton, selectOption, shownText, submission } from '../src/page/steps.js';
import { toolOp } from '../src/page/tool-op.js';
import { el, onPage, type El } from './mini-dom.js';

const HAND = { style: 'cursor:pointer' };
/** What Browsen makes of the words on an element: '' lets the click through. */
const risk = (target: El) => optionRisk((onPage(shownText, target) as string).split('\0')[0]!);
const page = (...children: El[]) => el('body', {}, el('main', { role: 'main' }, ...children));

describe('any element that can be pressed, found by the tester on 2026-12-25', () => {
  it.each(['li', 'p', 'h3', 'td', 'strong', 'article', 'span', 'div'])('asks before pressing "Pagar 99 €" in a %s', tag => {
    const target = el(tag, {}, 'Pagar 99 €');
    page(el('section', {}, 'Tu cesta', target));
    expect(risk(target)).toBe('delicate');
  });

  it.each(['tab', 'treeitem', 'listitem', 'gridcell'])('asks before pressing "Eliminar todo" with the role %s', role => {
    const target = el('div', { role }, 'Eliminar todo');
    page(target);
    expect(risk(target)).toBe('delicate');
  });

  it('asks before pressing a picture that says what it does', () => {
    const target = el('img', { alt: 'Comprar' });
    page(target);
    expect(risk(target)).toBe('delicate');
  });

  it('asks before pressing a paragraph that the page shows as something to press, whatever its words', () => {
    const target = el('p', HAND, 'Continuar y pagar la factura de marzo ahora mismo');
    page(target);
    expect(risk(target)).toBe('delicate');
  });

  it('leaves a mail, a tab of payments and an order in a list alone', () => {
    const subject = el('span', {}, 'Confirma tu cuenta antes del viernes o la perderás');
    const mail = el('tr', { role: 'row', ...HAND }, el('td', {}, 'Banco'), el('td', {}, subject)), cell = mail.kids[1]!;
    const tab = el('div', { role: 'tab' }, 'Pagos'), order = el('li', HAND, 'Pedido 12'), told = el('p', {}, 'Ana: enviar mañana');
    page(el('table', {}, mail), tab, order, told);
    for (const target of [mail, cell, subject, tab, order, told]) expect(risk(target), target.innerText).toBe('');
  });

  it('does not take the page around for the thing pressed', () => {
    const target = el('p', {}, 'Hola');
    page(target, el('p', {}, 'Pagar'));
    expect(onPage(shownText, target)).toBe('\u2800Hola');
  });

  it('leaves a label that only picks or fills something alone', () => {
    const check = el('input', { type: 'checkbox' }), label = el('label', {}, check, 'Enviarme ofertas');
    label.control = check;
    page(el('form', {}, label));
    expect(risk(label)).toBe('');
  });
});

describe('a loose box that acts when it is ticked', () => {
  const loose = (text: string, holder = 'div') => {
    const check = el('input', { type: 'checkbox' }), label = el('label', {}, check, text);
    label.control = check;
    page(el(holder, {}, label));
    return check;
  };
  it('asks when its words are delicate, on the box and on its label', () => {
    const check = loose('Activar pago automático');
    expect(risk(check)).toBe('delicate');
    expect(risk(check.parentElement!)).toBe('delicate');
    const custom = el('div', { role: 'checkbox', 'aria-label': 'Activar pago automático' });
    page(custom);
    expect(risk(custom)).toBe('delicate');
  });
  it('leaves it alone in a form, in a list to pick from, or with plain words', () => {
    expect(risk(loose('Activar pago automático', 'form'))).toBe('');
    expect(risk(loose('Ana: enviar mañana', 'li'))).toBe('');
    expect(risk(loose('Modo oscuro'))).toBe('');
  });
});

describe('a button whose hidden name says something else', () => {
  const seen = (target: El) => { page(target); return onPage(shownText, target); };
  it('tells that the words on it are not its name', () => {
    expect(seen(el('button', { 'aria-label': 'Ver saldo' }, 'Seguir con 500 euros'))).toBe('Seguir con 500 euros\0\x001');
    expect(seen(el('button', { 'aria-label': 'Ver saldo de la cuenta' }, 'Ver saldo'))).toBe('Ver saldo');
    expect(seen(el('button', { 'aria-label': 'Cerrar' }, '×'))).toBe('×');
    expect(seen(el('button', {}, 'Ver saldo'))).toBe('Ver saldo');
  });
  it('reads a long button instead of dropping it', () => {
    const target = el('button', { 'aria-label': 'Ver saldo' }, 'Pagar 900 € a la cuenta de Comercial Inventada del Norte, sociedad limitada, por la factura de marzo');
    page(target);
    expect(risk(target)).toBe('delicate');
  });
  it('still drops the long text of a plain box', () => {
    expect(seen(el('div', {}, 'Aquí puedes pagar. '.repeat(8)))).toBe('');
  });
});

// Found by the tester on 2026-12-25: only "pago automático" and "renovación automática", in the singular, were known.
describe('payments that repeat on their own', () => {
  it.each(['Activar los pagos automáticos', 'Activar cobro automático', 'Pagos automáticos', 'Permito cargos automáticos', 'Recarga automática', 'Débitos automáticos', 'Activar compras automáticas',
    'Renovaciones automáticas', 'Renovar automáticamente', 'Ver y activar pagos automáticos', 'Enable automatic payments', 'Auto-pay', 'Turn on auto top-up', 'Auto-renewal', 'Automatic renewals', 'Renew automatically',
    'Ativar pagamentos automáticos', 'Cobrança automática', 'Renovação automática', 'Activer les paiements automatiques', 'Prélèvement automatique', 'Renouvellement automatique',
    'Automatische Zahlungen aktivieren', 'Automatische Verlängerung', 'Automatisch verlängern', 'Attiva i pagamenti automatici', 'Addebito automatico', 'Ricariche automatiche'])('asks before %s', name => {
    expect(optionRisk(name)).toBe('delicate');
  });
  it.each(['Ver pagos automáticos', 'Ver los pagos automáticos', 'Ver todos mis cobros automáticos', 'Ir a pagos automáticos', 'Historial de recargas automáticas', 'View automatic payments', 'See your auto-renewals',
    'Automatic payments history', 'Ver pagamentos automáticos', 'Voir les prélèvements automatiques', 'Automatische Zahlungen anzeigen', 'Visualizza i pagamenti automatici',
    'Guardado automático', 'Activar actualizaciones automáticas', 'Automatic updates', 'Automatische Updates', 'Traducción automática'])('goes to %s without asking', name => {
    expect(optionRisk(name)).toBe('');
  });
});

describe('Enter in a chat', () => {
  const enter = (target: El) => { const button = onPage(defaultButton, target); return onPage(submission, target, true, false, false, 'Enter', 'Enter', !!button); };
  it('sends from a plain field with a Send button beside it', () => {
    const field = el('input', { placeholder: 'Escribe aquí' });
    page(el('div', {}, field, el('button', {}, 'Enviar')));
    expect(enter(field)).toBe(true);
  });
  it('sends from a low editable box called "Aa", also from a line inside it', () => {
    const line = el('p'), box = el('div', { contenteditable: 'true', 'aria-label': 'Aa' }, line);
    page(el('div', {}, box));
    expect(enter(box)).toBe(true);
    expect(enter(line)).toBe(true);
    box.height = 400;
    expect(enter(box)).toBe(false);
  });
  it('does nothing of the kind in a search box, a tall note or a field among others', () => {
    const search = el('input', { type: 'search' }), named = el('input', { placeholder: 'Buscar mensajes' });
    page(el('div', {}, search, el('button', {}, 'Enviar')), el('div', {}, named, el('button', {}, 'Enviar')));
    expect(enter(search)).toBe(false);
    expect(enter(named)).toBe(false);
    const city = el('input', { placeholder: 'Ciudad' });
    page(el('div', {}, city, el('input', { placeholder: 'Calle' }), el('button', {}, 'Enviar')));
    expect(enter(city)).toBe(false);
  });
});

describe('a field that sends as it changes or is left', () => {
  const field = (attributes: Record<string, string>) => {
    const input = el('input', { 'aria-label': 'Cantidad', ...attributes });
    input.form = el('form', {}, input);
    return input;
  };
  it.each([{ onblur: 'this.form.submit()' }, { onchange: 'enviarPedido()' }, { onfocusout: 'pagar (this.value)' }, { oninput: 'placeOrder()' }])('asks before filling it in: %o', attributes => {
    expect(optionRisk(String((onPage(selectOption, field(attributes), '3', true) as { selected?: string }).selected))).toBe('delicate');
  });
  it.each([{ onblur: 'validate(this)' }, { onchange: 'sendBeacon("x")' }, { oninput: 'setBorder(1);reorder()' }, { onblur: 'event.stopPropagation()' }])('leaves other handlers alone: %o', attributes => {
    expect(onPage(selectOption, field(attributes), '3', true)).toMatchObject({ ok: false, error: 'NOT_A_SELECT' });
  });
  it('knows it when typing too', () => {
    expect(onPage(toolOp, field({ onblur: 'this.form.submit()' }), 18, false)).toEqual(['Enviar «Cantidad»']);
  });
});

it.each(['Delete', 'Backspace', '#'])('asks before %s outside a field, where it deletes the mail', key => {
  const row = el('tr', { role: 'row' }), field = el('input');
  page(row, field);
  expect(onPage(submission, row, false, false, false, key, key)).toBe(true);
  expect(onPage(submission, field, false, false, false, key, key)).toBe(false);
});
