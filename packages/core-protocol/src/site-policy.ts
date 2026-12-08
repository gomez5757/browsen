export interface SitePolicy {
  allow: string[];
  block: string[];
}

export function normalizeSitePattern(input: string): string | undefined {
  const pattern = input.trim();
  const origin = /^https?:\/\//i.test(pattern);
  const wildcard = pattern.startsWith('*.');
  const authority = origin ? pattern.replace(/^https?:\/\//i, '').replace(/\/$/, '')
    : wildcard ? pattern.slice(2) : pattern;
  if (!authority || pattern.length > 512 || /[\s\\/?#@%*]/.test(authority) ||
      (!origin && authority.includes(':') && !/^\[[a-f\d:]+\]$/i.test(authority))) return;
  try {
    const url = new URL(origin ? pattern : `https://${authority}`);
    const host = url.hostname.replace(/\.$/, '');
    if (!host.startsWith('[') && !host.split('.').every(label =>
      /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label))) return;
    if (wildcard && (host.startsWith('[') || /^[\d.]+$/.test(host))) return;
    return origin ? `${url.protocol}//${host}${url.port ? `:${url.port}` : ''}`
      : wildcard ? `*.${host}` : host;
  } catch {
    return;
  }
}

export function blockedSiteOrigin(policy: SitePolicy | null, value: unknown): string | undefined {
  if (typeof value !== 'string' || (policy && !policy.allow.length && !policy.block.length)) return;
  let url: URL;
  try { url = new URL(value); } catch { return; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return policy?.allow.length || !policy ? url.origin : undefined;
  const host = url.hostname.replace(/\.$/, '');
  const origin = `${url.protocol}//${host}${url.port ? `:${url.port}` : ''}`;
  // A plain host also covers its subdomains (blocking example.org must catch www.example.org).
  const matches = (pattern: string) => pattern === origin ||
    (pattern.startsWith('*.') ? host.endsWith(pattern.slice(1))
      : !pattern.includes('://') && (host === pattern || host.endsWith(`.${pattern}`)));
  if (!policy || policy.block.some(matches) || (policy.allow.length && !policy.allow.some(matches))) return url.origin;
}
