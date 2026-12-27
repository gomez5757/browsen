import { runInNewContext } from 'node:vm';

type Attributes = Record<string, string>;

/** Just enough of a page for the page scripts that look around an element: tags, attributes, text, forms and one style. */
export class El {
  children: (El | string)[] = [];
  parentElement: El | null = null;
  tagName: string;
  control: El | null = null;
  form: El | null = null;
  height = 20;
  isConnected = true;
  constructor(tag: string, public attributes: Attributes = {}, ...children: (El | string)[]) {
    this.tagName = tag.toUpperCase();
    this.append(...children);
  }
  append(...children: (El | string)[]) {
    for (const child of children) { this.children.push(child); if (child instanceof El) child.parentElement = this; }
    return this;
  }
  get kids() { return this.children.filter(child => child instanceof El); }
  get textContent(): string { return this.children.map(child => child instanceof El ? child.textContent : child).join(''); }
  get innerText(): string { return this.children.map(child => child instanceof El ? child.innerText : child).join(' '); }
  get type() { return this.attributes.type ?? (this.tagName === 'BUTTON' ? 'submit' : this.tagName === 'INPUT' ? 'text' : ''); }
  get value() { return this.attributes.value ?? ''; }
  get name() { return this.attributes.name ?? ''; }
  get placeholder() { return this.attributes.placeholder ?? ''; }
  get disabled() { return this.attributes.disabled !== undefined; }
  get id() { return this.attributes.id ?? ''; }
  get title() { return this.attributes.title ?? ''; }
  get className() { return this.attributes.class ?? ''; }
  get method() { return this.attributes.method ?? 'get'; }
  get action() { return this.attributes.action ?? ''; }
  get labels(): El[] { let top: El = this; while (top.parentElement) top = top.parentElement; return top.querySelectorAll('label').filter(label => label.control === this); }
  get elements() { return this.querySelectorAll('button,input,textarea,select'); }
  get isContentEditable(): boolean { return this.attributes.contenteditable !== undefined || !!this.parentElement?.isContentEditable; }
  getAttribute(name: string) { return this.attributes[name] ?? null; }
  getBoundingClientRect() { return { height: this.height, width: 100 }; }
  matches(selector: string): boolean {
    return selector.split(',').some(part => {
      const [, tag, rest] = /^\s*([\w-]*)(.*)$/.exec(part)!;
      return (!tag || tag.toUpperCase() === this.tagName) && [...rest!.matchAll(/\[([\w-]+)(?:([\^~]?)=["']?([^\]"']*)["']?)?\]/g)].every(([, name, how, value]) => {
        const own = this.attributes[name!];
        return own !== undefined && (value === undefined || (how === '^' ? own.startsWith(value) : own === value));
      });
    });
  }
  closest(selector: string): El | null { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
  contains(other: El | null): boolean { for (let e = other; e; e = e.parentElement) if (e === this) return true; return false; }
  querySelectorAll(selector: string): El[] { return this.kids.flatMap(kid => [...(kid.matches(selector) ? [kid] : []), ...kid.querySelectorAll(selector)]); }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
}

export const el = (tag: string, attributes: Attributes = {}, ...children: (El | string)[]) => new El(tag, attributes, ...children);

/** Runs a page script on an element of the page, as the browser would: from its source alone. */
export function onPage(script: unknown, target: El, ...args: unknown[]): unknown {
  let body = target;
  while (body.parentElement) body = body.parentElement;
  const cursor = (e: El | null): string => e ? /cursor:pointer/.test(e.attributes.style ?? '') ? 'pointer' : cursor(e.parentElement) : 'auto';
  return runInNewContext(`(${script})`, {
    URL, document: { body, getElementById: (id: string) => body.querySelector(`[id="${id}"]`), querySelectorAll: (selector: string) => body.querySelectorAll(selector) }, location: { href: 'https://app.test/', origin: 'https://app.test' },
    getComputedStyle: (e: El) => ({ content: 'none', position: 'static', cursor: cursor(e) }),
    HTMLInputElement: { [Symbol.hasInstance]: (e: El) => e.tagName === 'INPUT' },
  }).call(target, ...args);
}
