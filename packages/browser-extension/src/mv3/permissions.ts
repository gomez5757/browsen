import { captureTabScreenshot } from './page-screenshot.js';
import { handover } from './user-io.js';
import type { TabSession } from './cdp-session.js';
import { normalizeName } from './page-tree.js';

const levels = ['no_ask', 'ask_sensitive', 'ask_all', 'read_only'] as const;
export type Level = typeof levels[number];
const permissionKey = 'permissionLevel';
const isLevel = (value: unknown): value is Level => levels.some(level => level === value);

export async function readLevel(): Promise<Level> {
  const level = (await chrome.storage?.local.get(permissionKey))?.[permissionKey];
  return isLevel(level) ? level : 'ask_sensitive';
}

let updates = Promise.resolve();
export function updatePermission(level: unknown, fromPopup: boolean): Promise<Level> {
  if (!isLevel(level)) throw new Error('INVALID_PERMISSION_LEVEL');
  const result = updates.then(async () => {
    if (!fromPopup && levels.indexOf(level) < levels.indexOf(await readLevel())) {
      throw new Error('PERMISSION_LOWERING_REQUIRES_POPUP');
    }
    await chrome.storage.local.set({ [permissionKey]: level });
    return level;
  });
  updates = result.then(() => undefined, () => undefined);
  return result;
}

export function requireWrite(level: Level): void {
  if (level === 'read_only') {
    throw Object.assign(new Error('ACTION_NOT_ALLOWED'), { detail: { hint: 'Change permissions in the popup.' } });
  }
}

export function isDelicate(role = '', name = '', submits = false): boolean {
  return submits || ((role === 'button' || role === 'link') &&
    /\b(?:enviar|presentar|firmar|pagar|comprar|transferir|borrar|eliminar|confirmar|tramitar|submit|send|pay|buy|delete|remove|sign|confirm)\b/.test(normalizeName(name)));
}

type ApprovedBy = 'user' | 'level' | 'schedule' | 'loopback';
export function approvalSource(level: Level, url: string, delicate: boolean, scheduled: boolean): ApprovedBy {
  requireWrite(level);
  if (scheduled) return 'schedule';
  const host = URL.canParse(url) ? new URL(url).hostname : '';
  // Local test pages run unasked only at the default level; "ask all" means all.
  if (level === 'ask_sensitive' && (host === '127.0.0.1' || host === '[::1]' || host === 'localhost' || host.endsWith('.localhost'))) return 'loopback';
  return level === 'ask_all' || (delicate && level === 'ask_sensitive') ? 'user' : 'level';
}

const tr = (key: string, values?: string[]) => chrome.i18n?.getMessage?.(key, values);

export async function askApproval(args: {
  message: string; timeoutMs: number; signal?: AbortSignal | undefined; tabId?: number; point?: { backendNodeId: number };
}): Promise<void> {
  const status = (await handover({ reason: 'confirmation', ...args, approval: true,
    timeoutMs: Math.min(args.timeoutMs, 100_000) })).status;
  if (args.signal?.aborted) throw new Error('CANCELLED');
  if (status !== 'done') throw new Error(status === 'cancelled' ? 'APPROVAL_DENIED' : 'APPROVAL_TIMEOUT');
}

export async function approveAction(
  level: Level, action: string, { url, delicate, label, point }: {
    url: string; delicate?: boolean; label?: string | undefined; point?: { backendNodeId: number } | undefined;
  }, tab?: TabSession, scheduled = false,
): Promise<ApprovedBy> {
  const approvedBy = approvalSource(level, url, !!delicate, scheduled);
  if (approvedBy === 'user') {
    const message = tr('permissionRequest', [tr('permissionAction_' + action) || 'interactuar',
      label ? ` «${label.slice(0, 60)}»` : '', URL.canParse(url) ? new URL(url).host : '']) || 'El agente solicita permiso.';
    await askApproval({ message, timeoutMs: (tab?.remaining() ?? 100_000) - 200,
      signal: tab?.signal, ...(tab && { tabId: tab.tabId }), ...(point && { point }) });
    tab?.check();
    requireWrite(await readLevel());
  }
  return approvedBy;
}

export const scheduleApprovalMessage = (recipeId: string): string =>
  tr('permissionSchedule', [recipeId]) || '¿Permitir la ejecución programada?';

export async function approvalImage(tab: TabSession) {
  try {
    const { mimeType, data } = await captureTabScreenshot(tab, { format: 'webp', maskSensitive: true, maxWidth: 800, quality: 50 });
    if (mimeType === 'image/webp' && data.length <= 160_000) return { mimeType, data };
  } catch { /* Evidence is best effort. */ }
}
