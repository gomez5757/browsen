import { expect, it } from 'vitest';
import { redactSensitiveText } from '../src/mv3/redact-sensitive.js';
import { buildPermissionRules } from '../src/mv3/permission-rules-data.js';

it('hides a short account and a card followed by its expiry date', () => {
  for (const text of ['Konto NO9386011117947', 'NO93 8601 1117 947', '4111111111111111 12/29', 'Visa 5500005555555559 123', '3782 822463 10005 12/29'])
    expect(redactSensitiveText(text), text).toContain('[REDACTED]');
});

it('asks before buying or removing in French, Italian and Portuguese', () => {
  const delicate = new RegExp(buildPermissionRules().delicate, 'u');
  for (const text of ['Passer la commande', 'Completa acquisto', "Procedi all'acquisto", 'Remover', 'Rimuovi', 'Rimuovere'])
    expect(delicate.test(text.toLowerCase()), text).toBe(true);
});
