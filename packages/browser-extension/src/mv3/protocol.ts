import type { SitePolicy } from '@browsen/core-protocol';
export type { Audit, CssCoverage, Emulate, Memory, Waterfall } from '@browsen/core-protocol';
export const EMULATION_METHODS = ['Emulation.setCPUThrottlingRate', 'Network.emulateNetworkConditions', 'Network.enable'];
import { hasOwn, isArr, isInt, isRecord, isStr, parseUrl, st } from './cdp-session.js';
export const isWeb = (url: string) => /^https?:\/\//i.test(url);

export type PanicAck = { epoch: number; latched: true; revokedAt: number };

export const PROTOCOL_VERSION = 2, MIN_PROTOCOL_VERSION = 1, MAX_PDF_BYTES = 12_000_000;
// Opt-in ceiling. The service worker still offers v2.
export const MAX_PROTOCOL_VERSION = 3;
export const isId = (v: unknown): v is string => isStr(v) && v.length > 0 && v.length <= 256 && v.trim() === v;
const isNonNegInt = (v: unknown): v is number => isInt(v) && v >= 0;
const exactKeys = (o: unknown, spec: string): o is Record<string, unknown> => {
  if (!isRecord(o)) return false;
  const keys = spec.split(',');
  let n = 0;
  for (const k in o) { if (!hasOwn(o, k) || !keys.includes(k)) return false; n++; }
  return n === keys.length;
};
const originOf = (u: URL) => `${u.protocol}//${u.hostname.replace(/\.$/, '')}${u.port ? ':' + u.port : ''}`;

export function normalizeSitePattern(input: string): string | undefined {
  const p = input.trim(), origin = isWeb(p), wild = p.startsWith('*.');
  const auth = origin ? p.replace(/^https?:\/\//i, '').replace(/\/$/, '') : wild ? p.slice(2) : p;
  if (!auth || p.length > 512 || /[\s\\/?#@%*]/.test(auth) || (!origin && auth.includes(':') && !/^\[[a-f\d:]+\]$/i.test(auth))) return;
  const u = parseUrl(origin ? p : `https://${auth}`);
  if (!u) return;
  const host = u.hostname.replace(/\.$/, '');
  if (!host.startsWith('[') && !host.split('.').every(l => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(l))) return;
  if (wild && (host.startsWith('[') || /^[\d.]+$/.test(host))) return;
  return origin ? originOf(u) : wild ? `*.${host}` : host;
}

export function blockedSiteOrigin(policy: SitePolicy | null, value: unknown): string | undefined {
  if (!isStr(value) || (policy && !policy.allow.length && !policy.block.length)) return;
  const u = parseUrl(value);
  if (!u) return;
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return !policy || policy.allow.length ? u.origin : undefined;
  const host = u.hostname.replace(/\.$/, ''), orig = originOf(u);
  const m = (p: string) => p === orig || (p.startsWith('*.') ? host.endsWith(p.slice(1)) : !p.includes('://') && (host === p || host.endsWith('.' + p)));
  if (!policy || policy.block.some(m) || (policy.allow.length && !policy.allow.some(m))) return u.origin;
}

function parseCapList(input: unknown): string[] | undefined {
  if (!isArr(input) || input.length > 128) return;
  const seen = st<string>();
  for (let i = 0; i < input.length; i++) {
    const v = input[i];
    if (!hasOwn(input, i) || !isStr(v) || v.length > 64 || !/^[a-z][a-z0-9-]*$/.test(v) || seen.has(v)) return;
    seen.add(v);
  }
  return [...seen];
}

export function parseHandshakeResponse(input: unknown): { ok: true; version: number; capabilities: { features: string[]; security: string[] } } | { ok: false; code: string } | undefined {
  if (exactKeys(input, 'ok,version,capabilities') && input.ok === true) {
    const { version, capabilities: cap } = input;
    if (isInt(version) && version > 0 && version <= MAX_PROTOCOL_VERSION && exactKeys(cap, 'features,security')) {
      const features = parseCapList(cap.features), security = parseCapList(cap.security);
      if (features && security && !security.some(n => features.includes(n))) return { ok: true, version, capabilities: { features, security } };
    }
  } else if (exactKeys(input, 'ok,code') && input.ok === false && isStr(input.code) &&
      /^(?:INVALID_HANDSHAKE|(?:VERSION|CAPABILITY)_INCOMPATIBLE|SECURITY_DOWNGRADE)$/.test(input.code)) {
    return { ok: false, code: input.code };
  }
}

function parsePatterns(input: unknown): string[] | undefined {
  if (!isArr(input) || input.length > 256) return;
  const set = st<string>();
  for (const v of input) { const n = isStr(v) && normalizeSitePattern(v); if (!n) return; set.add(n); }
  return [...set];
}

export function parseSitePolicy(input: unknown): SitePolicy | undefined {
  if (!exactKeys(input, 'allow,block')) return;
  const allow = parsePatterns(input.allow), block = parsePatterns(input.block);
  if (allow && block) return { allow, block };
}

export function parseHostSitePolicy(input: unknown): { connectionId: string; panicId: string; policy: SitePolicy | null } | undefined {
  if (!exactKeys(input, 'type,connectionId,panicId,policy') || input.type !== 'host:site-policy' ||
      !isId(input.connectionId) || !isStr(input.panicId) || input.panicId.length > 256) return;
  const policy = input.policy === null ? null : parseSitePolicy(input.policy);
  if (policy !== undefined) return { connectionId: input.connectionId, panicId: input.panicId, policy };
}

export function parseDocumentRef(input: unknown): { profileId: string; tabId: number; frameId: number; documentId: string; generation: number } | undefined {
  if (exactKeys(input, 'profileId,tabId,frameId,documentId,generation') &&
      isId(input.profileId) && isNonNegInt(input.tabId) && isNonNegInt(input.frameId) && isId(input.documentId) && isNonNegInt(input.generation)) {
    return { profileId: input.profileId, tabId: input.tabId, frameId: input.frameId, documentId: input.documentId, generation: input.generation };
  }
}

export function safeFilePart(value: string, fallback: string, limit = 120): string {
  const clean = value.replace(/[<>:"/\\|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '_').trim().slice(0, limit).replace(/[. \uD800-\uDBFF]+$/u, '') || fallback;
  return /^(?:con|prn|aux|nul|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(clean) ? '_' + clean.slice(0, limit - 1) : clean;
}

export const downloadFolder = (folder: unknown, url: string): string =>
  'Browsen/' + safeFilePart(isStr(folder) ? folder : parseUrl(url)?.hostname ?? '', 'page');

export function datedFileStem(name: string, extension: string, d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${safeFilePart(name, 'page', 109 - extension.length)}`;
}
