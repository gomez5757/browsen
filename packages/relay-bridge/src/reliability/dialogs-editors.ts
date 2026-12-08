export type HitTestResult = 'ready' | 'blocked_by_overlay' | 'disabled' | 'detached' | 'not_visible';

export function preClickHitTest(target: Element): HitTestResult {
  if (!target.isConnected) return 'detached';
  if (target.matches(':disabled') || target.closest('[aria-disabled="true"], [inert]')) return 'disabled';
  const rect = target.getBoundingClientRect();
  const viewport = target.ownerDocument.documentElement;
  const left = Math.max(rect.left, 0);
  const top = Math.max(rect.top, 0);
  const right = Math.min(rect.right, viewport.clientWidth);
  const bottom = Math.min(rect.bottom, viewport.clientHeight);
  if (right <= left || bottom <= top) return 'not_visible';
  const x = (left + right) / 2;
  const y = (top + bottom) / 2;
  let expected = target;
  while (true) {
    const root = expected.getRootNode() as Document | ShadowRoot;
    const hit = root.elementFromPoint(x, y);
    if (!hit || !expected.contains(hit)) return 'blocked_by_overlay';
    if (!('host' in root)) return 'ready';
    expected = root.host;
  }
}

export async function writeRichEditor(
  editor: HTMLElement,
  value: string,
  driverWrite: (target: HTMLElement, text: string) => Promise<void>,
): Promise<'verified' | 'detached' | 'not_editable' | 'unknown_result'> {
  if (!editor.isConnected) return 'detached';
  if (!editor.isContentEditable || editor.closest('[aria-readonly="true"], [aria-disabled="true"], [inert]')) {
    return 'not_editable';
  }
  try {
    await driverWrite(editor, value);
    const normalize = (text: string) => text.replace(/\r\n?/g, '\n');
    return editor.isConnected && normalize(editor.innerText) === normalize(value) ? 'verified' : 'unknown_result';
  } catch {
    return 'unknown_result';
  }
}

export type NativeDialogKind = 'alert' | 'confirm' | 'prompt' | 'beforeunload';
type DialogChoice = { accept: false } | { accept: true; promptText?: string };
interface NativeDialog {
  id: string;
  kind: NativeDialogKind;
  resolve: (choice: DialogChoice) => Promise<void>;
}

/** The driver forwards native dialog events. Resolution is called only by trusted local UI. */
export class NativeDialogInterceptor {
  private readonly pending = new Map<string, NativeDialog>();

  opened(dialog: NativeDialog): { code: 'HANDOVER_REQUIRED'; id: string; kind: NativeDialogKind } {
    if (!this.pending.has(dialog.id)) this.pending.set(dialog.id, dialog);
    return { code: 'HANDOVER_REQUIRED', id: dialog.id, kind: dialog.kind };
  }

  closed(id: string): void {
    this.pending.delete(id);
  }

  async resolveFromLocalUi(id: string, choice: DialogChoice): Promise<boolean> {
    const dialog = this.pending.get(id);
    if (!dialog || (choice.accept && choice.promptText !== undefined && dialog.kind !== 'prompt')) return false;
    this.pending.delete(id);
    await dialog.resolve(choice);
    return true;
  }
}
