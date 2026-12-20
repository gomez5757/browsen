import type { PermissionRulesJson } from './permission-rules-data.js';
import { fail, isRecord, isStr, res } from './cdp-session.js';

export interface CompiledPermissionRules { delicate: RegExp; sensitiveChange: RegExp; permanentDelete: RegExp; oauthTool: RegExp }

const E_MISS = 'PERMISSION_RULES_MISSING';
let compiled: CompiledPermissionRules | undefined, loading: Promise<CompiledPermissionRules> | undefined;

export function compilePermissionRules(raw: unknown): CompiledPermissionRules {
  if (!isRecord(raw)) fail(E_MISS);
  const { delicate, sensitiveChange, permanentDelete, oauthTool } = raw as Partial<PermissionRulesJson>;
  if (!isStr(delicate) || !isStr(sensitiveChange) || !isStr(permanentDelete) || !isStr(oauthTool)) fail(E_MISS);
  return { delicate: new RegExp(delicate, 'u'), sensitiveChange: new RegExp(sensitiveChange, 'u'), permanentDelete: new RegExp(permanentDelete, 'u'), oauthTool: new RegExp(oauthTool) };
}

export function ensurePermissionRules(): Promise<CompiledPermissionRules> {
  if (compiled) return res(compiled);
  return loading ??= fetch(chrome.runtime.getURL('mv3/permissions-rules.json'))
    .then(r => r.json()).then(raw => compiled = compilePermissionRules(raw))
    .catch(() => { loading = undefined; fail(E_MISS); });
}

export const getPermissionRules = (): CompiledPermissionRules => compiled ?? fail(E_MISS);
