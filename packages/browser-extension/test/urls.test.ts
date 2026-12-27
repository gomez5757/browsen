import { describe, expect, it } from 'vitest';
import { redactUrl } from '../src/mv3/urls.js';

function encodeLayers(value: string, layers: number): string {
  let out = value;
  for (let i = 0; i < layers; i++) out = encodeURIComponent(out);
  return out;
}

describe('redactUrl multi-layer percent-encoding', () => {
  it('redacts secrets nested in 4 layers of percent-encoding', () => {
    const raw = 'https://tienda.test/cb?next=https%2525253A%2525252F%2525252Ftienda.test%2525252Fok%2525253Ftoken%2525253DSECRETO_CUADRUPLE_888';
    const out = redactUrl(raw);
    expect(out).not.toContain('SECRETO_CUADRUPLE_888');
    expect(out).toContain('REDACTED');
  });

  it('fails closed when nested value exceeds max decoding layers (12 layers)', () => {
    const inner = 'https://tienda.test/ok?token=SECRETO_DOCE_999';
    const raw = `https://tienda.test/cb?next=${encodeLayers(inner, 12)}`;
    const out = redactUrl(raw);
    expect(out).not.toContain('SECRETO_DOCE_999');
    expect(out).toBe('https://tienda.test/cb?next=REDACTED');
  });
});
