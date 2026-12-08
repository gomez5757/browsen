type Find = { role: string; name: string };

export function recordingRole(tag: string, type: string, explicit: string | null, editable: boolean, linkedList: boolean): string {
  if (tag === 'input' && ['hidden', 'file'].includes(type)) return '';
  if (explicit) return explicit.split(/\s+/)[0]!;
  if (tag === 'button' || ['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
  if (tag === 'a') return 'link';
  if (tag === 'select') return type === 'select-multiple' ? 'listbox' : 'combobox';
  if (tag === 'input') {
    if (['checkbox', 'radio'].includes(type)) return type;
    if (type === 'number') return 'spinbutton';
    if (type === 'range') return 'slider';
    if (linkedList) return 'combobox';
    if (type === 'search') return 'searchbox';
    return 'textbox';
  }
  return tag === 'textarea' || editable ? 'textbox' : '';
}

export function recordingName(...sources: (string | null | undefined)[]): string {
  return sources.map(text => text?.replace(/\s+/g, ' ').trim()).find(Boolean)?.slice(0, 300) ?? '';
}

// Serialized into a named isolated world. Pass helpers explicitly because this runs in another JS context.
export function recipePage(
  binding: string, origin: string, roleFor: typeof recordingRole, nameFor: typeof recordingName,
  secretName: (name: string) => boolean,
): void {
  if (window !== window.top || location.origin !== origin) return;
  const world = globalThis as unknown as Record<string, ((payload: string) => void) | undefined>;
  const report = world[binding];
  const cleanup = binding + 'Stop';
  if (!report || world[cleanup]) return;
  const controller = new AbortController();
  const { signal } = controller;
  const emit = (step: object) => report(JSON.stringify(step));
  const host = document.createElement('browsen-rec');
  const shadow = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = `:host{all:initial;position:fixed;inset:16px 16px auto auto;z-index:2147483647;
    color-scheme:light dark;background:Canvas;color:CanvasText;padding:8px;font:14px system-ui;
    border-radius:10px;box-shadow:0 6px 24px #0004}
    button{margin-left:8px;border:0;border-radius:6px;background:#1a5fd0;color:white}`;
  const stop = document.createElement('button');
  stop.textContent = 'Detener';
  shadow.append(style, 'Grabando', stop);
  const close = () => { controller.abort(); host.remove(); delete world[cleanup]; };
  world[cleanup] = close;
  stop.addEventListener('click', event => {
    if (!event.isTrusted) return;
    event.stopPropagation();
    report('stop');
    close();
  }, { signal });
  const mount = () => (document.body ?? document.documentElement).append(host);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true, signal });
  else mount();

  const pending = new WeakMap<Element, boolean>();
  let submitKey = false;
  const selector = 'button,a[href],input,textarea,select,[role],[contenteditable]';
  const textField = (el: HTMLElement) => el.isContentEditable || el instanceof HTMLTextAreaElement ||
    (el instanceof HTMLInputElement && !/^(?:button|submit|reset|image|hidden|file|checkbox|radio)$/.test(el.type));
  const identify = (el: HTMLElement): Find | undefined => {
    const type = el instanceof HTMLInputElement || el instanceof HTMLSelectElement ? el.type : '';
    const role = roleFor(el.localName, type, el.getAttribute('role'), el.isContentEditable, el.hasAttribute('list'));
    if (!role) return;
    const labels = 'labels' in el ? (el as HTMLInputElement).labels : null;
    // Exclude the control inside a wrapping label, particularly select options.
    const labelText = (label: Element) => Array.from(label.childNodes, node => node === el ? '' : node.textContent).join(' ');
    const root = el.getRootNode() as Document | ShadowRoot;
    const wrappingLabel = el.closest('label');
    const name = nameFor(
      el.getAttribute('aria-labelledby')?.trim().split(/\s+/).map(id => root.getElementById(id)?.textContent).join(' '),
      el.getAttribute('aria-label'), labels && Array.from(labels, labelText).join(' '),
      wrappingLabel && labelText(wrappingLabel),
      role === 'button' && el instanceof HTMLInputElement ? el.getAttribute('value') ?? el.getAttribute('alt') : null,
      !type && !textField(el) ? el.textContent : null,
      el.getAttribute('placeholder'), el.title,
    );
    if (name) return { role, name };
  };
  const field = (el: HTMLElement, find: Find) => ({
    find, secret: (el instanceof HTMLInputElement && el.type === 'password') ||
      [find.name, el.id, el.getAttribute('name'), el.getAttribute('autocomplete'), el.getAttribute('placeholder')]
        .some(value => value && secretName(value)),
  });
  const capture = (event: Event) => {
    if (!event.isTrusted || event.target === host) return;
    const el = event.composedPath().find(node => node instanceof HTMLElement && node.matches(selector));
    if (!(el instanceof HTMLElement)) return;
    const { type } = event;
    const edit = textField(el);
    if (type === 'input') { if (edit) pending.set(el, true); return; }
    const enter = event instanceof KeyboardEvent && event.key === 'Enter' && !event.repeat && !event.isComposing &&
      !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
    if (type === 'keydown' && !enter) return;
    const find = identify(el);
    if (!find) return;
    if (type === 'click') {
      // Enter can dispatch a second trusted click on the default submit button.
      if (submitKey && event instanceof MouseEvent && event.detail === 0) return;
      if (edit || el instanceof HTMLSelectElement || (el instanceof HTMLInputElement && find.role !== 'button')) return;
      emit({ do: 'click', find });
    } else if (edit) {
      if (pending.get(el) ?? type === 'change') {
        pending.set(el, false);
        emit({ do: 'fill', ...field(el, find) });
      }
      if (enter) {
        emit({ do: 'press', find, key: 'Enter' });
        submitKey = true;
        setTimeout(() => { submitKey = false; }, 0);
      }
    } else if (type === 'change') {
      const target = field(el, find);
      if (el instanceof HTMLSelectElement) emit({ do: 'select', ...target });
      if (el instanceof HTMLInputElement && /^(checkbox|radio)$/.test(el.type)) {
        emit({ do: 'check', ...target, ...(!target.secret && { checked: el.checked }) });
      }
    }
  };
  for (const type of ['input', 'blur', 'change', 'click', 'keydown']) {
    document.addEventListener(type, capture, { capture: true, signal });
  }
  // A cached page must never bring back the badge after the recording has ended.
  window.addEventListener('pagehide', event => {
    if (!event.isTrusted) return;
    close();
    if (event.persisted) window.addEventListener('pageshow', () => report('restore'), { once: true });
  }, { signal });
}
