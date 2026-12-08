import { describe, expect, it } from 'vitest';
import { blockedSiteOrigin, normalizeSitePattern, SitePolicySchema } from '../src/index.js';
import { HostSitePolicySchema } from '../src/extension.js';

describe('site policy', () => {
  it('distinguishes origins by scheme and port, and matches hosts across both', () => {
    const policy = SitePolicySchema.safeParse({ allow: ['HTTPS://SEDE.Example.es:443/', 'Ejémplo.es'], block: [] }).data!;
    expect(policy.allow).toEqual(['https://sede.example.es', 'xn--ejmplo-cva.es']);
    expect(blockedSiteOrigin(policy, 'https://SEDE.example.es/path')).toBeUndefined();
    expect(blockedSiteOrigin(policy, 'https://sede.example.es:8443/path')).toBe('https://sede.example.es:8443');
    expect(blockedSiteOrigin(policy, 'http://sede.example.es/path')).toBe('http://sede.example.es');
    expect(blockedSiteOrigin(policy, 'http://EJÉMPLO.es.:8080/path')).toBeUndefined();
    // A plain host covers its subdomains, but not a different site whose name merely ends the same way.
    expect(blockedSiteOrigin(policy, 'https://www.ejémplo.es/path')).toBeUndefined();
    expect(blockedSiteOrigin(policy, 'https://otroejémplo.es/path')).toBe('https://xn--otroejmplo-g7a.es');
  });

  it('matches wildcard descendants only and prioritizes blocks', () => {
    const policy = { allow: ['*.example.es'], block: ['https://private.example.es:8443'] };
    expect(blockedSiteOrigin(policy, 'http://one.two.example.es:8080/')).toBeUndefined();
    expect(blockedSiteOrigin(policy, 'https://private.example.es:8443/')).toBe('https://private.example.es:8443');
    expect(blockedSiteOrigin(policy, 'https://example.es/')).toBe('https://example.es');
    expect(blockedSiteOrigin(policy, 'https://one.example.es.invalid/')).toBe('https://one.example.es.invalid');
    expect(blockedSiteOrigin({ allow: [], block: [] }, 'https://example.es/')).toBeUndefined();
    expect(blockedSiteOrigin(null, 'https://user:secret@example.es/?token=secret')).toBe('https://example.es');
  });

  it.each(['*', '.example.es', 'foo.*.example.es', 'example.es:8080', 'https://example.es/path',
    'https://user:password@example.es', 'https://example.es/?token=123', 'http://example.es#hash',
    'https://example.es\\path', 'file:///a', 'exa mple.es'])('rejects invalid pattern %s', pattern => {
    expect(normalizeSitePattern(pattern)).toBeUndefined();
  });

  it('validates the host message strictly and canonicalizes its policy', () => {
    const msg = { type: 'host:site-policy', connectionId: 'connection', panicId: '' };
    expect(HostSitePolicySchema.safeParse({ ...msg, policy: { allow: [], block: ['EXAMPLE.ES'] } }).data?.policy)
      .toEqual({ allow: [], block: ['example.es'] });
    expect(HostSitePolicySchema.safeParse({ ...msg, policy: null }).success).toBe(true);
    for (const policy of [{ allow: ['*'], block: [] }, { allow: [], block: [2] }, { allow: [] }, { allow: [], block: [], extra: true }]) {
      expect(HostSitePolicySchema.safeParse({ ...msg, policy }).success).toBe(false);
    }
    expect(HostSitePolicySchema.safeParse({ ...msg, policy: null, extra: true }).success).toBe(false);
  });
});
