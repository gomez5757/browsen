import { fail, isNum, isRecord, isStr, res } from './cdp-session.js';
import type { SwRulesJson } from './sw-data.js';

export interface CompiledSwRules {
  roles: Record<string, number>;
  noiseFrame: RegExp;
  secretCol: RegExp;
  userCol: RegExp;
  keys: Record<string, number>;
  modifiers: Record<string, number>;
  stepFlags: Record<string, number>;
  authHost: RegExp;
  authPath: RegExp;
  extraSecretKey: RegExp;
  nativePicker: RegExp;
  frameRole: RegExp;
  metricNames: Set<string>;
  cookieKeys: string[];
  traceCats: string[];
}

const E_MISS = 'SW_RULES_MISSING';
let compiled: CompiledSwRules | undefined, loading: Promise<CompiledSwRules> | undefined;

const re = (v: unknown) => new RegExp(isStr(v) && v ? v : fail(E_MISS), 'i');
const strList = (v: unknown): string[] => Array.isArray(v) && v.length && v.every(isStr) ? v : fail(E_MISS);
const numMap = (v: unknown): Record<string, number> => {
  if (!isRecord(v)) fail(E_MISS);
  const out: Record<string, number> = Object.create(null);
  for (const k of Object.keys(v)) {
    const n = v[k];
    if (!isNum(n)) fail(E_MISS);
    out[k] = n;
  }
  return out;
};

export function compileSwRules(raw: unknown): CompiledSwRules {
  if (!isRecord(raw)) fail(E_MISS);
  return {
    roles: numMap(raw.roles),
    noiseFrame: re(raw.noiseFrame),
    secretCol: re(raw.secretCol),
    userCol: re(raw.userCol),
    keys: numMap(raw.keys),
    modifiers: numMap(raw.modifiers),
    stepFlags: numMap(raw.stepFlags),
    authHost: re(raw.authHost),
    authPath: re(raw.authPath),
    extraSecretKey: re(raw.extraSecretKey),
    nativePicker: new RegExp(isStr(raw.nativePicker) && raw.nativePicker ? raw.nativePicker : fail(E_MISS)),
    frameRole: re(raw.frameRole),
    metricNames: new Set(strList(raw.metricNames)),
    cookieKeys: strList(raw.cookieKeys),
    traceCats: strList(raw.traceCats),
  };
}

export function ensureSwRules(): Promise<CompiledSwRules> {
  if (compiled) return res(compiled);
  return loading ??= fetch(chrome.runtime.getURL('mv3/sw-rules.json'))
    .then(r => r.json()).then(raw => compiled = compileSwRules(raw))
    .catch(() => { loading = undefined; fail(E_MISS); });
}

export const getSwRules = (): CompiledSwRules => compiled ?? fail(E_MISS);
