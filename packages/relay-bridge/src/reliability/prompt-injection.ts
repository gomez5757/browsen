type Omission = 'hidden_element' | 'hidden_iframe' | 'comment' | 'camouflaged_text';

export function delimitUntrustedPageContent(text: string): string {
  const invisibleControls = /[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu;
  const payload = JSON.stringify(text).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
    .replace(invisibleControls,
      control => '\\u' + control.charCodeAt(0).toString(16).padStart(4, '0'));
  return `<untrusted_page_content encoding="json">\n${payload}\n</untrusted_page_content>`;
}

export function sanitizePageContent(root: HTMLElement): {
  content: string;
  omissions: Record<Omission, number>;
} {
  const invisibleControls = /[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu;
  const isCamouflaged = (text: string): boolean => {
    if (text.search(invisibleControls) !== -1) return true;
    return [...text.matchAll(/[\p{L}\p{M}]+/gu)].some(([word]) =>
      /\p{Script=Latin}/u.test(word) && /[\p{Script=Greek}\p{Script=Cyrillic}]/u.test(word));
  };
  const isHidden = (element: Element, style: CSSStyleDeclaration): boolean =>
    element.hasAttribute('hidden') || element.getAttribute('aria-hidden')?.toLowerCase() === 'true' ||
    style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
    Number(style.opacity || 1) === 0 || style.contentVisibility === 'hidden' ||
    /^0(?:\.0+)?(?:px)?$/.test(style.fontSize);
  const isScriptLink = (element: Element): boolean =>
    ['href', 'xlink:href'].some(attribute => {
      const value = element.getAttribute(attribute);
      return value !== null && /^[\x00-\x20]*javascript:/i.test(value.replace(/[\t\r\n]/g, ''));
    });
  const delimit = (text: string): string => {
    const payload = JSON.stringify(text).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
      .replace(invisibleControls,
        control => '\\u' + control.charCodeAt(0).toString(16).padStart(4, '0'));
    return `<untrusted_page_content encoding="json">\n${payload}\n</untrusted_page_content>`;
  };

  const view = root.ownerDocument.defaultView;
  if (!view) throw new Error('Expected a live document');
  const getStyle = (element: Element) => view.getComputedStyle(element);
  const omissions = { hidden_element: 0, hidden_iframe: 0, comment: 0, camouflaged_text: 0 };
  const chunks: string[] = [];
  const white = /^(?:white|#fff(?:fff)?|rgba?\(255,\s*255,\s*255(?:,\s*1)?\))$/i;
  const transparent = /^(?:transparent|rgba\([^)]*,\s*0(?:\.0+)?\))$/i;

  function visit(node: Node, background: string, camouflage = false): void {
    if (node.nodeType === 8) { omissions.comment++; return; }
    if (node.nodeType === 3) {
      const text = node.nodeValue ?? '';
      const visible = text.trim();
      if (isCamouflaged(text) || (visible && camouflage)) omissions.camouflaged_text++;
      else if (visible) chunks.push(visible);
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    if (element.matches('script, style, template, noscript, input, textarea, select')) return;
    const style = getStyle(element);
    if (isHidden(element, style) ||
        (element.localName === 'iframe' && !Array.from(element.getClientRects()).some(rect => rect.width > 0 && rect.height > 0))) {
      omissions[element.localName === 'iframe' ? 'hidden_iframe' : 'hidden_element']++;
      return;
    }
    if (isScriptLink(element)) { omissions.camouflaged_text++; return; }
    if (element.localName === 'iframe') return;
    const ownBackground = style.backgroundColor;
    const effectiveBackground = ownBackground && !transparent.test(ownBackground) ? ownBackground : background;
    for (const child of element.childNodes) visit(child, effectiveBackground,
      white.test(style.color) && white.test(effectiveBackground));
  }

  let background: string | undefined;
  for (let ancestor = root.parentElement; ancestor; ancestor = ancestor.parentElement) {
    const style = getStyle(ancestor);
    if (isHidden(ancestor, style) || isScriptLink(ancestor)) {
      omissions.hidden_element++;
      return { content: delimit(''), omissions };
    }
    if (style.backgroundColor && !transparent.test(style.backgroundColor)) background ??= style.backgroundColor;
  }
  visit(root, background ?? 'white');
  return { content: delimit(chunks.join(' ')), omissions };
}
