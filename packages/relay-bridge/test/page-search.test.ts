import { expect, it } from 'vitest';
import { keepVisibleMatches, nameBareLines, searchLines } from '../src/data/page-search.js';
import { scrubPart, scrubText } from '../src/data/scrub.js';

// Found by the tester on 2026-12-24: searching 4821 found the hidden PIN, and 4822 did not.
it('searches only what the agent may see', () => {
  const page = 'Titular Ana\nPIN: [REDACTED]\nEnvío el lunes';
  expect(searchLines(page, '4821')).toEqual({ text: '', matches: 0 });
  expect(searchLines(page, 'ENVIO')).toEqual({ text: 'PIN: [REDACTED]\nEnvío el lunes', matches: 1 });
  expect(keepVisibleMatches('F-001 | [REDACTED]\nsin tapar', '4821')).toBe('sin tapar');
  expect(keepVisibleMatches('F-001 | [REDACTED]', 'f-001')).toBe('F-001 | [REDACTED]');
});

// Found by the tester on 2026-12-24: filtering a shop by "£" gave twenty prices and no title.
it('names the bare lines a filter finds', () => {
  const page = '# Libros\n[e1] link "Sapiens"\n£54.23\nEn stock\n[e2] link "Olio"\n£23.88\n£23.88\nEnvío 5 €';
  expect(nameBareLines('£54.23\n£23.88\n£23.88', page)).toBe('link "Sapiens"\n£54.23\nlink "Olio"\n£23.88\n£23.88');
  expect(nameBareLines('Envío 5 €', page)).toBe('Envío 5 €');
  expect(nameBareLines('', page)).toBe('');
  // A list with no links, a table with its download link, and a shop that puts the price first.
  const list = 'Cafetera\nEn stock\n24,90 €\n[e1] button "Comprar"\nRatón\nEn stock\n12,50 €\n[e2] button "Comprar"';
  expect(nameBareLines('12,50 €', list)).toBe('Ratón\nEn stock\n12,50 €');
  expect(nameBareLines('24,90 €\n12,50 €', list)).toBe('Cafetera\nEn stock\n24,90 €\nRatón\nEn stock\n12,50 €');
  expect(nameBareLines('24,90 €', '# Catálogo\n' + list)).toBe('# Catálogo\nCafetera\nEn stock\n24,90 €');
  const rows = Array.from({ length: 4 }, (_, i) => `F-00${i}\nLuz ${i} SL\n${i}0 €\n[e${i + 1}] link "Descargar"`).join('\n');
  expect(nameBareLines('20 €', rows)).toBe('F-002\nLuz 2 SL\n20 €');
  const card = (title: string, price: string) => `img "item"\n${price}\n#### ${title}\nPantalla de 14\n7\nreviews\n\n`;
  expect(nameBareLines('$20\n$30\n$40', '# Portátiles\n' + card('Acer', '$20') + card('Asus', '$30') + card('Asus', '$40')))
    .toBe('$20\n#### Acer\n$30\n#### Asus\n$40\n#### Asus');
  expect(nameBareLines('12 €\n8 €', '### Taza\nEn stock\n12 €\n### Plato\nEn stock\n8 €')).toBe('### Taza\nEn stock\n12 €\n### Plato\nEn stock\n8 €');
});

// Found by the tester on 2026-12-24: a filter or a change gave the password without the label that says it is one.
it('hides in some lines what the whole page says is secret', () => {
  const whole = 'Usuario | Clave | Nota\njuan | Luna%Roja58 | alta\nContraseña\nFaro=Azul12\nPedido 58';
  expect(scrubPart('- juan | Luna%Roja58 | alta\n+ juan | Luna%Roja58 | baja', whole)).toBe('- juan | [REDACTED] | alta\n+ juan | [REDACTED] | baja');
  expect(scrubPart('+ Faro=Azul12', whole)).toBe('+ [REDACTED]');
  expect(scrubPart('Pedido 58', whole)).toBe('Pedido 58');
});

it('hides an account number written one piece for each line', () => {
  const pieces = ['ES91', '2100', '0418', '4502', '0005', '1332'];
  for (const text of [pieces.join('\n'), pieces.join('\n\n') + '\n\nIBAN', pieces.map((piece, i) => `[e${i}] textbox = "${piece}"`).join('\n'), '- ES9121000418\n- 450200051332']) {
    expect(scrubText('# IBAN\n' + text + '\nfin')).not.toMatch(/ES91|2100|0418|4502|0005|1332/);
  }
  expect(scrubText('ES91\n2100\n0418\n4502\n0005\n1333')).toContain('2100');
  expect(scrubText('Secret access key\n\nje7MtGbClwBF/2Zp9Utk/h3yCo8nvbEXAMPLEKEY')).toBe('Secret access key\n\n[REDACTED]');
});
