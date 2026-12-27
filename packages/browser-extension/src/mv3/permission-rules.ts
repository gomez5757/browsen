import { fail, fromEntries, isRecord, isStr, res } from './cdp-session.js';

export interface CompiledPermissionRules { delicate: RegExp; sensitiveChange: RegExp; permanentDelete: RegExp; oauthTool: RegExp; actionUrl: RegExp; actionLink: RegExp }

const E_MISS = 'PERMISSION_RULES_MISSING';
let compiled: CompiledPermissionRules | undefined, loading: Promise<CompiledPermissionRules> | undefined;

export function compilePermissionRules(raw: unknown): CompiledPermissionRules {
  if (!isRecord(raw)) fail(E_MISS);
  return fromEntries(['delicate', 'sensitiveChange', 'permanentDelete', 'oauthTool', 'actionUrl', 'actionLink'].map(key => {
    const source = raw[key];
    return [key, new RegExp(isStr(source) ? source : fail(E_MISS), 'u')];
  })) as unknown as CompiledPermissionRules;
}

export function ensurePermissionRules(): Promise<CompiledPermissionRules> {
  if (compiled) return res(compiled);
  return loading ??= fetch(chrome.runtime.getURL('mv3/permissions-rules.json'))
    .then(r => r.json()).then(raw => compiled = compilePermissionRules(raw))
    .catch(() => { loading = undefined; fail(E_MISS); });
}

export const getPermissionRules = (): CompiledPermissionRules => compiled ?? fail(E_MISS);
