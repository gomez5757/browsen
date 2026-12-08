import { preClickHitTest } from './dialogs-editors.js';

export type CookiePreference = 'reject_optional' | 'accept_all';

const labels: Record<CookiePreference, ReadonlySet<string>> = {
  reject_optional: new Set(['reject all', 'reject optional', 'reject optional cookies', 'reject all cookies',
    'necessary only', 'only necessary cookies', 'rechazar todas', 'rechazar todas las cookies',
    'rechazar cookies opcionales', 'solo cookies necesarias']),
  accept_all: new Set(['accept all', 'accept all cookies', 'aceptar todas', 'aceptar todas las cookies']),
};

export async function applyCookiePreference(
  document: Document,
  preference: CookiePreference | undefined,
  authorizedClick: (button: Element) => Promise<void>,
): Promise<'not_found' | 'HANDOVER_REQUIRED' | 'applied' | 'unknown_result'> {
  const banners = Array.from(document.querySelectorAll(
    '[role="dialog"], [role="alertdialog"], [role="banner"], dialog[open], [id*="cookie" i], [id*="consent" i]',
  )).filter(element => element.getClientRects().length > 0 &&
    /\b(cookies?|gdpr|rgpd)\b/i.test(`${element.getAttribute('aria-label') ?? ''} ${(element as HTMLElement).innerText ?? ''}`));
  if (banners.length === 0) return 'not_found';
  if (!preference) return 'HANDOVER_REQUIRED';

  const normalize = (value: string) => value.trim().toLowerCase().replace(/\s+/g, ' ');
  const label = (button: Element) => normalize(button.localName === 'input'
    ? (button as HTMLInputElement).value : (button as HTMLElement).innerText ?? '');
  const candidates = new Set<Element>();
  for (const banner of banners) {
    for (const button of banner.querySelectorAll('button, [role="button"], input[type="button"]')) {
      if (!button.getClientRects().length) continue;
      const aria = normalize(button.getAttribute('aria-label') ?? '');
      if (labels[preference].has(label(button)) || labels[preference].has(aria)) candidates.add(button);
    }
  }
  const [button] = candidates;
  if (candidates.size !== 1 || !button || button.hasAttribute('aria-labelledby')) return 'HANDOVER_REQUIRED';
  const aria = normalize(button.getAttribute('aria-label') ?? '');
  if (!labels[preference].has(label(button)) || (aria && !labels[preference].has(aria)) ||
      preClickHitTest(button) !== 'ready') return 'HANDOVER_REQUIRED';
  try {
    await authorizedClick(button);
    return 'applied';
  } catch {
    return 'unknown_result';
  }
}
